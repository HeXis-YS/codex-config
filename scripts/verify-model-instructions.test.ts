// Run: bun test scripts/verify-model-instructions.test.ts
// Uses isolated HOME/XDG directories and local provider stubs only; never calls
// a real model, package registry, or live configuration.
import { afterAll, expect, mock, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

mock.module("@opencode/plugin", () => ({
  Plugin: { define: <T>(definition: T) => definition },
}))

const {
  compileWildcard,
  injectModelsMd,
  loadMatchedPrompts,
  modelTargets,
  modelsMdRoot,
  parseModelsMdConfig,
  selectPrompts,
} = await import("../plugins/models-md")

const root = resolve(import.meta.dir, "..")
mkdirSync(join(root, ".opencode", "runs"), { recursive: true })
const run = process.env.OPENCODE_RUN_DIR ?? mkdtempSync(join(root, ".opencode", "runs", "models-md."))
mkdirSync(run, { recursive: true })
const runStart = new Date().toISOString()
const binary = Bun.which("opencode")
if (!binary) throw new Error("opencode is required")
console.info(`Records: ${run}`)

const env = {
  PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  HOME: join(run, "home"),
  XDG_CONFIG_HOME: join(run, "config"),
  XDG_CACHE_HOME: join(run, "cache"),
  XDG_DATA_HOME: join(run, "data"),
  XDG_STATE_HOME: join(run, "state"),
  SANDBOX_ID: "models-md-verify",
  TERM: "xterm",
  OPENCODE_LOG_LEVEL: "DEBUG",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_FREE_MODELS: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
}

const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root }).stdout.toString()
writeFileSync(join(run, "workspace.patch"), git("diff"))
writeFileSync(join(run, "workspace.status"), git("status", "--short"))
writeFileSync(join(run, "workspace.cached.patch"), git("diff", "--cached"))
for (const source of [
  "plugins/models-md.ts",
  "models-md/config.yaml",
  "scripts/verify-model-instructions.test.ts",
  "install.sh",
  "templates/opencode.json",
]) {
  writeFileSync(join(run, source.replaceAll("/", "__")), readFileSync(join(root, source)))
}
writeFileSync(
  join(run, "conditions.json"),
  JSON.stringify(
    {
      entry: "bun test scripts/verify-model-instructions.test.ts",
      time: runStart,
      head: git("rev-parse", "HEAD").trim(),
      bun: Bun.version,
      opencode: Bun.spawnSync([binary, "--version"]).stdout.toString().trim(),
      env,
      network: "local mock provider only; no registry or real model requests",
    },
    null,
    2,
  ),
)

const results: Array<{ name: string; status: "PASS" | "FAIL"; error?: string }> = []
function recordedTest(name: string, runTest: () => void | Promise<void>, timeout?: number): void {
  test(
    name,
    async () => {
      try {
        await runTest()
        results.push({ name, status: "PASS" })
      } catch (error) {
        results.push({ name, status: "FAIL", error: error instanceof Error ? error.stack ?? error.message : String(error) })
        throw error
      }
    },
    timeout,
  )
}

afterAll(() => {
  writeFileSync(join(run, "test-results.json"), JSON.stringify(results, null, 2))
})

