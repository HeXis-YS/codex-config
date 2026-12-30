import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import {
  isValidSnapshot,
  UserSanityRpc,
  type UserSanitySnapshot,
  type UserSanityStatus,
} from "./rpc"

export { isValidSnapshot }

export const DEFAULT_JEV_ENDPOINT = "https://openrouter.ai/api/alpha/decisions"
export const DEFAULT_JEV_MODEL = "typesafe/jev-1.14"
export const OPENROUTER_PLACEHOLDER = "sbx-cs-openrouter"
export const DEFAULT_TIMEOUT_MS = 1500
export const MAX_TRAJECTORY = 5
const MAX_HISTORY_MESSAGES = 6
const MAX_USER_CHARS = 600
const MAX_ASSISTANT_CHARS = 400
const MAX_PROFILE_CHARS = 2000
const AUXILIARY_AGENTS = new Set(["title", "compaction", "summary"])

export const JEV_QUESTIONS = {
  sanity: {
    type: "score",
    instructions:
      "Rate the user's true underlying patience and composure toward the coding assistant right now. Judge actual intent from context and user_profile if provided, not literal wording (e.g., sarcasm or irony means low patience). Ignore frustration directed solely at third-party tools, bugs, or external libraries.",
    criteria: [
      "Depleted: furious, hostile, or completely giving up on the assistant",
      "Low: strongly frustrated, exasperated, sharply critical, or sarcastic toward the assistant",
      "Strained: mildly annoyed, impatient, skeptical, or repeating an ignored instruction",
      "Steady: calm, neutral, objective, or matter-of-fact (including polite factual corrections)",
      "High: clearly satisfied, appreciative, or relieved with the assistant's work",
    ],
  },
  emotion: {
    type: "choice",
    instructions:
      "Classify the user's primary emotional attitude directed toward the assistant (judge actual intent using context and user_profile if provided, not literal sarcasm; if swearing is only about an external tool/bug and the user is collaborating normally with the assistant, choose calm).",
    criteria: {
      calm: "Neutral, objective, routine instruction, or venting only about an external tool/bug",
      pleased: "Satisfied, appreciative, or relieved with the assistant",
      confused: "Puzzled or seeking clarification without hostility",
      impatient: "Rushing the assistant, telling it to stop talking or get to the point",
      frustrated: "Annoyed, exasperated, passive-aggressive, or dissatisfied with mistakes",
      angry: "Hostile, harshly critical, bitingly sarcastic, or yelling at the assistant",
      resigned: "Giving up on the assistant, telling it to stop touching things or abort",
    },
  },
  correcting: {
    type: "noul",
    instructions:
      "Is the user pointing out a mistake by the assistant, rejecting its action, or repeating an instruction it violated?",
    criteria: {
      true: "The user corrects, rejects, or reminds the assistant of a violated constraint.",
      false: "The user is not correcting the assistant.",
    },
  },
  doubtful: {
    type: "noul",
    instructions:
      "Is the user questioning whether the assistant actually read the context/code, verified facts, or is paying attention?",
    criteria: {
      true: "The user doubts the assistant's thoroughness, attention, or truthfulness.",
      false: "The user is not questioning the assistant's thoroughness or attention.",
    },
  },
  sarcastic: {
    type: "noul",
    instructions: "Is the user using sarcasm, irony, or passive-aggressive phrasing toward the assistant?",
    criteria: {
      true: "The user uses ironic praise, mock politeness, or passive-aggressive remarks.",
      false: "The message is straightforward / literal.",
    },
  },
} as const

export type ConversationEntry = {
  role: "user" | "assistant"
  text: string
}

export type ExtractedConversation = {
  recentConversation: ConversationEntry[]
  latestUser: { id: string; text: string; messageIndex: number } | null
  userKeys: Array<{ messageIndex: number; id: string }>
}

type ProfileCache = {
  path: string
  mtimeMs: number
  size: number
  text: string | undefined
}

let profileCache: ProfileCache | undefined

