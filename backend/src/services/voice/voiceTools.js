const { Type } = require("@google/genai");
const aiService = require("../aiService");
const ticketService = require("../ticketService");
const Message = require("../../models/Message");
const { Notification } = require("../../models/Notification");
const { VoiceSession } = require("../../models/VoiceSession");
const logger = require("../../utils/logger");

const VOICE_TOOL_DECLARATIONS = [
  {
    name: "search_knowledge_base",
    description:
      "Search the company's verified knowledge base for policies, pricing, product features, troubleshooting, and FAQs. Always call this before answering company-specific questions.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Concise search query in English describing what the customer is asking about.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "request_human_agent",
    description:
      "Escalate the conversation to a human support agent when the customer explicitly asks for a human representative, is upset, or asks a question that cannot be answered from the knowledge base.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        reason: {
          type: Type.STRING,
          description: "Brief reason for escalating to a human agent.",
        },
      },
      required: ["reason"],
    },
  },
];

/**
 * Execute a Gemini Live function call strictly scoped to the verified
 * server-side tenantId, ticketId, and voiceSessionId.
 */
async function executeVoiceTool({
  name,
  args = {},
  tenantId,
  ticketId,
  voiceSessionObjectId,
  io,
  onEscalated,
}) {
  if (!tenantId || !ticketId) {
    return { error: "Missing verified tenant or ticket context." };
  }

  if (name === "search_knowledge_base") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) {
      return { found: false, knowledge: "Empty search query." };
    }

    try {
      const { kbContext, topScore, retrievalError } = await aiService._retrieveKnowledgeContext(
        tenantId,
        query
      );

      if (retrievalError) {
        logger.warn("⚠️ Voice KB retrieval error:", { tenantId, retrievalError });
        return {
          found: false,
          knowledge: "Knowledge base is temporarily unavailable. Offer to connect a human agent if needed.",
        };
      }

      if (!kbContext) {
        return {
          found: false,
          knowledge: "No matching company knowledge was found for that query.",
        };
      }

      return {
        found: true,
        relevanceScore: Math.round(topScore * 100) / 100,
        knowledge: kbContext,
      };
    } catch (err) {
      logger.error("❌ Voice KB tool execution failed:", { tenantId, message: err.message });
      return {
        found: false,
        knowledge: "Knowledge retrieval failed. Please apologize and offer human support.",
      };
    }
  }

  if (name === "request_human_agent") {
    const reason = typeof args.reason === "string" && args.reason.trim()
      ? args.reason.trim()
      : "Customer requested human support during voice session";

    try {
      const ticket = await ticketService.updateTicket(
        tenantId,
        ticketId,
        { status: "escalated" },
        null
      );

      const fullHistory = await Message.find({ tenantId, ticketId })
        .sort({ createdAt: 1 })
        .lean();

      const summaryText =
        (await aiService.generateSummary(fullHistory)) ||
        `Voice conversation escalated to human support. Reason: ${reason}`;

      const summaryMessage = await Message.create({
        tenantId,
        ticketId,
        content: summaryText,
        senderType: "ai",
        isAiGenerated: true,
        isSummary: true,
        modality: "voice",
        voiceSessionId: voiceSessionObjectId || null,
      });

      if (io) {
        io.to(`tenant:${tenantId}`).emit("message:new", {
          ticketId: ticket._id,
          message: summaryMessage,
        });

        const notification = await Notification.findOne({
          tenantId,
          "metadata.ticketId": ticket._id,
          type: "ticket_escalated",
        }).sort({ createdAt: -1 });

        if (notification) {
          io.to(`tenant:${tenantId}`).emit("notification:new", notification);
          io.to(`user:${notification.userId}`).emit("notification:new", notification);
        }
      }

      if (voiceSessionObjectId) {
        await VoiceSession.findByIdAndUpdate(voiceSessionObjectId, {
          status: "escalated",
          terminationReason: "human_handoff",
        });
      }

      onEscalated?.(reason);

      return {
        escalated: true,
        ticketNumber: ticket.ticketNumber,
        message:
          "A human support agent has been notified and will join this conversation shortly. Politely inform the customer and let them know they can continue in text chat.",
      };
    } catch (err) {
      logger.error("❌ Voice escalation tool failed:", { tenantId, ticketId, message: err.message });
      return {
        escalated: false,
        error: "Unable to escalate right now, please try again.",
      };
    }
  }

  return { error: `Unknown tool: ${name}` };
}

module.exports = {
  VOICE_TOOL_DECLARATIONS,
  executeVoiceTool,
};