recordedTest("models-md pure functions validate config, wildcard matching, candidates, order, and paths", () => {
  const wildcardConfig = parseModelsMdConfig(`
rules:
  - models: [gpt-6, gpt-6-*]
    prompts: gpt.md
  - models: [deepseek-v4.1-flash*, 'deepseek/deepseek-v4.1-flash*']
    prompts: [deepseek.md]
  - models: '*-mini'
    prompts: mini.md
`)

  expect(compileWildcard("gpt-6").test("gpt-6")).toBe(true)
  expect(compileWildcard("gpt-6").test("gpt-6-luna")).toBe(false)
  expect(compileWildcard("gpt-6").test("gpt-6\n")).toBe(false)
  expect(compileWildcard("line*end").test("line\nbreak end")).toBe(true)
  expect(compileWildcard("gpt-6-*").test("gpt-6")).toBe(false)
  expect(compileWildcard("gpt-6-*").test("gpt-6-luna")).toBe(true)
  expect(compileWildcard("gpt-6-*").test("gpt-6.1-sol")).toBe(false)
  expect(compileWildcard("deepseek/deepseek-v4.1-flash*").test("deepseek/deepseek-v4.1-flash-1017")).toBe(true)
  expect(compileWildcard("*-mini").test("inkling-2-mini")).toBe(true)

  const special = "provider.model+v1/(x)[y]{z}?^$|\\"
  expect(compileWildcard(special).test(special)).toBe(true)
  expect(compileWildcard(special).test("providerXmodel+v1/(x)[y]{z}?^$|\\")).toBe(false)
  expect(compileWildcard("provider/*").test("provider/a/b.model+v1/(x)")).toBe(true)

  expect(modelTargets("openrouter", "deepseek/deepseek-v4.1-flash-1017")).toEqual([
    "openrouter/deepseek/deepseek-v4.1-flash-1017",
    "deepseek/deepseek-v4.1-flash-1017",
    "deepseek-v4.1-flash-1017",
  ])
  expect(modelTargets("vti", "gpt-6-luna")).toEqual(["vti/gpt-6-luna", "gpt-6-luna"])
  expect(selectPrompts(wildcardConfig, "vti", "gpt-6-luna")).toEqual(["gpt.md"])
  expect(selectPrompts(wildcardConfig, "vti", "gpt-6")).toEqual(["gpt.md"])
  expect(selectPrompts(wildcardConfig, "mock", "gpt-6")).toEqual(["gpt.md"])
  expect(selectPrompts(wildcardConfig, "vti", "gpt-6.1-sol")).toEqual([])
  expect(selectPrompts(wildcardConfig, "openrouter", "deepseek/deepseek-v4.1-flash-1017")).toEqual([
    "deepseek.md",
  ])
  expect(selectPrompts(wildcardConfig, "opencode", "deepseek-v4.1-flash-free")).toEqual(["deepseek.md"])
  expect(selectPrompts(wildcardConfig, "vti-chat", "gpt-6-luna")).toEqual(["gpt.md"])
  const channelConfig = parseModelsMdConfig("rules:\n  - models: vti/*\n    prompts: vti.md\n")
  expect(selectPrompts(channelConfig, "vti", "gpt-6-luna")).toEqual(["vti.md"])
  expect(selectPrompts(channelConfig, "vti-chat", "gpt-6-luna")).toEqual([])
  expect(selectPrompts(wildcardConfig, "inkling", "inkling-2-mini")).toEqual(["mini.md"])

  const routerSpecific = parseModelsMdConfig(`
rules:
  - models: openrouter/deepseek/*
    prompts: router-only.md
  - models: deepseek/deepseek-v4.1-flash*
    prompts: model-prefix.md
`)
  expect(selectPrompts(routerSpecific, "openrouter", "deepseek/deepseek-v4.1-flash-1017")).toEqual([
    "router-only.md",
    "model-prefix.md",
  ])
  expect(selectPrompts(routerSpecific, "deepseek", "deepseek-v4.1-flash-1017")).toEqual(["model-prefix.md"])
  expect(selectPrompts(routerSpecific, "opencode", "deepseek-v4.1-flash-free")).toEqual([])

  const ordered = parseModelsMdConfig(`
rules:
  - models: [gpt-6-luna, inkling-2-mini, deepseek-v4.1-flash*]
    prompts: shared.md
  - models: gpt-6-*
    prompts: [first.md, shared.md]
  - models: gpt-6-luna
    prompts: [second.md, ./shared.md]
`)
  expect(selectPrompts(ordered, "vti", "gpt-6-luna")).toEqual(["shared.md", "first.md", "second.md"])
  expect(selectPrompts(ordered, "vti", "inkling-2-mini")).toEqual(["shared.md"])
  expect(selectPrompts(ordered, "openrouter", "deepseek/deepseek-v4.1-flash-1017")).toEqual(["shared.md"])

  expect(parseModelsMdConfig("rules: []")).toEqual([])
  for (const invalid of ["[]", "null", "rules: null", "rules: {}", "rules:\n  - []"]) {
    expect(() => parseModelsMdConfig(invalid)).toThrow()
  }
  const oldXdg = process.env.XDG_CONFIG_HOME
  try {
    const xdgRoot = join(run, "xdg-config")
    process.env.XDG_CONFIG_HOME = xdgRoot
    expect(modelsMdRoot()).toBe(join(xdgRoot, "opencode", "models-md"))
    delete process.env.XDG_CONFIG_HOME
    expect(modelsMdRoot()).toBe(join(homedir(), ".config", "opencode", "models-md"))
  } finally {
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = oldXdg
  }

  const pluginSource = readFileSync(join(root, "plugins", "models-md.ts"), "utf8")
  const imports = new Bun.Transpiler({ loader: "ts", target: "bun" }).scan(pluginSource).imports.map((item) => item.path)
  expect(imports).toEqual(["node:fs", "node:os", "node:path", "@opencode/plugin"])
})

