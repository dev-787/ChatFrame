const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { v4: uuidv4 } = require("uuid");
const WidgetConfig = require("../../models/WidgetConfig");
const AIConfig = require("../../models/AIConfig");
const { Ticket } = require("../../models/Ticket");
const Message = require("../../models/Message");
const { VoiceSession } = require("../../models/VoiceSession");
const { getRedis } = require("../../config/redis");
const AppError = require("../../utils/AppError");
const logger = require("../../utils/logger");

const VOICE_TOKEN_TTL_SECONDS = 120;
const MAX_TENANT_CONCURRENT_VOICE = parseInt(
  process.env.VOICE_MAX_CONCURRENT_PER_TENANT || "5",
  10
);

function getVoiceJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET is not configured.");
  }
  return secret;
}

function signVoiceToken({ sessionId, tenantId, ticketId, widgetKey, jti }) {
  return jwt.sign(
    {
      sub: sessionId,
      tenantId,
      ticketId: String(ticketId),
      widgetKey,
      jti,
      purpose: "voice_session",
    },
    getVoiceJwtSecret(),
    {
      expiresIn: VOICE_TOKEN_TTL_SECONDS,
      issuer: "chatframe",
      audience: "chatframe-voice",
    }
  );
}

function verifyVoiceToken(token) {
  const decoded = jwt.verify(token, getVoiceJwtSecret(), {
    issuer: "chatframe",
    audience: "chatframe-voice",
  });
  if (decoded.purpose !== "voice_session" || !decoded.tenantId || !decoded.ticketId || !decoded.jti) {
    throw new Error("Invalid voice token payload.");
  }
  return decoded;
}

async function getTenantConcurrentCount(tenantId) {
  try {
    const redis = getRedis();
    const val = await redis.get(`voice:concurrent:${tenantId}`);
    return val ? Math.max(0, parseInt(val, 10)) : 0;
  } catch {
    return VoiceSession.countDocuments({ tenantId, status: { $in: ["initializing", "active"] } });
  }
}

async function incrementTenantConcurrency(tenantId) {
  try {
    const redis = getRedis();
    const key = `voice:concurrent:${tenantId}`;
    const count = await redis.incr(key);
    await redis.expire(key, 1800); // 30m safety TTL
    return count;
  } catch {
    return 1;
  }
}

async function decrementTenantConcurrency(tenantId) {
  try {
    const redis = getRedis();
    const key = `voice:concurrent:${tenantId}`;
    const next = await redis.decr(key);
    if (next <= 0) {
      await redis.del(key);
    }
  } catch {
    // Ignore Redis cleanup failure
  }
}

async function consumeVoiceTokenJti(jti, sessionId) {
  try {
    const redis = getRedis();
    const deleted = await redis.del(`voice:jti:${jti}`);
    return deleted === 1;
  } catch {
    // Fallback if Redis is temporarily unavailable: allow only while VoiceSession is still initializing
    const session = await VoiceSession.findOne({ sessionId, status: "initializing" }).lean();
    return Boolean(session);
  }
}

/**
 * Validate widgetKey, tenant availability, ticket ownership, and issue a
 * short-lived single-use voiceToken bound to a single tenant and ticket.
 */
