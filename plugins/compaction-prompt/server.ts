import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin"

export type CompactionMode = "first" | "update"

// 与 OpenCode v2 packages/core/src/session/compaction.ts 中 buildPrompt() / NUDGE 对齐。
const FIRST_PREFIX = "You MUST summarize the conversation above into a structured summary"
const UPDATE_PREFIX = "Update the existing checkpoint in the conversation above into one consolidated summary."
const NUDGE_PREFIX = "The previous response did not fill in the required summary template."
const TEMPLATE_MARKER = "<template>"

// OpenCode compaction.ts 用 filled() 要求摘要回复至少命中一个内置 ## 标题，否则会触发 NUDGE 重试或失败。
const REQUIRED_HEADINGS = new Set([
  "## Objective",
  "## Requirements",
  "## Decisions",
  "## Work State",
  "## Next Move",
  "## Relevant Files",
  "## Important Context",
])

const PROMPT_FILES = {
  first: fileURLToPath(new URL("./first.md", import.meta.url)),
  update: fileURLToPath(new URL("./update.md", import.meta.url)),
  shared: fileURLToPath(new URL("./shared.md", import.meta.url)),
} as const

type TextSlot = {
  read: () => string
  write: (next: string) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function detectBuiltInPrompt(text: string): CompactionMode | undefined {
  const trimmed = text.trimStart()
  if (!trimmed.includes(TEMPLATE_MARKER)) return undefined
  if (trimmed.startsWith(FIRST_PREFIX)) return "first"
  if (trimmed.startsWith(UPDATE_PREFIX)) return "update"
  return undefined
}

export function isNudgePrompt(text: string): boolean {
  return text.trimStart().startsWith(NUDGE_PREFIX)
}

export function hasCompatibleHeading(text: string): boolean {
  return text.split("\n").some((line) => REQUIRED_HEADINGS.has(line.trim()))
}

export function loadCompactionPrompt(
  mode: CompactionMode,
  files: { first: string; update: string; shared: string } = PROMPT_FILES,
): string | undefined {
  try {
    const head = readFileSync(files[mode], "utf8").trim()
    const shared = readFileSync(files.shared, "utf8").trim()
    if (!head || !shared) {
      console.error(`[compaction-prompt] empty prompt file for mode=${mode}; keeping built-in prompt`)
      return undefined
    }
    const combined = `${head}\n\n${shared}`
    if (!hasCompatibleHeading(combined)) {
      console.error(
        `[compaction-prompt] prompt for mode=${mode} contains no OpenCode-compatible ## heading; keeping built-in prompt`,
      )
      return undefined
    }
    return combined
  } catch (error) {
    console.error(`[compaction-prompt] failed to load prompt for mode=${mode}:`, error)
    return undefined
  }
}

function collectUserTextSlots(item: unknown, style: "messages" | "input" | "contents"): TextSlot[] {
  if (!isRecord(item) || item.role !== "user") return []

  if (style === "contents") {
    if (!Array.isArray(item.parts)) return []
    const slots: TextSlot[] = []
    for (const part of item.parts) {
      if (isRecord(part) && typeof part.text === "string") {
        slots.push({
          read: () => part.text as string,
          write: (next) => {
            part.text = next
          },
        })
      }
    }
    return slots
  }

  if (typeof item.content === "string") {
    return [
      {
        read: () => item.content as string,
        write: (next) => {
          item.content = next
        },
      },
    ]
  }
  if (!Array.isArray(item.content)) return []

  const slots: TextSlot[] = []
  for (const part of item.content) {
    if (isRecord(part) && (part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
      slots.push({
        read: () => part.text as string,
        write: (next) => {
          part.text = next
        },
      })
    }
  }
  return slots
}

export function replaceCompactionPayload(
  payload: unknown,
  resolvePrompt: (mode: CompactionMode) => string | undefined = (mode) => loadCompactionPrompt(mode),
): CompactionMode | undefined {
  if (!isRecord(payload)) return undefined

  let items: unknown[] | undefined
  let style: "messages" | "input" | "contents" | undefined
  if (Array.isArray(payload.messages)) {
    items = payload.messages
    style = "messages"
  } else if (Array.isArray(payload.input)) {
    items = payload.input
    style = "input"
  } else if (Array.isArray(payload.contents)) {
    items = payload.contents
    style = "contents"
  }
  if (!items || !style || items.length === 0) return undefined

  // 只检查末尾最多两条消息：常规压缩的内置提示词在末条 user；若触发 NUDGE 重试，它位于 NUDGE 前一位
  // （在 Anthropic/Gemini 合并相邻 user 消息的场景下位于同一条 user 的倒数第二个 text 块）。
  const start = Math.max(0, items.length - 2)
  const trailingSlots: TextSlot[] = []
  for (let i = start; i < items.length; i++) {
    trailingSlots.push(...collectUserTextSlots(items[i], style))
  }
  if (trailingSlots.length === 0) return undefined

  const last = trailingSlots[trailingSlots.length - 1]!
  const target = isNudgePrompt(last.read()) ? trailingSlots[trailingSlots.length - 2] : last
  if (!target) return undefined

  const mode = detectBuiltInPrompt(target.read())
  if (!mode) return undefined

  const replacement = resolvePrompt(mode)
  if (!replacement) return undefined

  target.write(replacement)
  return mode
}

export default Plugin.define({
  id: "compaction-prompt",
  async setup(ctx) {
    await ctx.session.hook("http.request", async (event) => {
      // 非 compaction 请求保持 event.request 引用不变，沿用 OpenCode 的零拷贝直通路径。
      if (event.kind !== "compaction") return

      const contentType = event.request.headers.get("content-type") ?? ""
      if (contentType && !contentType.toLowerCase().includes("json")) return

      let payload: unknown
      try {
        const raw = await event.request.clone().text()
        if (!raw) return
        payload = JSON.parse(raw)
      } catch {
        return
      }

      if (!replaceCompactionPayload(payload)) return

      const headers = new Headers(event.request.headers)
      headers.delete("content-length")
      event.request = new Request(event.request.url, {
        method: event.request.method,
        headers,
        body: JSON.stringify(payload),
      })
    })
  },
})
