const mongoose = require("mongoose");

const VOICE_SESSION_STATUS = [
  "initializing",
  "active",
  "ended",
  "escalated",
  "failed",
  "timeout",
];

const voiceSessionSchema = new mongoose.Schema(
  {
    sessionId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    tenantId: {
      type: String,
      required: true,
      index: true,
    },
    ticketId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Ticket",
      required: true,
      index: true,
    },
    widgetKey: {
      type: String,
      required: true,
    },
    model: {
      type: String,
      default: "gemini-2.5-flash-native-audio-latest",
    },
    status: {
      type: String,
      enum: VOICE_SESSION_STATUS,
      default: "initializing",
      index: true,
    },
    language: {
      type: String,
      default: "auto",
    },
    startedAt: {
      type: Date,
      default: null,
    },
    endedAt: {
      type: Date,
      default: null,
    },
    durationSeconds: {
      type: Number,
      default: 0,
    },
    terminationReason: {
      type: String,
      default: null,
    },
    usageMetrics: {
      audioChunksIn: { type: Number, default: 0 },
      audioBytesIn: { type: Number, default: 0 },
      audioChunksOut: { type: Number, default: 0 },
      audioBytesOut: { type: Number, default: 0 },
      toolCallsCount: { type: Number, default: 0 },
      interruptionsCount: { type: Number, default: 0 },
    },
    errorState: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

voiceSessionSchema.index({ tenantId: 1, ticketId: 1, createdAt: -1 });
voiceSessionSchema.index({ tenantId: 1, status: 1 });

const VoiceSession = mongoose.model("VoiceSession", voiceSessionSchema);

module.exports = { VoiceSession, VOICE_SESSION_STATUS };