async function issueVoiceSession({ widgetKey, ticketId = null, language = "auto", user = null }) {
  const keyPrefix = typeof widgetKey === "string" ? `${widgetKey.slice(0, 9)}...` : "missing";
  logger.info("[VOICE_AUTH] Request received", { keyPrefix, hasTicketId: Boolean(ticketId), language });

  if (!widgetKey || typeof widgetKey !== "string") {
    logger.warn("[VOICE_AUTH] Missing or invalid widgetKey format");
    throw new AppError("widgetKey is required.", 400);
  }

  const config = await WidgetConfig.findOne({ widgetKey }).lean();
  if (!config) {
    logger.warn("[VOICE_AUTH] Widget lookup failed", { keyPrefix });
    throw new AppError("Widget not found.", 404);
  }
  if (!config.isOnline) {
    logger.warn("[VOICE_AUTH] Widget inactive/offline", { tenantId: config.tenantId });
    throw new AppError("Support is currently offline.", 403);
  }

  let aiConfig = await AIConfig.findOne({ tenantId: config.tenantId }).lean();
  if (!aiConfig) {
    aiConfig = await AIConfig.create({ tenantId: config.tenantId });
  }

  // Note: .lean() omits Mongoose schema defaults on pre-Phase-2 documents where voiceEnabled is undefined.
  // Treat undefined as enabled (true), while explicit false disables voice.
  const isAiEnabled = aiConfig.isEnabled !== false;
  const isVoiceEnabled = aiConfig.voiceEnabled !== false;
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);

  if (!hasGeminiKey) {
    logger.warn("[VOICE_AUTH] Voice unavailable — GEMINI_API_KEY not configured", {
      tenantId: config.tenantId,
    });
    throw new AppError("Voice AI service unavailable — API key not configured.", 503);
  }

  if (!isAiEnabled || !isVoiceEnabled) {
    logger.warn("[VOICE_AUTH] Voice disabled for tenant", {
      tenantId: config.tenantId,
      isAiEnabled,
      isVoiceEnabled,
    });
    throw new AppError("Voice AI is currently disabled for this workspace.", 403);
  }

  const activeCount = await getTenantConcurrentCount(config.tenantId);
  if (activeCount >= MAX_TENANT_CONCURRENT_VOICE) {
    logger.warn("[VOICE_AUTH] Concurrent session limit reached", {
      tenantId: config.tenantId,
      activeCount,
      max: MAX_TENANT_CONCURRENT_VOICE,
    });
    throw new AppError(
      "All voice lines are currently busy. Please try again shortly or use text chat.",
      429
    );
  }

  let ticket;
  if (ticketId) {
    if (!mongoose.Types.ObjectId.isValid(ticketId)) {
      logger.warn("[VOICE_AUTH] Invalid ticketId format", { tenantId: config.tenantId });
      throw new AppError("Invalid ticketId.", 400);
    }
    ticket = await Ticket.findOne({ _id: ticketId, tenantId: config.tenantId });
    if (!ticket) {
      logger.warn("[VOICE_AUTH] Ticket ownership validation failed", {
        tenantId: config.tenantId,
        ticketId,
      });
      throw new AppError("Conversation not found for this widget.", 404);
    }
    if (ticket.status === "closed") {
      logger.warn("[VOICE_AUTH] Ticket is closed", { tenantId: config.tenantId, ticketId });
      throw new AppError("This conversation is closed. Please start a new chat.", 400);
    }
    if (ticket.status === "escalated") {
      logger.warn("[VOICE_AUTH] Ticket already escalated", { tenantId: config.tenantId, ticketId });
      throw new AppError(
        "This conversation has been escalated to a human agent. Please continue via text.",
        409
      );
    }
    const agentReplied = await Message.exists({
      tenantId: config.tenantId,
      ticketId: ticket._id,
      senderType: "agent",
    });
    if (agentReplied) {
      logger.warn("[VOICE_AUTH] Ticket already handled by human agent", {
        tenantId: config.tenantId,
        ticketId,
      });
      throw new AppError(
        "A human support agent is already handling this conversation. Please continue via text.",
        409
      );
    }
  } else {
    ticket = await Ticket.create({
      tenantId: config.tenantId,
      title: "Voice Support Conversation",
      description: "Started via voice widget",
      createdBy: user?._id || null,
      customerName: user ? `${user.firstName || ""} ${user.lastName || ""}`.trim() || "Customer" : "Website Visitor",
      customerEmail: user?.email || null,
      channel: "voice",
      status: "open",
      priority: "medium",
    });
  }

  const sessionId = uuidv4();
  const jti = uuidv4();
  const maxDurationSeconds = aiConfig.voiceMaxDurationSeconds || 300;
  const supportedLanguages = aiConfig.voiceSupportedLanguages || ["en", "hi", "gu", "ta"];

  await VoiceSession.create({
    sessionId,
    tenantId: config.tenantId,
    ticketId: ticket._id,
    widgetKey,
    language: typeof language === "string" ? language : "auto",
    status: "initializing",
  });

  try {
    const redis = getRedis();
    await redis.set(`voice:jti:${jti}`, sessionId, "EX", VOICE_TOKEN_TTL_SECONDS);
  } catch (err) {
    logger.warn("[VOICE_AUTH] Redis unavailable when storing voice jti", { message: err.message });
  }

  const voiceToken = signVoiceToken({
    sessionId,
    tenantId: config.tenantId,
    ticketId: ticket._id,
    widgetKey,
    jti,
  });

  logger.info("[VOICE_AUTH] Session authorization successful", {
    tenantId: config.tenantId,
    ticketId: ticket._id.toString(),
    sessionId,
  });

  return {
    voiceToken,
    sessionId,
    ticketId: ticket._id.toString(),
    expiresInSeconds: VOICE_TOKEN_TTL_SECONDS,
    maxDurationSeconds,
    supportedLanguages,
  };
}

module.exports = {
  signVoiceToken,
  verifyVoiceToken,
  issueVoiceSession,
  consumeVoiceTokenJti,
  incrementTenantConcurrency,
  decrementTenantConcurrency,
  getTenantConcurrentCount,
  MAX_TENANT_CONCURRENT_VOICE,
};