export function userSanityDir(): string {
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "user-sanity")
}

export function userSanityProfilePath(): string {
  return join(userSanityDir(), "profile.md")
}

export function resolveOpenRouterApiKey(options?: {
  env?: Record<string, string | undefined>
  credentialsFile?: string
}): string | undefined {
  const env = options?.env ?? process.env
  const envKey = env.OPENROUTER_API_KEY?.trim()
  const credPath =
    options?.credentialsFile ??
    join(env.XDG_CONFIG_HOME ?? join(env.HOME ?? homedir(), ".config"), "opencode", "credentials.yaml")

  const entries: Array<{ value: string; placeholder: string }> = []
  if (existsSync(credPath)) {
    try {
      const parsed: unknown = Bun.YAML.parse(readFileSync(credPath, "utf8"))
      if (Array.isArray(parsed)) {
        for (const raw of parsed) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
          const { value, placeholder } = raw as { value?: unknown; placeholder?: unknown }
          if (
            typeof value === "string" &&
            value.length > 0 &&
            typeof placeholder === "string" &&
            placeholder.length > 0 &&
            value !== placeholder
          ) {
            entries.push({ value, placeholder })
          }
        }
      } else if (parsed !== null && parsed !== undefined) {
        console.error(
          `[user-sanity] failed to load credentials ${credPath}: expected a YAML list of { value, placeholder } entries`,
        )
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[user-sanity] failed to load credentials ${credPath}: ${message}`)
    }
  }

  if (envKey) {
    const matched = entries.find((entry) => entry.placeholder === envKey)
    return matched ? matched.value : envKey
  }

  const byPlaceholder = entries.find((entry) => entry.placeholder === OPENROUTER_PLACEHOLDER)
  return byPlaceholder?.value
}

export function loadUserProfile(path = userSanityProfilePath()): string | undefined {
  if (!existsSync(path)) {
    if (profileCache?.path === path) profileCache = undefined
    return undefined
  }
  try {
    const stat = statSync(path)
    if (
      profileCache &&
      profileCache.path === path &&
      profileCache.mtimeMs === stat.mtimeMs &&
      profileCache.size === stat.size
    ) {
      return profileCache.text
    }
    const raw = readFileSync(path, "utf8").trim()
    const text = raw.length === 0 ? undefined : truncateHead(raw, MAX_PROFILE_CHARS)
    profileCache = { path, mtimeMs: stat.mtimeMs, size: stat.size, text }
    return text
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[user-sanity] failed to load profile ${path}: ${message}`)
    return undefined
  }
}

export function resetProfileCache(): void {
  profileCache = undefined
}

function truncateHead(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
}

function truncateTail(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `…${text.slice(text.length - Math.max(0, limit - 1)).trimStart()}`
}

const CHECKPOINT_TAG_RE = /<conversation-checkpoint\b[^>]*>[\s\S]*?<\/conversation-checkpoint>/g
const SKILL_CONTENT_RE = /<skill_content\b([^>]*)>[\s\S]*?<\/skill_content>/g
const HAS_INJECTED_SANITY_RE = /<user-sanity>\s*<current\s+sanity=/

function stripHarnessTags(text: string): string {
  return text
    .replace(/<system-update\b[^>]*>[\s\S]*?<\/system-update>/g, "")
    .replace(/<background-result\b[^>]*>[\s\S]*?<\/background-result>/g, "")
    .replace(/<orchestrator-timeout\b[^>]*>[\s\S]*?<\/orchestrator-timeout>/g, "")
    .replace(CHECKPOINT_TAG_RE, "")
    .replace(SKILL_CONTENT_RE, (_match, attrs: string) => {
      const nameMatch = attrs.match(/\bname="([^"]+)"/)
      return nameMatch ? `[invoked skill: ${nameMatch[1]}] ` : "[invoked skill] "
    })
    .replace(/<user-sanity>[\s\S]*?<\/user-sanity>/g, "")
    .trim()
}

