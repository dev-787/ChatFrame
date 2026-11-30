const express = require("express");
const router = express.Router();
const fs = require("fs");
const path = require("path");
const WidgetConfig = require("../models/WidgetConfig");
const { Ticket } = require("../models/Ticket");
const Message = require("../models/Message");
const aiService = require("../services/aiService");
const AIConfig = require("../models/AIConfig");
const ticketService = require("../services/ticketService");
const asyncHandler = require("../utils/asyncHandler");
const { Notification } = require("../models/Notification");
const { User } = require("../models/User");
const { verifyAccessToken } = require("../utils/jwt");
const { parseCookies } = require("../utils/cookies");
const { sendSuccess, sendCreated, sendError } = require("../utils/apiResponse");
const { createRateLimiter } = require("../middleware/rateLimiter");
const { issueVoiceSession } = require("../services/voice/voiceAuthService");

async function getOptionalUserFromRequest(req) {
  try {
    let token;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.split(" ")[1];
    } else if (req.headers.cookie) {
      const cookies = parseCookies(req.headers.cookie);
      token = cookies.token;
    }
    if (!token) return null;
    const decoded = verifyAccessToken(token);
    if (!decoded?.sub) return null;
    const user = await User.findById(decoded.sub).select("firstName lastName email isActive").lean();
    if (!user || user.isActive === false) return null;
    return user;
  } catch {
    return null;
  }
}

const voiceSessionRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyPrefix: "rl:voice-session",
  message: "Too many voice session requests. Please try again shortly.",
});

// Serve the widget JavaScript file
router.get("/widget.js", (req, res) => {
  res.setHeader("Content-Type", "application/javascript");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");

  // Use explicit BACKEND_URL env var in production (most reliable).
  // Fall back to deriving from the request for local dev.
  let API_BASE;
  if (process.env.BACKEND_URL) {
    API_BASE = `${process.env.BACKEND_URL}/api`;
  } else {
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.headers['x-forwarded-host'] || req.get('host');
    API_BASE = `${protocol}://${host}/api`;
  }

  const devWidgetPath = path.resolve(__dirname, "../../../frontend/public/chatframe-widget.js");
  const bundledWidgetPath = path.resolve(__dirname, "../assets/chatframe-widget.js");
  const widgetPath = fs.existsSync(devWidgetPath) ? devWidgetPath : bundledWidgetPath;
  let widgetScript = fs.readFileSync(widgetPath, "utf8");
  widgetScript = widgetScript.replace("'http://localhost:5000/api'", `'${API_BASE}'`);

  res.send(widgetScript);
});

// Get widget configuration by widget key (public endpoint)
router.get("/config/:widgetKey", asyncHandler(async (req, res) => {
  const { widgetKey } = req.params;
  
  const config = await WidgetConfig.findOne({ widgetKey }).select('-tenantId -createdAt -updatedAt -__v');
  
  if (!config) {
    return sendError(res, "Widget not found", 404);
  }
  
  sendSuccess(res, config, "Widget config retrieved");
}));

