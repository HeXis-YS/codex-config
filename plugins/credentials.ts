import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"

export interface CredentialEntry {
  name: string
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
  if (!isPlainObject(parsed)) {
    throw new Error("credentials.yaml must contain a mapping of credential names to { value, placeholder }")
  }

  const entries: CredentialEntry[] = []
  for (const [name, raw] of Object.entries(parsed)) {
    if (!isPlainObject(raw)) {
      throw new Error(`credentials.yaml[${name}] must be an object with value and placeholder`)
    }
    const { value, placeholder } = raw
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`credentials.yaml[${name}].value must be a non-empty string`)
    }
    if (typeof placeholder !== "string" || placeholder.length === 0) {
      throw new Error(`credentials.yaml[${name}].placeholder must be a non-empty string`)
    }
    if (value === placeholder) continue
    entries.push({ name, value, placeholder })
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

export function replaceAllStrings(
  target: unknown,
  replacements: readonly { from: string; to: string }[],
): unknown {
  if (replacements.length === 0) return target
  if (typeof target === "string") {
    let result = target
    for (const { from, to } of replacements) {
      if (result.includes(from)) {
        result = result.replaceAll(from, to)
      }
    }
    return result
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

export default Plugin.define({
  id: "credentials",
  async setup(ctx) {
    ctx.tool.hook("execute.before", (event) => {
      const entries = loadCredentials()
      if (entries.length === 0) return
      // Replace longer placeholders first to avoid partial prefix collisions.
      const replacements = [...entries]
        .sort((a, b) => b.placeholder.length - a.placeholder.length)
        .map((entry) => ({ from: entry.placeholder, to: entry.value }))
      event.input = replaceAllStrings(event.input, replacements)
    })

    ctx.tool.hook("execute.after", (event) => {
      const entries = loadCredentials()
      if (entries.length === 0) return
      // Redact longer secrets first to avoid partial substring leakage.
      const replacements = [...entries]
        .sort((a, b) => b.value.length - a.value.length)
        .map((entry) => ({ from: entry.value, to: entry.placeholder }))

      if (event.status === "completed") {
        event.result = replaceAllStrings(event.result, replacements) as typeof event.result
      } else if (event.status === "error") {
        event.error = replaceAllStrings(event.error, replacements) as typeof event.error
      }
    })
  },
})
