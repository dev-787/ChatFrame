const { createLiveSession, DEFAULT_LIVE_MODEL } = require("../services/voice/geminiLiveClient");
const {
  verifyVoiceToken,
  consumeVoiceTokenJti,
  incrementTenantConcurrency,
  decrementTenantConcurrency,
} = require("../services/voice/voiceAuthService");
const { VOICE_TOOL_DECLARATIONS, executeVoiceTool } = require("../services/voice/voiceTools");
const AIConfig = require("../models/AIConfig");
const WidgetConfig = require("../models/WidgetConfig");
const { Ticket } = require("../models/Ticket");
const Message = require("../models/Message");
const { KnowledgeChunk } = require("../models/KnowledgeChunk");
const { VoiceSession } = require("../models/VoiceSession");
const logger = require("../utils/logger");

const MAX_POC_SESSIONS = parseInt(process.env.VOICE_POC_MAX_SESSIONS || "5", 10);
const DEFAULT_MAX_DURATION_MS = parseInt(
  process.env.VOICE_POC_MAX_DURATION_MS || String(5 * 60 * 1000),
  10
);
const IDLE_TIMEOUT_MS = parseInt(process.env.VOICE_IDLE_TIMEOUT_MS || "90000", 10);
const MAX_AUDIO_CHUNK_BYTES = 64 * 1024;

const activePocSessions = new Map();

/**
 * Production Socket.IO /voice namespace.
 * - Requires a short-lived, single-use signed voiceToken (unless non-production POC harness).
 * - Enforces tenant isolation, concurrency, duration, idle timeout, and chunk limits.
 * - Persists voice transcripts to Message and broadcasts to agent Inbox via io.
 */
