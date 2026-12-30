import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"

export interface CredentialEntry {
  value: string
  placeholder: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function credentialsPath(): string {
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "credentials.yaml")
}

export function parseCredentialsConfig(yaml: string): CredentialEntry[] {
  const parsed: unknown = Bun.YAML.parse(yaml)
  if (parsed === null || parsed === undefined) return []
  if (!Array.isArray(parsed)) {
    throw new Error("credentials.yaml must contain a YAML list of { value, placeholder } entries")
  }

  const entries: CredentialEntry[] = []
  for (let index = 0; index < parsed.length; index += 1) {
    const raw = parsed[index]
    if (!isPlainObject(raw)) {
      throw new Error(`credentials.yaml[${index}] must be an object with value and placeholder`)
    }
    const { value, placeholder } = raw
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`credentials.yaml[${index}].value must be a non-empty string`)
    }
    if (typeof placeholder !== "string" || placeholder.length === 0) {
      throw new Error(`credentials.yaml[${index}].placeholder must be a non-empty string`)
    }
    if (value === placeholder) continue
    entries.push({ value, placeholder })
  }
  return entries
}

export function loadCredentials(path = credentialsPath()): CredentialEntry[] {
  if (!existsSync(path)) return []
  try {
    const yaml = readFileSync(path, "utf8")
    return parseCredentialsConfig(yaml)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[credentials] failed to load ${path}: ${message}`)
    return []
  }
}

export function replaceText(
  text: string,
  replacements: readonly { from: string; to: string }[],
): string {
  let result = text
  for (const { from, to } of replacements) {
    if (result.includes(from)) {
      result = result.replaceAll(from, to)
    }
  }
  return result
}

export function replaceAllStrings(
  target: unknown,
  replacements: readonly { from: string; to: string }[],
): unknown {
  if (replacements.length === 0) return target
  if (typeof target === "string") {
    return replaceText(target, replacements)
  }
  if (Array.isArray(target)) {
    return target.map((item) => replaceAllStrings(item, replacements))
  }
  if (isPlainObject(target)) {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(target)) {
      out[key] = replaceAllStrings(val, replacements)
    }
    return out
  }
  return target
}

function placeholderToValueReplacements(entries: readonly CredentialEntry[]): Array<{ from: string; to: string }> {
  // Replace longer placeholders first to avoid partial prefix collisions.
  return [...entries]
    .sort((a, b) => b.placeholder.length - a.placeholder.length)
    .map((entry) => ({ from: entry.placeholder, to: entry.value }))
}

function valueToPlaceholderReplacements(entries: readonly CredentialEntry[]): Array<{ from: string; to: string }> {
  // Redact longer secrets first to avoid partial substring leakage.
  return [...entries]
    .sort((a, b) => b.value.length - a.value.length)
    .map((entry) => ({ from: entry.value, to: entry.placeholder }))
}

function replaceUrlQueryParams(
  rawUrl: string,
  replacements: readonly { from: string; to: string }[],
): { url: string; changed: boolean } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { url: rawUrl, changed: false }
  }
  if (!parsed.search) return { url: rawUrl, changed: false }

  const nextParams = new URLSearchParams()
  let changed = false
  for (const [key, value] of parsed.searchParams.entries()) {
    const nextValue = replaceText(value, replacements)
    if (nextValue !== value) changed = true
    nextParams.append(key, nextValue)
  }
  if (!changed) return { url: rawUrl, changed: false }
  parsed.search = nextParams.toString()
  return { url: parsed.toString(), changed: true }
}

// Only rewrite transport auth carriers (headers and URL query params), never the
// request body, so redacted placeholders in conversation history cannot leak back out.
export function applyCredentialsToHttpRequest(
  request: Request,
  entries: readonly CredentialEntry[],
): Request {
  if (entries.length === 0) return request
  const replacements = placeholderToValueReplacements(entries)

  const headerUpdates: Array<[string, string]> = []
  for (const [name, value] of request.headers.entries()) {
    const nextValue = replaceText(value, replacements)
    if (nextValue !== value) headerUpdates.push([name, nextValue])
  }
  const urlResult = replaceUrlQueryParams(request.url, replacements)

  if (!urlResult.changed && headerUpdates.length === 0) return request

  const nextRequest = urlResult.changed ? new Request(urlResult.url, request) : request
  for (const [name, value] of headerUpdates) {
    nextRequest.headers.set(name, value)
  }
  return nextRequest
}

export function applyCredentialsToWsHandshake(
  event: { url: string; headers: Record<string, string | undefined> },
  entries: readonly CredentialEntry[],
): void {
  if (entries.length === 0) return
  const replacements = placeholderToValueReplacements(entries)

  const urlResult = replaceUrlQueryParams(event.url, replacements)
  if (urlResult.changed) event.url = urlResult.url

  for (const [name, value] of Object.entries(event.headers)) {
    if (typeof value !== "string") continue
    const nextValue = replaceText(value, replacements)
    if (nextValue !== value) event.headers[name] = nextValue
  }
}

type TextEdit = {
  start: number
  end: number
  delta: number
}

function shiftPromptMentions(items: unknown, edits: readonly TextEdit[]): void {
  if (!Array.isArray(items) || edits.length === 0) return
  for (const item of items) {
    if (!item || typeof item !== "object") continue
    const record = item as { mention?: unknown }
    if (!record.mention || typeof record.mention !== "object") continue
    const mention = record.mention as { start?: unknown; end?: unknown }
    if (typeof mention.start !== "number" || typeof mention.end !== "number") continue

    const origStart = mention.start
    const origEnd = mention.end
    let overlapped = false
    let shiftStart = 0
    let shiftEnd = 0
    for (const edit of edits) {
      if (edit.end <= origStart) {
        shiftStart += edit.delta
        shiftEnd += edit.delta
      } else if (edit.start >= origEnd) {
        continue
      } else {
        overlapped = true
        break
      }
    }
    if (overlapped) {
      delete record.mention
    } else {
      mention.start = origStart + shiftStart
      mention.end = origEnd + shiftEnd
    }
  }
}

export function redactPromptText(
  prompt: { text?: unknown; files?: unknown; agents?: unknown },
  entries: readonly CredentialEntry[],
): boolean {
  if (entries.length === 0 || typeof prompt.text !== "string" || prompt.text.length === 0) return false
  const replacements = valueToPlaceholderReplacements(entries)

  let text = prompt.text
  let anyChanged = false
  for (const { from, to } of replacements) {
    if (!text.includes(from)) continue
    const edits: TextEdit[] = []
    const delta = to.length - from.length
    let out = ""
    let cursor = 0
    while (true) {
      const idx = text.indexOf(from, cursor)
      if (idx === -1) break
      out += text.slice(cursor, idx) + to
      edits.push({ start: idx, end: idx + from.length, delta })
      cursor = idx + from.length
    }
    out += text.slice(cursor)
    text = out
    anyChanged = true
    shiftPromptMentions(prompt.files, edits)
    shiftPromptMentions(prompt.agents, edits)
  }

  if (!anyChanged) return false
  prompt.text = text
  return true
}

export default Plugin.define({
  id: "credentials",
  async setup(ctx) {
    await ctx.session.hook("prompt", (event) => {
      const entries = loadCredentials()
      if (entries.length === 0) return
      redactPromptText(event.prompt, entries)
    })

    ctx.tool.hook("execute.before", (event) => {
      const entries = loadCredentials()
      if (entries.length === 0) return
      event.input = replaceAllStrings(event.input, placeholderToValueReplacements(entries))
    })

    ctx.tool.hook("execute.after", (event) => {
      const entries = loadCredentials()
      if (entries.length === 0) return
      const replacements = valueToPlaceholderReplacements(entries)

      if (event.status === "completed") {
        event.result = replaceAllStrings(event.result, replacements) as typeof event.result
      } else if (event.status === "error") {
        event.error = replaceAllStrings(event.error, replacements) as typeof event.error
      }
    })

    await ctx.session.hook("http.request", (event) => {
      const entries = loadCredentials()
      if (entries.length === 0) return
      event.request = applyCredentialsToHttpRequest(event.request, entries)
    })

    await ctx.session.hook("experimental.ws.handshake", (event) => {
      const entries = loadCredentials()
      if (entries.length === 0) return
      applyCredentialsToWsHandshake(event, entries)
    })
  },
})