// Handle widget messages (public endpoint)
router.post("/message", asyncHandler(async (req, res) => {
  const { widgetKey, message, ticketId } = req.body;
  console.log(`🔍 [TRACE-2026-07-28-MARKER-1035] POST /message called with widgetKey: '${widgetKey}', message: "${message}"`);
  
  if (!widgetKey || !message) {
    return sendError(res, "Widget key and message are required", 400);
  }
  
  const config = await WidgetConfig.findOne({ widgetKey });
  
  if (!config) {
    return sendError(res, "Widget not found", 404);
  }
  
  let ticket;
  
  if (ticketId) {
    // Find existing ticket
    ticket = await Ticket.findOne({ _id: ticketId, tenantId: config.tenantId });
  }
  
  if (!ticket) {
    const authUser = await getOptionalUserFromRequest(req);
    // Create new ticket
    ticket = await Ticket.create({
      tenantId: config.tenantId,
      title: message.substring(0, 50) + (message.length > 50 ? '...' : ''),
      description: message,
      createdBy: authUser?._id || null,
      customerName: authUser
        ? `${authUser.firstName || ''} ${authUser.lastName || ''}`.trim() || 'Customer'
        : 'Website Visitor',
      customerEmail: authUser?.email || null,
      channel: 'widget',
      status: 'open',
      priority: 'medium'
    });
  }
  
  // Create customer message
  const customerMessage = await Message.create({
    tenantId: config.tenantId,
    ticketId: ticket._id,
    content: message,
    senderType: 'customer'
  });

  const io = req.app.get("io");
  if (io) {
    io.to(`tenant:${config.tenantId}`).emit("message:new", {
      ticketId: ticket._id,
      message: customerMessage
    });
  }

  let aiResponse = null;

  // Retrieve AIConfig, AI reply count, and conversation history in parallel
  const [aiConfigDoc, aiRepliesCount, conversationHistory] = await Promise.all([
    AIConfig.findOne({ tenantId: config.tenantId }).lean(),
    Message.countDocuments({
      ticketId: ticket._id,
      senderType: 'ai',
      isAiGenerated: true
    }),
    Message.find({
      tenantId: config.tenantId,
      ticketId: ticket._id
    })
    .sort({ createdAt: 1 })
    .limit(10)
    .lean()
  ]);

  let aiConfig = aiConfigDoc;
  if (!aiConfig) {
    aiConfig = await AIConfig.create({ tenantId: config.tenantId });
  }

  const isGlobalAIEnabled = aiService.isAIEnabled();
  const isTenantAIEnabled = aiConfig.isEnabled;
  const aiEnabled = isGlobalAIEnabled && isTenantAIEnabled;

  const messageTextLower = message.toLowerCase();
  const hasEscalationKeyword = aiConfig.escalationKeywords && aiConfig.escalationKeywords.some(keyword =>
    keyword && messageTextLower.includes(keyword.toLowerCase())
  );
  const maxRepliesReached = aiRepliesCount >= (aiConfig.maxAiRepliesPerTicket || 5);

  let shouldEscalate = false;
  let escalationReason = null;
  let lowConfidenceScore = null;

  console.log('🔍 AI Check - isAIEnabled:', aiEnabled, 'isOnline:', config.isOnline);

  if (config.isOnline) {
    if (!aiEnabled) {
      console.log('🤖 AI is disabled - checking direct escalation');
      if (aiConfig.autoEscalation) {
        shouldEscalate = true;
        escalationReason = "ai_disabled";
      }
    } else if (hasEscalationKeyword) {
      console.log('🤖 Escalation keyword detected in message');
      if (aiConfig.autoEscalation) {
        shouldEscalate = true;
        escalationReason = "keyword_detected";
      }
    } else if (maxRepliesReached) {
      console.log('🤖 Max AI replies reached for this ticket');
      if (aiConfig.autoEscalation) {
        shouldEscalate = true;
        escalationReason = "max_replies_reached";
      }
    } else {
      // Proceed with AI reply generation
      try {
        console.log('📜 Conversation history length:', conversationHistory.length);

        // Check if AI should respond
        const shouldRespond = await aiService.shouldAutoReply(message, conversationHistory);
        console.log('🤔 Should AI respond?', shouldRespond);

        if (shouldRespond) {
          console.log('🤖 Generating AI response for ticket:', ticket._id);

          const aiResult = await aiService.generateResponse(
            message,
            conversationHistory,
            {
              tenantId: ticket.tenantId,
              companyName: config.companyName || 'ChatFrame',
              systemPrompt: aiConfig.systemPrompt,
              responseTone: aiConfig.responseTone,
              confidenceThreshold: aiConfig.confidenceThreshold
            }
          );

          console.log('📊 AI Result:', aiResult ? `confidence=${aiResult.confidence}, shouldAutoReply=${aiResult.shouldAutoReply}` : 'null');

          if (aiResult) {
            if (aiResult.retrievalError) {
              console.error(`💥 [RETRIEVAL_SYSTEM_ERROR] Ticket ${ticket._id} system retrieval failure: ${aiResult.retrievalError}`);
              if (aiConfig.autoEscalation) {
                shouldEscalate = true;
                escalationReason = "retrieval_system_error";
                lowConfidenceScore = aiResult.confidence;
              }
            } else {
              if (aiResult.shouldAutoReply) {
                // Create AI response message
                const aiMessage = await Message.create({
                  tenantId: config.tenantId,
                  ticketId: ticket._id,
                  content: aiResult.response,
                  senderType: 'ai',
                  isAiGenerated: true,
                  aiConfidence: aiResult.confidence
                });

                aiResponse = aiResult.response;
                await Ticket.updateOne(
                  { _id: ticket._id, tenantId: config.tenantId, isAiHandled: { $ne: true } },
                  { $set: { isAiHandled: true } }
                );
                console.log('✅ AI response generated with confidence:', aiResult.confidence);

                if (io) {
                  io.to(`tenant:${config.tenantId}`).emit("message:new", {
                    ticketId: ticket._id,
                    message: aiMessage
                  });
                }
              } else {
                console.log(`🤖 AI confidence (${aiResult.confidence}) below threshold or auto-reply not allowed`);
                if (aiConfig.autoEscalation) {
                  shouldEscalate = true;
                  escalationReason = "low_confidence";
                  lowConfidenceScore = aiResult.confidence;
                }
              }
            }
          } else {
            console.log('🤖 AI returned null - check API key or model availability');
          }
        } else {
          console.log('🤖 AI auto-reply not appropriate for this conversation');
        }
      } catch (error) {
        console.error('❌ AI response generation failed:', error);
      }
    }
  }

  // Handle escalation if triggered
  if (shouldEscalate && ticket.status !== 'escalated') {
    console.log(`⚠️ Escalating ticket ${ticket._id} due to ${escalationReason}`);
    await ticketService.updateTicket(config.tenantId, ticket._id, { status: "escalated" }, null);

    // If escalation reason is low_confidence, generate AI summary
    if (escalationReason === "low_confidence") {
      try {
        const fullHistory = await Message.find({
          tenantId: config.tenantId,
          ticketId: ticket._id
        })
        .sort({ createdAt: 1 })
        .lean();

        console.log(`🤖 Generating low_confidence summary for ticket ${ticket._id}. History length: ${fullHistory.length}`);
        
        const summaryText = await aiService.generateSummary(fullHistory);
        if (summaryText) {
          const summaryMessage = await Message.create({
            tenantId: config.tenantId,
            ticketId: ticket._id,
            content: summaryText,
            senderType: 'ai',
            isAiGenerated: true,
            isSummary: true,
            aiConfidence: lowConfidenceScore
          });

          console.log('✅ AI summary message created:', summaryMessage._id);

          if (io) {
            io.to(`tenant:${config.tenantId}`).emit("message:new", {
              ticketId: ticket._id,
              message: summaryMessage
            });
          }
        }
      } catch (sumErr) {
        console.error('❌ Failed to generate or save chat summary on escalation:', sumErr);
      }
    }

    // Find the created ticket Notification and emit notification:new
    try {
      const notification = await Notification.findOne({
        tenantId: config.tenantId,
        "metadata.ticketId": ticket._id,
        type: "ticket_escalated"
      }).sort({ createdAt: -1 });

      if (notification && io) {
        console.log(`📡 Emitting ticket_escalated notification via socket:`, notification._id);
        io.to(`tenant:${config.tenantId}`).emit("notification:new", notification);
        io.to(`user:${notification.userId}`).emit("notification:new", notification);
      }
    } catch (notifErr) {
      console.error('❌ Failed to find or emit notification:', notifErr);
    }
  }
  
  // Fallback offline message if no AI response and widget is offline
  if (!aiResponse && !config.isOnline) {
    aiResponse = config.offlineMessage;
    
    // Create offline auto-response message
    const offlineMessage = await Message.create({
      tenantId: config.tenantId,
      ticketId: ticket._id,
      content: aiResponse,
      senderType: 'ai',
      isAiGenerated: true
    });

    if (io) {
      io.to(`tenant:${config.tenantId}`).emit("message:new", {
        ticketId: ticket._id,
        message: offlineMessage
      });
    }
  }
  
  sendSuccess(res, { 
    ticketId: ticket._id,
    response: aiResponse,
    aiUnavailableReason: !process.env.GEMINI_API_KEY
      ? "AI service unavailable — API key not configured."
      : null,
  }, "Message sent");
}));