recordedTest("models-md rejects malformed, unknown, empty, and escaping configuration and prompt files", () => {
  for (const invalid of [
    "rules: [",
    "unknown: true\nrules: []",
    "rules:\n  - models: gpt-6\n    prompts: x.md\n    exclude: [gpt-6-test]",
    "rules:\n  - models: []\n    prompts: x.md",
    "rules:\n  - models: gpt-6\n    prompts: []",
    "rules:\n  - models: '   '\n    prompts: x.md",
    "rules:\n  - models: gpt-6\n    prompts: '   '",
    "rules:\n  - models: gpt-6",
    "rules:\n  - models: gpt-6\n    prompts: ../outside.md",
    "rules:\n  - models: gpt-6\n    prompts: ..\\outside.md",
    "rules:\n  - models: gpt-6\n    prompts: ../../outside.md",
    "rules:\n  - models: gpt-6\n    prompts: /tmp/outside.md",
  ]) {
    expect(() => parseModelsMdConfig(invalid)).toThrow()
  }

  const promptRoot = join(run, "path-check")
  mkdirSync(promptRoot, { recursive: true })
  writeFileSync(join(promptRoot, "valid.md"), "Valid prompt\n")
  expect(loadMatchedPrompts(promptRoot, ["valid.md"])).toEqual(["Valid prompt\n"])
  expect(() => loadMatchedPrompts(promptRoot, ["valid.md", "missing.md"])).toThrow()
  writeFileSync(join(promptRoot, "empty.md"), " \n\t")
  expect(() => loadMatchedPrompts(promptRoot, ["empty.md"])).toThrow(/empty/)

  const outside = join(run, "outside.md")
  writeFileSync(outside, "outside prompt\n")
  symlinkSync(outside, join(promptRoot, "linked.md"))
  expect(() => loadMatchedPrompts(promptRoot, ["linked.md"])).toThrow(/outside/)

  const configPath = join(promptRoot, "config.yaml")
  const system = [{ type: "text", text: "existing system prompt" }]
  const errors: string[] = []
  const originalError = console.error
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "))
  try {
    for (const invalid of [
      "rules: [",
      "unknown: true\nrules: []",
      "rules:\n  - models: [gpt-6]\n    prompts: []",
      "rules:\n  - models: gpt-6\n    prompts: ../outside.md",
      "rules:\n  - models: gpt-6\n    prompts: ..\\outside.md",
      "rules:\n  - models: gpt-6\n    prompts: x.md\n    exclude: [gpt-6-test]",
      "rules:\n  - models: gpt-6\n    prompts: [valid.md, missing.md]",
      "rules:\n  - models: gpt-6\n    prompts: empty.md",
      "rules:\n  - models: gpt-6\n    prompts: linked.md",
    ]) {
      writeFileSync(configPath, invalid)
      injectModelsMd({ model: { providerID: "vti", id: "gpt-6" }, system }, promptRoot)
      expect(system).toEqual([{ type: "text", text: "existing system prompt" }])
    }

    rmSync(configPath)
    injectModelsMd({ model: { providerID: "vti", id: "gpt-6" }, system }, promptRoot)
  } finally {
    console.error = originalError
  }
  expect(system).toEqual([{ type: "text", text: "existing system prompt" }])
  expect(errors).toHaveLength(10)
  for (const error of errors) expect(error).toContain("[models-md] failed to load model instructions")
  expect(errors[6]).toContain("missing.md")
  expect(errors[7]).toContain("empty.md")
  expect(errors[8]).toContain("outside")

  writeFileSync(configPath, "rules:\n  - models: gpt-6\n    prompts: valid.md\n")
  injectModelsMd({ model: { providerID: "vti", id: "gpt-6" }, system }, promptRoot)
  expect(system.at(-1)).toEqual({ type: "text", text: "Valid prompt\n" })
  writeFileSync(configPath, "rules: []\n")
  system.splice(1)
  injectModelsMd({ model: { providerID: "vti", id: "gpt-6" }, system }, promptRoot)
  expect(system).toEqual([{ type: "text", text: "existing system prompt" }])
})

