// Run: bun test scripts/verify-credentials.test.ts
// Uses isolated HOME/XDG directories, a standalone OpenCode V2 server, and
// local provider + Jev stubs; never calls a real model, registry, or live config.
import { expect, mock, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
mkdirSync(join(root, ".opencode", "runs"), { recursive: true })
const run = mkdtempSync(join(root, ".opencode", "runs", "credentials."))
const binary = Bun.which("opencode")
if (!binary) throw new Error("opencode is required")
console.info(`Records: ${run}`)

const baseEnv = {
  ...Object.fromEntries(
    [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "no_proxy",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
    ].flatMap((key) => (process.env[key] ? [[key, process.env[key]!]] : [])),
  ),
  PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  HOME: join(run, "home"),
  XDG_CONFIG_HOME: join(run, "config"),
  XDG_CACHE_HOME: join(run, "cache"),
  XDG_DATA_HOME: join(run, "data"),
  XDG_STATE_HOME: join(run, "state"),
  TERM: "xterm",
  OPENCODE_LOG_LEVEL: "DEBUG",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  NODE_USE_ENV_PROXY: "1",
}

const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root }).stdout.toString()
writeFileSync(join(run, "workspace.patch"), git("diff"))
writeFileSync(
  join(run, "conditions.json"),
  JSON.stringify(
    {
      entry: "bun test scripts/verify-credentials.test.ts",
      time: new Date().toISOString(),
      head: git("rev-parse", "HEAD").trim(),
      bun: Bun.version,
      opencode: Bun.spawnSync([binary, "--version"]).stdout.toString().trim(),
      env: baseEnv,
    },
    null,
    2,
  ),
)

async function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address()
      const port = typeof address === "object" && address ? address.port : 0
      srv.close((err) => (err ? reject(err) : resolvePort(port)))
    })
  })
}

test("pure helpers handle credentials.yaml parsing, HTTP header/query injection without body mutation, and WS handshake", async () => {
  mock.module("@opencode/plugin", () => ({
    Plugin: { define: <T>(def: T) => def },
  }))
  const mod = await import("../plugins/credentials")

  const pluginSource = readFileSync(join(root, "plugins", "credentials.ts"), "utf8")
  const imports = new Bun.Transpiler({ loader: "ts", target: "bun" })
    .scan(pluginSource)
    .imports.map((i) => i.path)
  expect(imports).toEqual(["node:fs", "node:os", "node:path", "@opencode/plugin"])

  const entries = mod.parseCredentialsConfig(
    [
      "# Short credential",
      "- value: sk-short",
      "  placeholder: sbx-cs-a",
      "# Longer credential",
      "- value: sk-longer-secret",
      "  placeholder: sbx-cs-a-long",
      "# Unchanged entry is skipped",
      "- value: same",
      "  placeholder: same",
    ].join("\n"),
  )
  expect(entries).toHaveLength(2)
  expect(() => mod.parseCredentialsConfig("legacy:\n  value: sk-1\n  placeholder: ph-1\n")).toThrow()

  // 0. Prompt input redaction replaces longest secret first and shifts mention offsets.
  const promptDraft = {
    text: "use sk-longer-secret and @file.txt then sk-short",
    files: [{ uri: "file:///tmp/file.txt", mention: { start: 25, end: 34 } }],
    agents: [{ name: "general", mention: { start: 25, end: 34 } }],
  }
  expect(mod.redactPromptText(promptDraft, entries)).toBe(true)
  expect(promptDraft.text).toBe("use sbx-cs-a-long and @file.txt then sbx-cs-a")
  // "sk-longer-secret" (16) -> "sbx-cs-a-long" (13), delta = -3
  expect(promptDraft.files[0]!.mention).toEqual({ start: 22, end: 31 })
  expect(promptDraft.agents[0]!.mention).toEqual({ start: 22, end: 31 })
  expect(mod.redactPromptText({ text: "clean prompt without secrets" }, entries)).toBe(false)

  // 1. Header replacement (longest placeholder first) without touching request body.
  const bodyPayload = JSON.stringify({ prompt: "redacted sbx-cs-a-long stays redacted" })
  const headerReq = new Request("https://api.example.com/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer sbx-cs-a-long",
      "x-api-key": "sbx-cs-a",
      "content-type": "application/json",
    },
    body: bodyPayload,
  })
  const rewrittenHeaderReq = mod.applyCredentialsToHttpRequest(headerReq, entries)
  expect(rewrittenHeaderReq.headers.get("authorization")).toBe("Bearer sk-longer-secret")
  expect(rewrittenHeaderReq.headers.get("x-api-key")).toBe("sk-short")
  expect(await rewrittenHeaderReq.text()).toBe(bodyPayload)

  // 2. Query param replacement preserves body and rewrites URL.
  const queryReq = new Request("https://nekoapi.ai/v1beta/models/g:stream?key=sbx-cs-a&alt=sse", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "keep sbx-cs-a in body" }),
  })
  const rewrittenQueryReq = mod.applyCredentialsToHttpRequest(queryReq, entries)
  expect(rewrittenQueryReq.url).toBe("https://nekoapi.ai/v1beta/models/g:stream?key=sk-short&alt=sse")
  expect(await rewrittenQueryReq.text()).toBe(JSON.stringify({ text: "keep sbx-cs-a in body" }))

  // 3. Unmatched requests return the exact same Request instance (zero-copy passthrough).
  const passthroughReq = new Request("https://api.example.com/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer unrelated" },
    body: "{}",
  })
  expect(mod.applyCredentialsToHttpRequest(passthroughReq, entries)).toBe(passthroughReq)

  // 4. WebSocket handshake replacement covers URL query and headers.
  const wsEvent = {
    url: "wss://api.example.com/v1/realtime?key=sbx-cs-a",
    headers: { authorization: "Bearer sbx-cs-a-long", "x-other": "plain" },
  }
  mod.applyCredentialsToWsHandshake(wsEvent, entries)
  expect(wsEvent.url).toBe("wss://api.example.com/v1/realtime?key=sk-short")
  expect(wsEvent.headers.authorization).toBe("Bearer sk-longer-secret")
  expect(wsEvent.headers["x-other"]).toBe("plain")
})

