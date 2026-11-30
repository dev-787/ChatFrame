const { getConversations, getMessages, sendMessage } = require("../services/inboxService");
const asyncHandler = require("../utils/asyncHandler");
const { sendSuccess, sendCreated } = require("../utils/apiResponse");

const listConversations = asyncHandler(async (req, res) => {
  const conversations = await getConversations(req.user.tenantId, req.query, req.user);
  sendSuccess(res, { conversations }, "Conversations retrieved.");
});

const getConversation = asyncHandler(async (req, res) => {
  const data = await getMessages(req.user.tenantId, req.params.ticketId, req.user);
  sendSuccess(res, data, "Messages retrieved.");
});

const send = asyncHandler(async (req, res) => {
  const { content, senderType = "agent" } = req.body;

  const message = await sendMessage(req.user.tenantId, req.params.ticketId, {
    content,
    senderId: req.user._id,
    senderType,
  });

  // Emit via Socket.io for real-time delivery
  const io = req.app.get("io");
  if (io) {
    io.to(`tenant:${req.user.tenantId}`).emit("message:new", {
      ticketId: req.params.ticketId,
      message,
    });

    // Stop any active AI voice session on this ticket when a human agent replies
    if (senderType === "agent") {
      io.of("/voice")
        .to(`voice:ticket:${req.params.ticketId}`)
        .emit("voice:handoff", {
          reason: "agent_joined",
          message: "A human support agent has joined this conversation.",
        });
      const voiceSockets = await io
        .of("/voice")
        .in(`voice:ticket:${req.params.ticketId}`)
        .fetchSockets();
      for (const vs of voiceSockets) {
        vs.disconnect(true);
      }
    }
  }

  sendCreated(res, { message }, "Message sent.");
});

module.exports = { listConversations, getConversation, send };