import { readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, normalize, relative, sep, win32 } from "node:path"
import { Plugin } from "@opencode/plugin"

export interface ModelsMdRule {
  models: string[]
  prompts: string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) throw new Error(`${label} contains unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`)
}

function stringList(value: unknown, label: string): string[] {
  const values = typeof value === "string" ? [value] : value
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`${label} must be a non-empty string or non-empty string array`)
  }

  return values.map((item, index) => {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error(`${label}[${index}] must be a non-empty string`)
    }
    return item.trim()
  })
}

function normalizePromptPath(value: string): string {
  if (value.includes("\0")) throw new Error("prompt paths must not contain NUL characters")
  if (isAbsolute(value) || win32.isAbsolute(value)) {
    throw new Error(`prompt path must be relative: ${value}`)
  }

  const normalized = normalize(value)
  const windowsNormalized = win32.normalize(value)
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith(`..${sep}`) ||
    windowsNormalized === ".." ||
    windowsNormalized.startsWith("..\\") ||
    windowsNormalized.startsWith("../")
  ) {
    throw new Error(`prompt path escapes models-md root: ${value}`)
  }
  return normalized
}

export function modelsMdRoot(): string {
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode", "models-md")
}

export function compileWildcard(pattern: string): RegExp {
  // Only `*` is syntax; [\s\S]* keeps it matching newlines as well as other characters.
  const literalParts = pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  return new RegExp(`^(?:${literalParts.join("[\\s\\S]*")})$(?![\\s\\S])`)
}

export function modelTargets(providerID: string, modelID: string): string[] {
  // Preserve provider routing, full vendor/model IDs, and cross-provider leaf matches.
  return [...new Set([`${providerID}/${modelID}`, modelID, modelID.split("/").at(-1) ?? ""])]
}

export function parseModelsMdConfig(yaml: string): ModelsMdRule[] {
  const parsed: unknown = Bun.YAML.parse(yaml)
  if (!isPlainObject(parsed)) throw new Error("config.yaml must contain a plain object")

  assertOnlyKeys(parsed, ["rules"], "config.yaml")
  if (!Array.isArray(parsed.rules)) throw new Error("config.yaml rules must be an array")

  return parsed.rules.map((entry, index) => {
    const label = `rules[${index}]`
    if (!isPlainObject(entry)) throw new Error(`${label} must be a plain object`)
    assertOnlyKeys(entry, ["models", "prompts"], label)
    if (!("models" in entry) || !("prompts" in entry)) {
      throw new Error(`${label} must contain both models and prompts`)
    }

    const models = stringList(entry.models, `${label}.models`)
    const prompts = stringList(entry.prompts, `${label}.prompts`).map(normalizePromptPath)
    return { models, prompts }
  })
}

export function selectPrompts(rules: readonly ModelsMdRule[], providerID: string, modelID: string): string[] {
  const targets = modelTargets(providerID, modelID)
  const selected: string[] = []
  const seen = new Set<string>()

  for (const rule of rules) {
    const matched = rule.models.some((pattern) => {
      const wildcard = compileWildcard(pattern)
      return targets.some((target) => wildcard.test(target))
    })
    if (!matched) continue

    for (const prompt of rule.prompts) {
      const normalized = normalizePromptPath(prompt)
      if (seen.has(normalized)) continue
      seen.add(normalized)
      selected.push(normalized)
    }
  }

  return selected
}

function isStrictlyWithin(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate)
  return pathFromRoot !== "" && pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot)
}

export function loadMatchedPrompts(root: string, promptPaths: readonly string[]): string[] {
  if (promptPaths.length === 0) return []

  const realRoot = realpathSync(root)
  return promptPaths.map((promptPath) => {
    const normalized = normalizePromptPath(promptPath)
    const filePath = join(root, normalized)
    const realFilePath = realpathSync(filePath)
    if (!isStrictlyWithin(realRoot, realFilePath)) {
      throw new Error(`prompt path resolves outside models-md root: ${promptPath}`)
    }

    const text = readFileSync(realFilePath, "utf8")
    if (text.trim().length === 0) throw new Error(`prompt file is empty: ${promptPath}`)
    return text
  })
}

export function injectModelsMd(
  event: {
    model: { providerID: string; id: string }
    system: Array<{ type: "text"; text: string }>
  },
  root = modelsMdRoot(),
): void {
  try {
    const yaml = readFileSync(join(root, "config.yaml"), "utf8")
    const rules = parseModelsMdConfig(yaml)
    const promptPaths = selectPrompts(rules, event.model.providerID, event.model.id)
    // Load and validate every match before mutating the event, so failures cannot inject a partial set.
    const prompts = loadMatchedPrompts(root, promptPaths)

    for (const text of prompts) event.system.push({ type: "text", text })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[models-md] failed to load model instructions: ${message}`)
  }
}

export default Plugin.define({
  id: "models-md",
  async setup(ctx) {
    await ctx.session.hook("context", async (event) => injectModelsMd(event))
  },
})