test("credentials.yaml acts as single source of truth for provider auth, tool redaction, and user-sanity without env vars", async () => {
  mkdirSync(baseEnv.HOME, { recursive: true })
  const install = Bun.spawnSync(["bash", join(root, "install.sh")], { cwd: root, env: baseEnv })
  writeFileSync(join(run, "install.log"), Buffer.concat([install.stdout, install.stderr]))
  expect(install.exitCode).toBe(0)

  const configDir = join(baseEnv.XDG_CONFIG_HOME, "opencode")
  const configPath = join(configDir, "opencode.json")
  const installedConfig = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>
  expect((installedConfig.providers as Record<string, { settings?: { apiKey?: string } }>).openrouter?.settings?.apiKey).toBe(
    "sbx-cs-openrouter",
  )

  const REAL_VTI_SECRET = "sk-real-vti-secret-value-987654"
  const REAL_OR_SECRET = "sk-real-openrouter-secret-value-123456"
  writeFileSync(
    join(configDir, "credentials.yaml"),
    [
      "# VTI",
      `- value: "${REAL_VTI_SECRET}"`,
      '  placeholder: "sbx-cs-vti"',
      "# OpenRouter",
      `- value: "${REAL_OR_SECRET}"`,
      '  placeholder: "sbx-cs-openrouter"',
    ].join("\n"),
    { mode: 0o600 },
  )

  const jevAuthHeaders: Array<string | null> = []
  const jevBodies: string[] = []
  const jevServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/api/alpha/decisions") {
        return new Response("not found", { status: 404 })
      }
      jevAuthHeaders.push(request.headers.get("authorization"))
      jevBodies.push(await request.text())
      return Response.json({
        model: "typesafe/jev-1.14",
        answers: {
          sanity: { score: 3.1, confidence: 0.9 },
          emotion: { choice: "calm", confidence: 0.95 },
          correcting: { noul: 0.05 },
          doubtful: { noul: 0.05 },
          sarcastic: { noul: 0.02 },
        },
      })
    },
  })

  type ProviderCaptured = {
    path: string
    auth: string | null
    bodyText: string
  }
  const providerCalls: ProviderCaptured[] = []

  const respondChoice = (
    model: string,
    choice: {
      index: number
      message: {
        role: "assistant"
        content: string | null
        tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[]
      }
      finish_reason: string
    },
    stream?: boolean,
  ) => {
    const result = {
      id: "verify-credentials",
      object: "chat.completion",
      created: 0,
      model,
      choices: [choice],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }
    if (!stream) return Response.json(result)
    const delta: Record<string, unknown> = { role: "assistant" }
    if (choice.message.content !== null) delta.content = choice.message.content
    if (choice.message.tool_calls) {
      delta.tool_calls = choice.message.tool_calls.map((tc, index) => ({ index, ...tc }))
    }
    const chunk = {
      ...result,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: null }],
    }
    const finish = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(finish)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  }

  const project = join(run, "project")
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, "secret-fixture.txt"), `leaked_token=${REAL_VTI_SECRET}\n`)

  const providerServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (!url.pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 })
      }
      const bodyText = await request.text()
      const body = JSON.parse(bodyText) as {
        model: string
        stream?: boolean
        messages: Array<{ role: string; content: unknown }>
      }
      providerCalls.push({
        path: url.pathname,
        auth: request.headers.get("authorization"),
        bodyText,
      })
      writeFileSync(join(run, "provider-calls.json"), JSON.stringify(providerCalls, null, 2))

      if (bodyText.includes("You name conversations")) {
        return respondChoice(
          body.model,
          { index: 0, message: { role: "assistant", content: "Title" }, finish_reason: "stop" },
          body.stream,
        )
      }

      const toolResults = body.messages.filter((m) => m.role === "tool")
      if (bodyText.includes("READ_FIXTURE_AND_REPLY") && toolResults.length === 0) {
        return respondChoice(
          body.model,
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_shell_1",
                  type: "function",
                  function: {
                    name: "shell",
                    arguments: JSON.stringify({
                      command: "printf 'before=%s\\n' 'sbx-cs-vti' && cat secret-fixture.txt",
                    }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
          body.stream,
        )
      }

      return respondChoice(
        body.model,
        { index: 0, message: { role: "assistant", content: "DONE" }, finish_reason: "stop" },
        body.stream,
      )
    },
  })

  // Point vti and openrouter at local mock server, keeping their sbx-cs-* placeholders intact.
  const providers = installedConfig.providers as Record<string, Record<string, unknown>>
  providers.vti = {
    ...(providers.vti ?? {}),
    settings: { baseURL: `${providerServer.url}vti/v1`, apiKey: "sbx-cs-vti" },
    env: [],
    models: {
      "gpt-6-luna": {
        name: "GPT-6 Luna",
        package: "@opencode/ai/providers/openai-compatible",
        limit: { context: 128000, output: 4096 },
        capabilities: { tools: true },
      },
    },
  }
  providers.openrouter = {
    settings: { baseURL: `${providerServer.url}or/v1`, apiKey: "sbx-cs-openrouter" },
    models: {
      "deepseek/deepseek-v4.1-flash-1214": {
        name: "DeepSeek V4.1 Flash",
        package: "@opencode/ai/providers/openai-compatible",
        limit: { context: 128000, output: 4096 },
        capabilities: { tools: true },
      },
    },
  }
  writeFileSync(configPath, JSON.stringify(installedConfig, null, 2))

  // Intentionally omit OPENROUTER_API_KEY from serverEnv so credentials.yaml is the sole source.
  const serverEnv = {
    ...baseEnv,
    USER_SANITY_ENDPOINT: `${jevServer.url}api/alpha/decisions`,
  }

  const port = await pickFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const serverProc = Bun.spawn([binary, "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: project,
    env: serverEnv,
    stdout: "pipe",
    stderr: "pipe",
  })
  const serverStderr = new Response(serverProc.stderr).text()
  const stdoutLines: string[] = []
  let password = ""
  const reader = serverProc.stdout.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  while (!password) {
    const { value, done } = await reader.read()
    if (done) break
    buffered += decoder.decode(value, { stream: true })
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const line of lines) {
      stdoutLines.push(line)
      const match = line.match(/^server password (\S+)$/)
      if (match) password = match[1]!
    }
  }
  const restStdout = (async () => {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      stdoutLines.push(decoder.decode(value, { stream: true }))
    }
    return stdoutLines.join("\n")
  })()

  try {
    expect(password.length, `Missing server password; see ${run}`).toBeGreaterThan(0)
    const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

    const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const headers: Record<string, string> = { authorization: authHeader }
      if (body !== undefined) headers["content-type"] = "application/json"
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${text}`)
      return (text ? JSON.parse(text) : undefined) as T
    }

    await api("GET", "/api/info")
    type PluginList = { data: { id: string; state: { status: string; error?: unknown } }[] }
    let credPlugin: PluginList["data"][number] | undefined
    for (let i = 0; i < 100; i++) {
      const plugins = await api<PluginList>("GET", `/api/plugin?location[directory]=${encodeURIComponent(project)}`)
      credPlugin = plugins.data.find((item) => item.id === "credentials")
      if (credPlugin && credPlugin.state.status !== "loading") break
      await Bun.sleep(100)
    }
    expect(credPlugin?.state.status).toBe("active")

    // 1. VTI request: user prompt secret is redacted at admission, header carries real VTI secret,
    //    tool output is redacted to sbx-cs-vti, and subsequent request body keeps sbx-cs-vti redacted.
    const s1 = (
      await api<{ data: { id: string } }>("POST", "/api/session", {
        location: { directory: project },
        model: { providerID: "vti", id: "gpt-6-luna" },
      })
    ).data
    await api("POST", `/api/session/${encodeURIComponent(s1.id)}/prompt`, {
      text: `READ_FIXTURE_AND_REPLY user_key=${REAL_VTI_SECRET}`,
    })
    await api("POST", `/api/experimental/session/${encodeURIComponent(s1.id)}/wait`)

    // 2. OpenRouter request: header carries real OpenRouter secret without OPENROUTER_API_KEY env var.
    const s2 = (
      await api<{ data: { id: string } }>("POST", "/api/session", {
        location: { directory: project },
        model: { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214" },
      })
    ).data
    await api("POST", `/api/session/${encodeURIComponent(s2.id)}/prompt`, { text: "PING_OPENROUTER" })
    await api("POST", `/api/experimental/session/${encodeURIComponent(s2.id)}/wait`)

    const vtiMainCalls = providerCalls.filter(
      (c) => c.path === "/vti/v1/chat/completions" && !c.bodyText.includes("You name conversations"),
    )
    expect(vtiMainCalls.length).toBeGreaterThanOrEqual(2)
    for (const call of vtiMainCalls) {
      expect(call.auth).toBe(`Bearer ${REAL_VTI_SECRET}`)
      expect(call.bodyText).not.toContain(REAL_VTI_SECRET)
    }
    expect(vtiMainCalls.some((c) => c.bodyText.includes("user_key=sbx-cs-vti"))).toBe(true)
    expect(vtiMainCalls.some((c) => c.bodyText.includes("before=sbx-cs-vti"))).toBe(true)
    expect(vtiMainCalls.some((c) => c.bodyText.includes("leaked_token=sbx-cs-vti"))).toBe(true)

    const orCalls = providerCalls.filter((c) => c.path === "/or/v1/chat/completions")
    expect(orCalls.length).toBeGreaterThanOrEqual(1)
    for (const call of orCalls) {
      expect(call.auth).toBe(`Bearer ${REAL_OR_SECRET}`)
    }

    // 3. user-sanity Jev calls resolved OpenRouter secret from credentials.yaml and saw only redacted prompt text.
    expect(jevAuthHeaders.length).toBeGreaterThanOrEqual(2)
    for (const auth of jevAuthHeaders) {
      expect(auth).toBe(`Bearer ${REAL_OR_SECRET}`)
    }
    for (const jevBody of jevBodies) {
      expect(jevBody).not.toContain(REAL_VTI_SECRET)
      expect(jevBody).not.toContain(REAL_OR_SECRET)
    }
    expect(jevBodies.some((b) => b.includes("user_key=sbx-cs-vti"))).toBe(true)
  } finally {
    serverProc.kill()
    await serverProc.exited
    writeFileSync(join(run, "server.stdout.log"), await restStdout)
    writeFileSync(join(run, "server.stderr.log"), await serverStderr)
    providerServer.stop(true)
    jevServer.stop(true)
  }
}, 120_000)