function initVoiceNamespace(io) {
  const voiceNsp = io.of("/voice");

  // ── Authentication & Replay Protection Middleware ──────────────
  voiceNsp.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.voiceToken;
      if (!token) {
        return next(new Error("Voice session token is required."));
      }

      const decoded = verifyVoiceToken(token);
      const jtiValid = await consumeVoiceTokenJti(decoded.jti, decoded.sub);
      if (!jtiValid) {
        return next(new Error("Voice session token has expired or already been used."));
      }

      const [voiceSession, ticket] = await Promise.all([
        VoiceSession.findOne({
          sessionId: decoded.sub,
          tenantId: decoded.tenantId,
          status: "initializing",
        }),
        Ticket.findOne({ _id: decoded.ticketId, tenantId: decoded.tenantId }).lean(),
      ]);

      if (!voiceSession || !ticket) {
        return next(new Error("Voice session or conversation not found."));
      }

      if (["closed", "escalated"].includes(ticket.status)) {
        return next(new Error("Conversation is closed or already escalated to a human agent."));
      }

      socket.voiceAuth = {
        isPoc: false,
        sessionId: decoded.sub,
        voiceSessionObjectId: voiceSession._id,
        tenantId: decoded.tenantId,
        ticketId: decoded.ticketId,
        widgetKey: decoded.widgetKey,
      };

      return next();
    } catch (err) {
      return next(new Error(err.message || "Invalid voice session token."));
    }
  });

  voiceNsp.on("connection", (socket) => {
    const auth = socket.voiceAuth || { isPoc: true };
    logger.info(
      `🎧 Voice client connected: socketId=${socket.id} mode=${auth.isPoc ? "poc" : "prod"} tenantId=${auth.tenantId || "none"}`
    );

    if (!auth.isPoc && auth.ticketId) {
      socket.join(`voice:ticket:${auth.ticketId}`);
    }

    let liveSession = null;
    let durationTimer = null;
    let idleTimer = null;
    let isStarting = false;
    let isCleanedUp = false;
    let concurrencyIncremented = false;
    let handoffTriggered = false;
    let escalatedPendingClose = false;
    let closeAfterTurn = false;
    let startedAtMs = null;
    let connectStartedAt = null;
    let firstAudioLogged = false;

    const cancelledToolIds = new Set();
    const turnBuffers = { customer: "", ai: "" };
    const usageMetrics = {
      audioChunksIn: 0,
      audioBytesIn: 0,
      audioChunksOut: 0,
      audioBytesOut: 0,
      toolCallsCount: 0,
      interruptionsCount: 0,
    };

    let sessionLanguage = "auto";

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        logger.info(`⏱️ Voice session idle timeout: socketId=${socket.id}`);
        socket.emit("voice:error", { message: "Voice session timed out due to inactivity." });
        cleanupSession("idle_timeout", "timeout");
      }, IDLE_TIMEOUT_MS);
    };

    const flushTurnBuffer = async (role, turnStatus = "complete") => {
      const content = (turnBuffers[role] || "").trim();
      turnBuffers[role] = "";
      if (!content || auth.isPoc) return;

      try {
        const msg = await Message.create({
          tenantId: auth.tenantId,
          ticketId: auth.ticketId,
          senderType: role === "customer" ? "customer" : "ai",
          content,
          isAiGenerated: role === "ai",
          modality: "voice",
          language: sessionLanguage,
          voiceSessionId: auth.voiceSessionObjectId,
          turnStatus,
        });

        if (role === "ai") {
          await Ticket.updateOne(
            { _id: auth.ticketId, tenantId: auth.tenantId, isAiHandled: { $ne: true } },
            { $set: { isAiHandled: true } }
          );
        }

        io.to(`tenant:${auth.tenantId}`).emit("message:new", {
          ticketId: auth.ticketId,
          message: msg,
        });
      } catch (err) {
        logger.error("❌ Failed to persist voice transcript:", {
          tenantId: auth.tenantId,
          message: err.message,
        });
      }
    };

    const cleanupSession = async (reason = "stopped", finalStatus = "ended") => {
      if (isCleanedUp && !liveSession) return;
      isCleanedUp = true;

      if (durationTimer) {
        clearTimeout(durationTimer);
        durationTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }

      // Persist any partial/incomplete turns before closing
      await flushTurnBuffer("customer", reason === "stopped" ? "complete" : "incomplete");
      await flushTurnBuffer("ai", reason === "stopped" ? "complete" : "incomplete");

      if (liveSession) {
        liveSession.close();
        liveSession = null;
      }

      if (auth.isPoc) {
        activePocSessions.delete(socket.id);
      } else {
        if (concurrencyIncremented) {
          concurrencyIncremented = false;
          await decrementTenantConcurrency(auth.tenantId);
        }
        const endedAt = new Date();
        const durationSeconds = startedAtMs
          ? Math.max(0, Math.round((Date.now() - startedAtMs) / 1000))
          : 0;

        try {
          const current = await VoiceSession.findById(auth.voiceSessionObjectId).lean();
          const resolvedStatus =
            current?.status === "escalated" ? "escalated" : finalStatus;
          await VoiceSession.findByIdAndUpdate(auth.voiceSessionObjectId, {
            status: resolvedStatus,
            endedAt,
            durationSeconds,
            terminationReason: current?.terminationReason || reason,
            usageMetrics,
          });
          logger.info("[VOICE_METRICS] Session finalized", {
            sessionId: auth.sessionId,
            tenantId: auth.tenantId,
            status: resolvedStatus,
            terminationReason: current?.terminationReason || reason,
            durationSeconds,
            toolCallsCount: usageMetrics.toolCallsCount,
            interruptionsCount: usageMetrics.interruptionsCount,
          });
        } catch (err) {
          logger.error("❌ Failed to finalize VoiceSession:", { message: err.message });
        }
      }

      socket.emit("voice:status", { status: "disconnected", reason });
    };

    socket.on("voice:start", async (payload = {}) => {
      if (liveSession || isStarting) {
        socket.emit("voice:error", { message: "Voice session already active." });
        return;
      }

      if (auth.isPoc && activePocSessions.size >= MAX_POC_SESSIONS) {
        socket.emit("voice:error", {
          message: `Max concurrent POC voice sessions (${MAX_POC_SESSIONS}) reached.`,
        });
        return;
      }

      sessionLanguage = typeof payload.language === "string" ? payload.language : "auto";
      isStarting = true;
      isCleanedUp = false;
      firstAudioLogged = false;
      connectStartedAt = Date.now();
      socket.emit("voice:status", { status: "connecting", language: sessionLanguage });

      try {
        let systemInstruction;
        let maxDurationMs = DEFAULT_MAX_DURATION_MS;
        let tools = null;
        let priorMessages = [];

        if (!auth.isPoc) {
          await incrementTenantConcurrency(auth.tenantId);
          concurrencyIncremented = true;

          const [aiConfig, widgetConfig, history, kbChunks] = await Promise.all([
            AIConfig.findOne({ tenantId: auth.tenantId }).lean(),
            WidgetConfig.findOne({ tenantId: auth.tenantId }).lean(),
            Message.find({
              tenantId: auth.tenantId,
              ticketId: auth.ticketId,
              isSummary: { $ne: true },
            })
              .sort({ createdAt: -1 })
              .limit(8)
              .lean(),
            KnowledgeChunk.find({
              tenantId: auth.tenantId,
              needsReview: false,
              status: "active",
            })
              .limit(30)
              .select("category title content")
              .lean(),
          ]);

          priorMessages = history.reverse();
          const companyName = widgetConfig?.companyName || "ChatFrame";
          const basePrompt =
            aiConfig?.systemPrompt ||
            `You are a professional customer support assistant for ${companyName}.`;
          const tone = aiConfig?.responseTone
            ? ` Your tone should be ${aiConfig.responseTone}.`
            : "";

          const kbBlock =
            kbChunks.length > 0 && kbChunks.length <= 25
              ? `\n\n--- COMPANY KNOWLEDGE BASE ---\n${kbChunks
                  .map((c) => `[${(c.category || "GENERAL").toUpperCase()}] ${c.title}: ${c.content}`)
                  .join("\n\n")}\n--- END KNOWLEDGE BASE ---`
              : "";

          systemInstruction = `${basePrompt}${tone}
You are speaking in a real-time voice support call for ${companyName}. Keep answers concise (1-3 sentences), natural, and helpful.
${kbBlock ? "Answer directly using the COMPANY KNOWLEDGE BASE below. Only call search_knowledge_base if you need more detail." : "Always call search_knowledge_base before answering company-specific questions about policies, pricing, products, or procedures."}
If a fact is not in the knowledge base, say so honestly instead of inventing details. If the customer explicitly asks for a human agent or you cannot answer, call request_human_agent.
Respond naturally in the customer's language (English, Hindi, Gujarati, Tamil, etc.).${kbBlock}`;

          maxDurationMs = (aiConfig?.voiceMaxDurationSeconds || 300) * 1000;
          tools = [{ functionDeclarations: VOICE_TOOL_DECLARATIONS }];
        }

        liveSession = await createLiveSession({
          language: sessionLanguage,
          systemInstruction,
          tools,
          onSetupComplete: async ({ model } = {}) => {
            const connectMs = Date.now() - connectStartedAt;
            startedAtMs = Date.now();

            if (!auth.isPoc) {
              await VoiceSession.findByIdAndUpdate(auth.voiceSessionObjectId, {
                status: "active",
                model: model || DEFAULT_LIVE_MODEL,
                language: sessionLanguage,
                startedAt: new Date(startedAtMs),
              });

              // Seed recent text conversation context into Gemini Live
              if (priorMessages.length > 0 && liveSession) {
                const turns = priorMessages.map((m) => ({
                  role: m.senderType === "customer" ? "user" : "model",
                  parts: [{ text: m.content }],
                }));
                liveSession.sendClientContent(turns, false);
              }
            }

            resetIdleTimer();
            logger.info("[VOICE_METRICS] Session ready", {
              sessionId: auth.sessionId || socket.id,
              tenantId: auth.tenantId || "poc",
              connectMs,
              language: sessionLanguage,
            });
            socket.emit("voice:status", {
              status: "ready",
              model: model || DEFAULT_LIVE_MODEL,
              language: sessionLanguage,
              connectMs,
              ticketId: auth.ticketId || null,
            });
          },
          onAudio: (pcmBuffer, mimeType) => {
            if (!firstAudioLogged && startedAtMs) {
              firstAudioLogged = true;
              logger.info("[VOICE_METRICS] First AI audio", {
                sessionId: auth.sessionId || socket.id,
                tenantId: auth.tenantId || "poc",
                msSinceReady: Date.now() - startedAtMs,
              });
            }
            usageMetrics.audioChunksOut += 1;
            usageMetrics.audioBytesOut += pcmBuffer.byteLength;
            socket.emit("voice:audio", pcmBuffer, { mimeType });
          },
          onTranscript: async (entry) => {
            if (!entry) return;
            const { role, text = "", finished = false } = entry;
            socket.emit("voice:transcript", entry);

            const otherRole = role === "customer" ? "ai" : "customer";
            if (turnBuffers[otherRole]) {
              await flushTurnBuffer(otherRole, "complete");
            }

            if (text) {
              turnBuffers[role] = `${turnBuffers[role]}${text}`;
            }

            if (finished) {
              await flushTurnBuffer(role, "complete");
            }
          },
          onToolCall: async (functionCalls) => {
            if (auth.isPoc) return;
            for (const fc of functionCalls) {
              if (cancelledToolIds.has(fc.id)) {
                cancelledToolIds.delete(fc.id);
                continue;
              }
              usageMetrics.toolCallsCount += 1;
              socket.emit("voice:tool_status", { name: fc.name, status: "running" });

              const result = await executeVoiceTool({
                name: fc.name,
                args: fc.args,
                tenantId: auth.tenantId,
                ticketId: auth.ticketId,
                voiceSessionObjectId: auth.voiceSessionObjectId,
                io,
                onEscalated: (reason) => {
                  escalatedPendingClose = true;
                  socket.emit("voice:handoff", {
                    reason,
                    message: "Connecting you to a human support agent. You can continue via text.",
                  });
                },
              });

              if (!cancelledToolIds.has(fc.id) && liveSession) {
                liveSession.sendToolResponse([
                  {
                    id: fc.id,
                    name: fc.name,
                    response: { output: result },
                  },
                ]);
              }
            }
          },
          onToolCallCancellation: (ids) => {
            for (const id of ids) cancelledToolIds.add(id);
          },
          onInterrupted: async () => {
            usageMetrics.interruptionsCount += 1;
            await flushTurnBuffer("ai", "interrupted");
            socket.emit("voice:interrupted", { timestamp: Date.now() });
          },
          onTurnComplete: async () => {
            await flushTurnBuffer("customer", "complete");
            await flushTurnBuffer("ai", "complete");
            socket.emit("voice:turn_complete", { timestamp: Date.now() });

            if (escalatedPendingClose) {
              setTimeout(() => {
                cleanupSession("human_handoff", "escalated");
              }, 800);
            } else if (closeAfterTurn) {
              setTimeout(() => {
                cleanupSession("client_stopped", "ended");
              }, 300);
            }
          },
          onError: async (err) => {
            if (!auth.isPoc) {
              await VoiceSession.findByIdAndUpdate(auth.voiceSessionObjectId, {
                errorState: err.message,
              }).catch(() => {});
            }
            socket.emit("voice:error", { message: err.message });
            cleanupSession("gemini_error", "failed");
          },
          onClose: () => {
            cleanupSession("gemini_closed", "ended");
          },
        });

        if (auth.isPoc) {
          activePocSessions.set(socket.id, { startedAt: Date.now(), language: sessionLanguage });
        }

        durationTimer = setTimeout(() => {
          socket.emit("voice:error", {
            message: "Voice session reached maximum allowed duration.",
          });
          cleanupSession("max_duration_reached", "timeout");
        }, maxDurationMs);
      } catch (err) {
        logger.error("❌ Failed to start Gemini Live session:", { message: err.message });
        socket.emit("voice:error", { message: err.message || "Failed to connect to Gemini Live." });
        cleanupSession("start_failed", "failed");
      } finally {
        isStarting = false;
      }
    });

    socket.on("voice:audio", (audioChunk) => {
      if (!liveSession || !audioChunk) return;
      const byteLength = audioChunk.byteLength ?? audioChunk.length ?? 0;
      if (byteLength === 0 || byteLength > MAX_AUDIO_CHUNK_BYTES) return;

      usageMetrics.audioChunksIn += 1;
      usageMetrics.audioBytesIn += byteLength;
      resetIdleTimer();
      liveSession.sendAudio(audioChunk);
    });

    socket.on("voice:text", (payload = {}) => {
      if (!liveSession || !payload.text) return;
      resetIdleTimer();
      liveSession.sendText(payload.text);
    });

    socket.on("voice:end_turn", (payload = {}) => {
      if (!liveSession) return;
      if (payload.closeAfterReply) closeAfterTurn = true;
      resetIdleTimer();
      liveSession.endAudioTurn();
    });

    socket.on("voice:request_human", async () => {
      if (auth.isPoc || handoffTriggered) return;
      handoffTriggered = true;
      logger.info("[VOICE_METRICS] Human handoff requested", {
        sessionId: auth.sessionId,
        tenantId: auth.tenantId,
        ticketId: auth.ticketId,
      });
      await executeVoiceTool({
        name: "request_human_agent",
        args: { reason: "Customer clicked Request Human Agent during voice call" },
        tenantId: auth.tenantId,
        ticketId: auth.ticketId,
        voiceSessionObjectId: auth.voiceSessionObjectId,
        io,
        onEscalated: (reason) => {
          socket.emit("voice:handoff", {
            reason,
            message: "A human support agent has been notified. You can continue via text.",
          });
        },
      });
      await cleanupSession("human_handoff", "escalated");
    });

    socket.on("voice:stop", () => {
      cleanupSession("client_stopped", "ended");
    });

    socket.on("disconnect", (reason) => {
      logger.info(`🎧 Voice client disconnected: socketId=${socket.id} reason=${reason}`);
      cleanupSession("socket_disconnected", "ended");
    });
  });

  return voiceNsp;
}

module.exports = initVoiceNamespace;