function extractMessageText(msg: Record<string, unknown>): string {
  const source = msg.content ?? msg.parts ?? msg.text
  if (typeof source === "string") return source.trim()
  if (!Array.isArray(source)) return ""
  const parts: string[] = []
  for (const raw of source) {
    if (typeof raw === "string") {
      if (raw.trim()) parts.push(raw.trim())
      continue
    }
    if (!raw || typeof raw !== "object") continue
    const part = raw as Record<string, unknown>
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      parts.push(part.text.trim())
    }
  }
  return parts.join("\n").trim()
}

function simpleHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `h_${(h >>> 0).toString(16)}`
}

export function extractRecentTurns(messages: readonly unknown[]): ExtractedConversation {
  const entries: Array<ConversationEntry & { id?: string; messageIndex: number }> = []
  const userKeys: Array<{ messageIndex: number; id: string }> = []
  let userTurnOrdinal = 0
  let checkpointEpoch = "0"

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const raw = messages[messageIndex]
    if (!raw || typeof raw !== "object") continue
    const msg = raw as Record<string, unknown>
    if (msg.synthetic === true) continue

    const role =
      msg.type === "user" || msg.type === "prompt" || msg.role === "user"
        ? "user"
        : msg.type === "assistant" || msg.role === "assistant"
          ? "assistant"
          : undefined
    if (!role) continue

    const rawText = extractMessageText(msg)
    if (role === "user") {
      const checkpointMatches = rawText.match(CHECKPOINT_TAG_RE)
      if (checkpointMatches && checkpointMatches.length > 0) {
        checkpointEpoch = simpleHash(checkpointMatches.join("\n"))
      }
    }
    const cleaned = role === "user" ? stripHarnessTags(rawText) : rawText
    if (!cleaned) continue

    const text = role === "user" ? truncateHead(cleaned, MAX_USER_CHARS) : truncateTail(cleaned, MAX_ASSISTANT_CHARS)
    const rawId = typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : undefined
    if (role === "user") {
      userTurnOrdinal += 1
      const id = rawId ?? `${checkpointEpoch}:${userTurnOrdinal}:${simpleHash(text)}`
      userKeys.push({ messageIndex, id })
      entries.push({ role, text, id, messageIndex })
    } else {
      entries.push({ role, text, id: rawId, messageIndex })
    }
  }

  let lastUserIdx = -1
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].role === "user") {
      lastUserIdx = i
      break
    }
  }
  if (lastUserIdx === -1) {
    return { recentConversation: [], latestUser: null, userKeys: [] }
  }

  const latest = entries[lastUserIdx]
  const beforeLatest = entries
    .slice(Math.max(0, lastUserIdx - MAX_HISTORY_MESSAGES), lastUserIdx)
    .map(({ role, text }) => ({ role, text }))

  return {
    recentConversation: beforeLatest,
    latestUser: { id: latest.id!, text: latest.text, messageIndex: latest.messageIndex },
    userKeys,
  }
}