type CapturedRequest = {
  model: string
  messages: Array<{ role: string; content: unknown }>
}

recordedTest(
  "installed local plugin injects default and live-edited mappings in real OpenCode requests",
  async () => {
    mkdirSync(env.HOME, { recursive: true })
    const install = Bun.spawnSync(["bash", join(root, "install.sh")], { cwd: root, env })
    writeFileSync(join(run, "install.log"), Buffer.concat([install.stdout, install.stderr]))
    expect(install.exitCode).toBe(0)

    const target = join(env.XDG_CONFIG_HOME, "opencode")
    expect(existsSync(join(target, "plugins", "models-md.ts"))).toBe(true)
    expect(existsSync(join(target, "models-md", "config.yaml"))).toBe(true)
    for (const name of ["gpt-6.md", "claude-fable-5-2.md", "claude-opus-5-5.md"]) {
      expect(readFileSync(join(target, "models-md", name), "utf8")).toBe(readFileSync(join(root, "models-md", name), "utf8"))
    }

    const captured: CapturedRequest[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
          return new Response("not found", { status: 404 })
        }
        const body = await request.json() as CapturedRequest & { stream?: boolean }
        captured.push(body)
        writeFileSync(join(run, "requests.json"), JSON.stringify(captured, null, 2))
        const response = {
          id: `verification-${captured.length}`,
          object: "chat.completion",
          created: 0,
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }
        if (!body.stream) return Response.json(response)
        const chunk = {
          ...response,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
        }
        const finish = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
        return new Response(
          `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(finish)}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })

    try {
      const configPath = join(target, "opencode.json")
      const config = await Bun.file(configPath).json()
      const initialModels = [
        "gpt-6-luna",
        "claude-fable-5-2",
        "claude-opus-5-5-thinking",
        "claude-fable-5-3",
        "gpt-6.1-sol",
      ]
      const customModels = ["gpt-6-luna", "inkling-2-mini", "deepseek/deepseek-v4.1-flash-1017"]
      const allModels = [...new Set([...initialModels, ...customModels])]
      const provider = {
        name: "Local verification",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "test" },
        models: Object.fromEntries(allModels.map((id) => [id, { name: id }])),
      }
      config.providers = { mock: provider, anthropic: provider, openrouter: provider }
      for (const agent of Object.keys(config.agents)) config.agents[agent].model = "mock/gpt-6.1-sol"

      // The tested plugin is the only installed local plugin; keep unrelated
      // hooks (including compaction-prompt) out of this end-to-end check.
      for (const plugin of ["adopt-catalog.ts", "cap-context.ts"]) {
        rmSync(join(target, "plugins", plugin), { force: true })
      }
      for (const plugin of ["orchestrator", "deepseek-fallback", "compaction-prompt"]) {
        rmSync(join(target, "plugins", plugin), { recursive: true, force: true })
      }
      writeFileSync(configPath, JSON.stringify(config))

      const project = join(run, "project")
      mkdirSync(project)
      async function request(
        label: string,
        modelRef: string,
        modelID: string,
        expected: string[],
        excluded: string[] = [],
      ): Promise<string> {
        const start = captured.length
        const proc = Bun.spawn([binary!, "run", "--standalone", "--auto", "-m", modelRef, "Reply ok"], {
          cwd: project,
          env,
          stdout: "pipe",
          stderr: "pipe",
        })
        const stdout = new Response(proc.stdout).text()
        const stderr = new Response(proc.stderr).text()
        const timeout = setTimeout(() => proc.kill(), 90_000)
        const code = await proc.exited
        clearTimeout(timeout)
        const out = await stdout
        const err = await stderr
        writeFileSync(join(run, `${label}.stdout.log`), out)
        writeFileSync(join(run, `${label}.stderr.log`), err)
        expect(code, `${modelRef}: see ${run}`).toBe(0)

        const requests = captured.slice(start).filter((item) => item.model === modelID)
        const systemOf = (item: CapturedRequest) =>
          JSON.stringify(item.messages.filter((message) => message.role === "system" || message.role === "developer"))
        const selected = requests.sort((left, right) => systemOf(right).length - systemOf(left).length)[0]
        expect(selected, `No agent-loop request for ${modelRef}; see ${run}`).toBeDefined()
        const system = systemOf(selected!)
        for (const text of expected) expect(system).toContain(JSON.stringify(text.trim()).slice(1, -1))
        for (const text of excluded) expect(system).not.toContain(JSON.stringify(text.trim()).slice(1, -1))
        if (expected.length > 1) {
          const positions = expected.map((text) => system.indexOf(JSON.stringify(text.trim()).slice(1, -1)))
          expect(positions).toEqual([...positions].sort((left, right) => left - right))
        }
        console.info(`${modelRef}: ${expected.length ? `${expected.length} prompt(s)` : "no model-specific prompt"} PASS`)
        return err
      }

      const defaultConfig = parseModelsMdConfig(readFileSync(join(root, "models-md", "config.yaml"), "utf8"))
      const defaultCases = [
        ["mock", "gpt-6-luna", "gpt-6.md"],
        ["mock", "claude-fable-5-2", "claude-fable-5-2.md"],
        ["anthropic", "claude-opus-5-5-thinking", "claude-opus-5-5.md"],
      ] as const
      const defaultTexts = new Map<string, string>()
      for (const [, , promptPath] of defaultCases) {
        defaultTexts.set(promptPath, readFileSync(join(target, "models-md", promptPath), "utf8"))
      }
      for (const [providerID, modelID, promptPath] of defaultCases) {
        const expected = defaultTexts.get(promptPath)!
        expect(selectPrompts(defaultConfig, providerID, modelID)).toEqual([promptPath])
        await request(
          `default-${providerID}-${modelID.replaceAll("/", "_")}`,
          `${providerID}/${modelID}`,
          modelID,
          [expected],
          [...defaultTexts].filter(([path]) => path !== promptPath).map(([, text]) => text),
        )
      }
      const allDefaultTexts = [...defaultTexts.values()]
      await request("default-claude-fable-5-3", "mock/claude-fable-5-3", "claude-fable-5-3", [], allDefaultTexts)
      await request("default-gpt-6.1-sol", "mock/gpt-6.1-sol", "gpt-6.1-sol", [], allDefaultTexts)

      const customRoot = join(target, "models-md")
      const shared = "# SHARED_PROMPT\nShared across model prefixes.\n"
      const first = "# FIRST_PROMPT\nFirst ordered instruction.\n"
      const second = "# SECOND_PROMPT\nSecond ordered instruction.\n"
      writeFileSync(join(customRoot, "shared.md"), shared)
      writeFileSync(join(customRoot, "first.md"), first)
      writeFileSync(join(customRoot, "second.md"), second)
      writeFileSync(
        join(customRoot, "config.yaml"),
        `rules:\n  - models: [gpt-6-luna, inkling-2-mini, deepseek-v4.1-flash*]\n    prompts: shared.md\n  - models: gpt-6-*\n    prompts: [first.md, shared.md]\n  - models: gpt-6-luna\n    prompts: second.md\n`,
      )
      await request("custom-gpt-multiple", "mock/gpt-6-luna", "gpt-6-luna", [shared, first, second])
      await request("custom-inkling-shared", "mock/inkling-2-mini", "inkling-2-mini", [shared])
      await request(
        "custom-openrouter-deepseek",
        "openrouter/deepseek/deepseek-v4.1-flash-1017",
        "deepseek/deepseek-v4.1-flash-1017",
        [shared],
      )

      writeFileSync(
        join(customRoot, "config.yaml"),
        `rules:\n  - models: gpt-6-luna\n    prompts: [shared.md, missing.md]\n`,
      )
      const failClosedError = await request(
        "fail-close-missing-prompt",
        "mock/gpt-6-luna",
        "gpt-6-luna",
        [],
        [shared, first, second],
      )
      writeFileSync(join(run, "fail-close.log"), failClosedError)
    } finally {
      server.stop(true)
    }
  },
  600_000,
)

process.on("beforeExit", () => {
  writeFileSync(join(run, "test-results.json"), JSON.stringify(results, null, 2))
})