// Initialize an authenticated, short-lived voice session for the widget (public endpoint)
router.post("/voice/session", voiceSessionRateLimiter, asyncHandler(async (req, res) => {
  const { widgetKey, ticketId, language } = req.body || {};
  const authUser = await getOptionalUserFromRequest(req);
  const sessionData = await issueVoiceSession({ widgetKey, ticketId, language, user: authUser });
  sendCreated(res, sessionData, "Voice session initialized");
}));

// List past conversations ONLY for authenticated users (unauthenticated visitors get empty list)
router.get("/conversations", asyncHandler(async (req, res) => {
  const { widgetKey } = req.query;
  if (!widgetKey) {
    return sendError(res, "widgetKey is required", 400);
  }

  const config = await WidgetConfig.findOne({ widgetKey }).lean();
  if (!config) {
    return sendError(res, "Widget not found", 404);
  }

  const authUser = await getOptionalUserFromRequest(req);
  if (!authUser) {
    return sendSuccess(res, { authenticated: false, conversations: [] }, "Not authenticated");
  }

  const tickets = await Ticket.find({
    tenantId: config.tenantId,
    createdBy: authUser._id,
  })
    .sort({ updatedAt: -1 })
    .limit(20)
    .select("title status channel updatedAt createdAt")
    .lean();

  const ticketIds = tickets.map((t) => t._id);
  const lastMsgs = ticketIds.length
    ? await Message.aggregate([
        { $match: { ticketId: { $in: ticketIds }, isSummary: { $ne: true } } },
        { $sort: { createdAt: -1 } },
        { $group: { _id: "$ticketId", content: { $first: "$content" }, createdAt: { $first: "$createdAt" } } },
      ])
    : [];

  const msgMap = {};
  for (const m of lastMsgs) {
    msgMap[String(m._id)] = m;
  }

  const conversations = tickets.map((t) => ({
    ticketId: t._id,
    title: t.title,
    preview: msgMap[String(t._id)]?.content || t.title,
    updatedAt: msgMap[String(t._id)]?.createdAt || t.updatedAt,
    status: t.status,
  }));

  sendSuccess(res, { authenticated: true, conversations }, "Conversations retrieved");
}));

// Get messages for a ticket (public endpoint for widget, scoped by widgetKey + tenantId)
router.get("/messages/:ticketId", asyncHandler(async (req, res) => {
  const { ticketId } = req.params;
  const { widgetKey } = req.query;

  if (!ticketId || !widgetKey) {
    return sendError(res, "Ticket ID and widgetKey are required", 400);
  }

  const config = await WidgetConfig.findOne({ widgetKey }).lean();
  if (!config) {
    return sendError(res, "Widget not found", 404);
  }

  const ticket = await Ticket.findOne({ _id: ticketId, tenantId: config.tenantId }).lean();
  if (!ticket) {
    return sendError(res, "Conversation not found", 404);
  }

  const messages = await Message.find({
    ticketId: ticket._id,
    tenantId: config.tenantId,
    isSummary: { $ne: true },
  })
    .sort({ createdAt: 1 })
    .select("content senderType aiConfidence modality language turnStatus createdAt")
    .lean();

  sendSuccess(res, { messages, ticketStatus: ticket.status }, "Messages retrieved");
}));

module.exports = router;