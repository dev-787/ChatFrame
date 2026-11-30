const { GoogleGenAI, Modality } = require("@google/genai");
const logger = require("../../utils/logger");

const DEFAULT_LIVE_MODEL =
  process.env.GEMINI_LIVE_MODEL || "gemini-2.5-flash-native-audio-latest";

const LANGUAGE_INSTRUCTIONS = {
  en: "Respond naturally and concisely in English.",
  hi: "Respond naturally and concisely in Hindi (हिन्दी). Understand spoken Hindi and English.",
  gu: "Respond naturally and concisely in Gujarati (ગુજરાતી). Understand spoken Gujarati, Hindi, and English.",
  ta: "Respond naturally and concisely in Tamil (தமிழ்). Understand spoken Tamil and English.",
  auto: "Detect the customer's spoken language (English, Hindi, Gujarati, Tamil, or others) and respond naturally in the same language.",
};

/**
 * Create a server-side Gemini Live API session using @google/genai.
 * Keeps GEMINI_API_KEY strictly on the backend.
 */
async function createLiveSession({
  language = "auto",
  systemInstruction,
  tools = null,
  onOpen,
  onSetupComplete,
  onAudio,
  onTranscript,
  onToolCall,
  onToolCallCancellation,
  onInterrupted,
  onTurnComplete,
  onError,
  onClose,
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured on the backend.");
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: "v1beta" },
  });

  const langHint = LANGUAGE_INSTRUCTIONS[language] || LANGUAGE_INSTRUCTIONS.auto;
  const fullInstruction =
    systemInstruction ||
    `You are ChatFrame's helpful AI customer support voice assistant. Keep spoken answers clear, warm, and concise (1-3 sentences unless more detail is requested). ${langHint}`;

  let isClosed = false;

  const liveConfig = {
    responseModalities: [Modality.AUDIO],
    systemInstruction: fullInstruction,
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  };

  if (Array.isArray(tools) && tools.length > 0) {
    liveConfig.tools = tools;
  }

  const session = await ai.live.connect({
    model: DEFAULT_LIVE_MODEL,
    config: liveConfig,
    callbacks: {
      onopen: () => {
        logger.info(`🎙️ Gemini Live session opened (model=${DEFAULT_LIVE_MODEL}, lang=${language})`);
        onOpen?.();
      },
      onmessage: (message) => {
        if (message.setupComplete) {
          onSetupComplete?.({ model: DEFAULT_LIVE_MODEL });
        }

        if (message.toolCall?.functionCalls?.length) {
          onToolCall?.(message.toolCall.functionCalls);
        }

        if (message.toolCallCancellation?.ids?.length) {
          onToolCallCancellation?.(message.toolCallCancellation.ids);
        }

        const sc = message.serverContent;
        if (!sc) return;

        if (sc.interrupted) {
          onInterrupted?.();
        }

        if (sc.inputTranscription && (sc.inputTranscription.text || sc.inputTranscription.finished)) {
          onTranscript?.({
            role: "customer",
            text: sc.inputTranscription.text || "",
            finished: Boolean(sc.inputTranscription.finished),
          });
        }

        if (sc.outputTranscription && (sc.outputTranscription.text || sc.outputTranscription.finished)) {
          onTranscript?.({
            role: "ai",
            text: sc.outputTranscription.text || "",
            finished: Boolean(sc.outputTranscription.finished),
          });
        }

        if (sc.modelTurn?.parts) {
          for (const part of sc.modelTurn.parts) {
            if (part.inlineData?.data && part.inlineData?.mimeType?.startsWith("audio/pcm")) {
              const pcmBuffer = Buffer.from(part.inlineData.data, "base64");
              onAudio?.(pcmBuffer, part.inlineData.mimeType);
            }
          }
        }

        if (sc.turnComplete) {
          onTurnComplete?.();
        }
      },
      onerror: (err) => {
        const msg = err?.message || "Gemini Live WebSocket error";
        logger.error("❌ Gemini Live session error:", { message: msg });
        onError?.(new Error(msg));
      },
      onclose: (event) => {
        if (!isClosed) {
          isClosed = true;
          logger.info("🔌 Gemini Live session closed", {
            code: event?.code,
            reason: event?.reason || "normal",
          });
          onClose?.(event);
        }
      },
    },
  });

  return {
    model: DEFAULT_LIVE_MODEL,
    sendAudio: (pcmInput) => {
      if (isClosed) return;
      const buf = Buffer.isBuffer(pcmInput) ? pcmInput : Buffer.from(pcmInput);
      session.sendRealtimeInput({
        audio: {
          data: buf.toString("base64"),
          mimeType: "audio/pcm;rate=16000",
        },
      });
    },
    sendText: (text) => {
      if (isClosed || !text) return;
      session.sendRealtimeInput({ text: String(text) });
    },
    endAudioTurn: () => {
      if (isClosed) return;
      session.sendRealtimeInput({ audioStreamEnd: true });
    },
    sendClientContent: (turns, turnComplete = false) => {
      if (isClosed || !turns || turns.length === 0) return;
      session.sendClientContent({ turns, turnComplete });
    },
    sendToolResponse: (functionResponses) => {
      if (isClosed || !functionResponses || functionResponses.length === 0) return;
      session.sendToolResponse({ functionResponses });
    },
    close: () => {
      if (isClosed) return;
      isClosed = true;
      try {
        session.close();
      } catch (err) {
        logger.warn("Error closing Gemini Live session:", { message: err.message });
      }
    },
  };
}

module.exports = {
  createLiveSession,
  DEFAULT_LIVE_MODEL,
};
