import type { Rpc } from "@opencode/plugin/rpc"

export type UserSanitySignals = {
  correcting: number
  doubtful: number
  sarcastic: number
}

export type UserSanitySnapshot = {
  sessionID: string
  lastMessageID: string
  updatedAt: number
  sanity: number
  confidence: number
  emotion: string
  emotionConfidence: number
  signals: UserSanitySignals
  trajectory: number[]
  profileLoaded: boolean
}

export type UserSanityStatus = {
  sessionID: string
  snapshot: UserSanitySnapshot | null
}

export function isValidSnapshot(value: unknown): value is UserSanitySnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (
    typeof v.sessionID !== "string" ||
    typeof v.lastMessageID !== "string" ||
    typeof v.updatedAt !== "number" ||
    !Number.isFinite(v.updatedAt) ||
    typeof v.sanity !== "number" ||
    !Number.isFinite(v.sanity) ||
    typeof v.confidence !== "number" ||
    !Number.isFinite(v.confidence) ||
    typeof v.emotion !== "string" ||
    typeof v.emotionConfidence !== "number" ||
    !Number.isFinite(v.emotionConfidence) ||
    typeof v.profileLoaded !== "boolean" ||
    !Array.isArray(v.trajectory) ||
    !v.trajectory.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    return false
  }
  const sig = v.signals as Record<string, unknown> | undefined
  return Boolean(
    sig &&
      typeof sig === "object" &&
      !Array.isArray(sig) &&
      typeof sig.correcting === "number" &&
      Number.isFinite(sig.correcting) &&
      typeof sig.doubtful === "number" &&
      Number.isFinite(sig.doubtful) &&
      typeof sig.sarcastic === "number" &&
      Number.isFinite(sig.sarcastic),
  )
}

const snapshotSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    lastMessageID: { type: "string" },
    updatedAt: { type: "number" },
    sanity: { type: "number" },
    confidence: { type: "number" },
    emotion: { type: "string" },
    emotionConfidence: { type: "number" },
    signals: {
      type: "object",
      properties: {
        correcting: { type: "number" },
        doubtful: { type: "number" },
        sarcastic: { type: "number" },
      },
      required: ["correcting", "doubtful", "sarcastic"],
      additionalProperties: false,
    },
    trajectory: {
      type: "array",
      items: { type: "number" },
    },
    profileLoaded: { type: "boolean" },
  },
  required: [
    "sessionID",
    "lastMessageID",
    "updatedAt",
    "sanity",
    "confidence",
    "emotion",
    "emotionConfidence",
    "signals",
    "trajectory",
    "profileLoaded",
  ],
  additionalProperties: false,
} as const

const statusSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    snapshot: {
      anyOf: [snapshotSchema, { type: "null" }],
    },
  },
  required: ["sessionID", "snapshot"],
  additionalProperties: false,
} as const

export const UserSanityRpc = {
  id: "user-sanity",
  methods: {
    status: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: statusSchema,
    },
  },
  events: {
    updated: {
      schema: statusSchema,
    },
  },
} satisfies Rpc.PortableDefinition