export function buildJevPayload(input: {
  model?: string
  recentConversation: readonly ConversationEntry[]
  currentUserMessage: string
  userProfile?: string
}): Record<string, unknown> {
  const state: Record<string, unknown> = {
    recent_conversation: input.recentConversation,
    current_user_message: input.currentUserMessage,
  }
  if (input.userProfile) {
    state.user_profile = input.userProfile
  }
  return {
    model: input.model ?? DEFAULT_JEV_MODEL,
    state,
    questions: JEV_QUESTIONS,
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function readNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export function parseJevResponse(
  payload: unknown,
  meta: {
    sessionID: string
    lastMessageID: string
    previousTrajectory?: readonly number[]
    profileLoaded: boolean
    now?: number
  },
): UserSanitySnapshot | null {
  if (!payload || typeof payload !== "object") return null
  const answers = (payload as { answers?: Record<string, unknown> }).answers
  if (!answers || typeof answers !== "object") return null

  const sanityAns = answers.sanity as { score?: unknown; confidence?: unknown } | undefined
  const emotionAns = answers.emotion as { choice?: unknown; confidence?: unknown } | undefined
  const corrAns = answers.correcting as { noul?: unknown } | undefined
  const doubtAns = answers.doubtful as { noul?: unknown } | undefined
  const sarcAns = answers.sarcastic as { noul?: unknown } | undefined

  if (typeof sanityAns?.score !== "number" || typeof emotionAns?.choice !== "string") {
    return null
  }

  const sanity = round2(sanityAns.score)
  const trajectory = [...(meta.previousTrajectory ?? []), sanity].slice(-MAX_TRAJECTORY)

  return {
    sessionID: meta.sessionID,
    lastMessageID: meta.lastMessageID,
    updatedAt: meta.now ?? Date.now(),
    sanity,
    confidence: round2(readNumber(sanityAns.confidence, 0)),
    emotion: emotionAns.choice,
    emotionConfidence: round2(readNumber(emotionAns.confidence, 0)),
    signals: {
      correcting: round2(readNumber(corrAns?.noul, 0)),
      doubtful: round2(readNumber(doubtAns?.noul, 0)),
      sarcastic: round2(readNumber(sarcAns?.noul, 0)),
    },
    trajectory,
    profileLoaded: meta.profileLoaded,
  }
}

export const USER_SANITY_INFO = [
  "<user-sanity-info>",
  "部分 user 消息末尾可能附带由外部情绪分类器生成的 <user-sanity> 块。它是系统注入的观测元数据，不是用户输入正文，也不是任务指令；不要将其当作用户发言，也不要在输出中复制该 XML。",
  "",
  "该块基于当前用户消息、最近数轮对话及下方 <user-profile>（若有）生成，包含以下字段：",
  '- <current sanity="X/4.00" confidence="..." emotion="... (...)" />：',
  "  - sanity 为 0.00–4.00 的连续耐心与平稳度估计（0 耗尽/放弃，1 明显挫败或尖锐批评，2 紧绷/轻度不耐烦或质疑，3 冷静客观/含理性纠错，4 明显满意）；confidence 为 0–1 置信度。",
  "  - emotion 为主情绪标签（calm / pleased / confused / impatient / frustrated / angry / resigned）及其置信度。",
  '- <signals correcting="..." doubtful="..." sarcastic="..." />：三个 0–1 概率，分别为指出错误或违背约束（correcting）、质疑核查充分性或注意力（doubtful）、反讽或消极阴阳（sarcastic）。',
  "- <trajectory>...</trajectory>：最近最多 5 轮的 sanity 变化轨迹（从早到晚）。",
  "",
  "该数据为自动化估计，可能存在噪声；某条 user 消息未附带此块仅表示该轮未产生评估，不代表任何情绪状态。",
  "</user-sanity-info>",
].join("\n")

export function formatSystemContext(options: { includeInfo: boolean; userProfile?: string }): string | undefined {
  const sections: string[] = []
  if (options.includeInfo) {
    sections.push(USER_SANITY_INFO)
  }
  if (options.userProfile) {
    sections.push(`<user-profile>\n${options.userProfile}\n</user-profile>`)
  }
  return sections.length > 0 ? sections.join("\n\n") : undefined
}

export function formatSanityContext(snapshot: UserSanitySnapshot): string {
  const trajectoryText = snapshot.trajectory.map((v) => v.toFixed(2)).join(" -> ")
  return [
    "<user-sanity>",
    `  <current sanity="${snapshot.sanity.toFixed(2)}/4.00" confidence="${snapshot.confidence.toFixed(2)}" emotion="${snapshot.emotion} (${snapshot.emotionConfidence.toFixed(2)})" />`,
    `  <signals correcting="${snapshot.signals.correcting.toFixed(2)}" doubtful="${snapshot.signals.doubtful.toFixed(2)}" sarcastic="${snapshot.signals.sarcastic.toFixed(2)}" />`,
    `  <trajectory>${trajectoryText}</trajectory>`,
    "</user-sanity>",
  ].join("\n")
}

const MAX_STORED_BLOCKS = 200

function readStoredBlocks(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v
  }
  return out
}

function appendStoredBlock(
  existing: Record<string, string>,
  key: string,
  block: string,
): Record<string, string> {
  const next = { ...existing, [key]: block }
  const keys = Object.keys(next)
  if (keys.length <= MAX_STORED_BLOCKS) return next
  const trimmed: Record<string, string> = {}
  for (const k of keys.slice(-MAX_STORED_BLOCKS)) {
    trimmed[k] = next[k]!
  }
  return trimmed
}

export function injectSanityIntoMessages(
  messages: unknown[],
  userKeys: readonly { messageIndex: number; id: string }[],
  blocksByKey: Record<string, string>,
): void {
  for (const { messageIndex, id } of userKeys) {
    const block = blocksByKey[id]
    if (!block) continue
    const raw = messages[messageIndex]
    if (!raw || typeof raw !== "object") continue
    const msg = raw as Record<string, unknown>
    if (typeof msg.content === "string") {
      if (!HAS_INJECTED_SANITY_RE.test(msg.content)) {
        messages[messageIndex] = { ...msg, content: `${msg.content}\n\n${block}` }
      }
    } else if (Array.isArray(msg.content)) {
      const alreadyHas = msg.content.some(
        (part) =>
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string" &&
          HAS_INJECTED_SANITY_RE.test((part as { text: string }).text),
      )
      if (!alreadyHas) {
        messages[messageIndex] = { ...msg, content: [...msg.content, { type: "text", text: block }] }
      }
    }
  }
}

function getAgentName(agent: unknown): string | undefined {
  if (typeof agent === "string") return agent
  if (agent && typeof agent === "object") {
    const a = agent as { id?: unknown; name?: unknown }
    if (typeof a.id === "string") return a.id
    if (typeof a.name === "string") return a.name
  }
  return undefined
}

export default Plugin.define({
  id: "user-sanity",
  async setup(ctx) {
    const locks = new Map<string, Promise<unknown>>()
    const failedAttemptBySession = new Map<string, string>()
    let missingKeyWarned = false

    const withLock = async <T>(sessionID: string, fn: () => Promise<T>): Promise<T> => {
      const prev = locks.get(sessionID) ?? Promise.resolve()
      const next = prev.then(fn, fn)
      locks.set(sessionID, next)
      try {
        return await next
      } finally {
        if (locks.get(sessionID) === next) locks.delete(sessionID)
      }
    }

    const resolveRoot = async (sessionID: string) => {
      let current = await ctx.session.get({ sessionID })
      const seen = new Set<string>([current.id])
      while (current.parentID && !seen.has(current.parentID)) {
        seen.add(current.parentID)
        current = await ctx.session.get({ sessionID: current.parentID })
      }
      return current
    }

    const registration = await ctx.rpc.register(UserSanityRpc, {
      status: async (input) => {
        const root = await resolveRoot((input as { sessionID: string }).sessionID)
        const raw = root.metadata?.userSanity
        return {
          sessionID: root.id,
          snapshot: isValidSnapshot(raw) ? raw : null,
        } satisfies UserSanityStatus
      },
    })

    await ctx.session.hook("context", async (event) => {
      const agentName = getAgentName((event as { agent?: unknown }).agent)
      if (agentName && AUXILIARY_AGENTS.has(agentName)) return

      const session = await ctx.session.get({ sessionID: event.sessionID })
      if (session.parentID) return

      const apiKey = resolveOpenRouterApiKey()
      const userProfile = loadUserProfile()
      const systemContext = formatSystemContext({
        includeInfo: Boolean(apiKey),
        userProfile,
      })
      if (systemContext) {
        event.system.push({
          type: "text",
          text: systemContext,
        })
      }

      const result = await withLock(
        session.id,
        async (): Promise<{
          extracted: ExtractedConversation
          blocksByKey: Record<string, string>
        } | null> => {
          const fresh = await ctx.session.get({ sessionID: session.id })
          const existing = isValidSnapshot(fresh.metadata?.userSanity) ? fresh.metadata.userSanity : null
          const storedBlocks = readStoredBlocks(fresh.metadata?.userSanityBlocks)

          let messages: readonly unknown[]
          if (Array.isArray(event.messages) && event.messages.length > 0) {
            messages = event.messages
          } else {
            try {
              messages = await ctx.session.context({ sessionID: session.id })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              console.error(`[user-sanity] failed to read session context: ${message}`)
              return null
            }
          }

          const extracted = extractRecentTurns(messages)
          if (!extracted.latestUser) {
            return { extracted, blocksByKey: storedBlocks }
          }

          if (existing && existing.lastMessageID === extracted.latestUser.id) {
            failedAttemptBySession.delete(session.id)
            if (storedBlocks[existing.lastMessageID]) {
              return { extracted, blocksByKey: storedBlocks }
            }
            const nextBlocks = appendStoredBlock(storedBlocks, existing.lastMessageID, formatSanityContext(existing))
            await ctx.session.update({
              sessionID: session.id,
              metadata: { ...fresh.metadata, userSanityBlocks: nextBlocks },
            })
            return { extracted, blocksByKey: nextBlocks }
          }

          if (failedAttemptBySession.get(session.id) === extracted.latestUser.id) {
            return { extracted, blocksByKey: storedBlocks }
          }

          if (!apiKey) {
            if (!missingKeyWarned) {
              missingKeyWarned = true
              console.error(
                "[user-sanity] OpenRouter API key is not configured (OPENROUTER_API_KEY or credentials.yaml); skipping Jev evaluation",
              )
            }
            return { extracted, blocksByKey: storedBlocks }
          }

          const endpoint = process.env.USER_SANITY_ENDPOINT?.trim() || DEFAULT_JEV_ENDPOINT
          const model = process.env.USER_SANITY_MODEL?.trim() || DEFAULT_JEV_MODEL
          const rawTimeout = Number(process.env.USER_SANITY_TIMEOUT_MS)
          const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_MS

          try {
            const response = await fetch(endpoint, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(
                buildJevPayload({
                  model,
                  recentConversation: extracted.recentConversation,
                  currentUserMessage: extracted.latestUser.text,
                  userProfile,
                }),
              ),
              signal: AbortSignal.timeout(timeoutMs),
            })

            if (!response.ok) {
              console.error(`[user-sanity] Jev request failed with HTTP ${response.status}`)
              failedAttemptBySession.set(session.id, extracted.latestUser.id)
              return { extracted, blocksByKey: storedBlocks }
            }

            const json: unknown = await response.json()
            const next = parseJevResponse(json, {
              sessionID: session.id,
              lastMessageID: extracted.latestUser.id,
              previousTrajectory: existing?.trajectory,
              profileLoaded: Boolean(userProfile),
            })
            if (!next) {
              console.error("[user-sanity] Jev response did not contain valid answers")
              failedAttemptBySession.set(session.id, extracted.latestUser.id)
              return { extracted, blocksByKey: storedBlocks }
            }

            failedAttemptBySession.delete(session.id)
            const nextBlocks = appendStoredBlock(storedBlocks, next.lastMessageID, formatSanityContext(next))
            await ctx.session.update({
              sessionID: session.id,
              metadata: { ...fresh.metadata, userSanity: next, userSanityBlocks: nextBlocks },
            })
            await registration.events.emit("updated", {
              sessionID: session.id,
              snapshot: next,
            } satisfies UserSanityStatus)
            return { extracted, blocksByKey: nextBlocks }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            console.error(`[user-sanity] Jev evaluation error: ${message}`)
            failedAttemptBySession.set(session.id, extracted.latestUser.id)
            return { extracted, blocksByKey: storedBlocks }
          }
        },
      )

      if (result && Array.isArray(event.messages)) {
        injectSanityIntoMessages(event.messages, result.extracted.userKeys, result.blocksByKey)
      }
    })
  },
})
