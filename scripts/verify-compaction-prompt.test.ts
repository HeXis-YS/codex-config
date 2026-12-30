// Run: bun test scripts/verify-compaction-prompt.test.ts
// Uses isolated HOME/XDG directories, a standalone OpenCode V2 server, and a
// local provider stub; never calls a real model or live config.
import { expect, mock, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"

mock.module("@opencode/plugin", () => ({
  Plugin: { define: <T>(def: T) => def },
}))

const {
  detectBuiltInPrompt,
  hasCompatibleHeading,
  isNudgePrompt,
  loadCompactionPrompt,
  replaceCompactionPayload,
} = await import("../plugins/compaction-prompt/server")

const root = resolve(import.meta.dir, "..")
mkdirSync(join(root, ".opencode", "runs"), { recursive: true })
const run = mkdtempSync(join(root, ".opencode", "runs", "compaction-prompt."))
const binary = Bun.which("opencode")
if (!binary) throw new Error("opencode is required")
console.info(`Records: ${run}`)

const env = {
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
  SANDBOX_ID: process.env.SANDBOX_ID ?? "verify-compaction-prompt",
  TERM: "xterm",
  OPENCODE_LOG_LEVEL: "DEBUG",
  OPENCODE_DISABLE_FREE_MODELS: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  NODE_USE_ENV_PROXY: "1",
}

const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root }).stdout.toString()
writeFileSync(join(run, "workspace.patch"), git("diff"))
writeFileSync(
  join(run, "conditions.json"),
  JSON.stringify(
    {
      entry: "bun test scripts/verify-compaction-prompt.test.ts",
      time: new Date().toISOString(),
      head: git("log", "-n", "1", "--format=%H").trim(),
      bun: Bun.version,
      opencode: Bun.spawnSync([binary, "--version"]).stdout.toString().trim(),
      env,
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

const BUILTIN_FIRST =
  "You MUST summarize the conversation above into a structured summary.\n\n<template>\n## Objective\n</template>"
const BUILTIN_UPDATE =
  "Update the existing checkpoint in the conversation above into one consolidated summary.\n\n<template>\n## Objective\n</template>"
const BUILTIN_NUDGE =
  "The previous response did not fill in the required summary template. Do not call tools. Return the summary as text using the exact section headings from the template."

test("compaction prompt files and payload rewriting handle all provider formats, NUDGE, and fail-close guards", () => {
  const serverSource = readFileSync(join(root, "plugins", "compaction-prompt", "server.ts"), "utf8")
  const serverScanned = new Bun.Transpiler({ loader: "ts", target: "bun" }).scan(serverSource)
  expect(serverScanned.imports.map((item) => item.path)).toEqual(["node:fs", "node:url", "@opencode/plugin"])

  const firstPrompt = loadCompactionPrompt("first")
  const updatePrompt = loadCompactionPrompt("update")
  expect(firstPrompt).toBeDefined()
  expect(updatePrompt).toBeDefined()
  expect(firstPrompt).toContain("## Verified Evidence")
  expect(firstPrompt).toContain("## Ruled Out")
  expect(updatePrompt).toContain("<conversation-checkpoint>")
  expect(hasCompatibleHeading(firstPrompt!)).toBe(true)
  expect(hasCompatibleHeading(updatePrompt!)).toBe(true)

  // Fail-close when prompt lacks any OpenCode-compatible ## heading.
  const badDir = mkdtempSync(join(run, "bad-prompt."))
  writeFileSync(join(badDir, "first.md"), "Summarize.")
  writeFileSync(join(badDir, "update.md"), "Update.")
  writeFileSync(join(badDir, "shared.md"), "## Custom Only\n- nothing compatible")
  expect(
    loadCompactionPrompt("first", {
      first: join(badDir, "first.md"),
      update: join(badDir, "update.md"),
      shared: join(badDir, "shared.md"),
    }),
  ).toBeUndefined()

  expect(detectBuiltInPrompt(BUILTIN_FIRST)).toBe("first")
  expect(detectBuiltInPrompt(BUILTIN_UPDATE)).toBe("update")
  expect(detectBuiltInPrompt("Regular user prompt mentioning <template>")).toBeUndefined()
  expect(isNudgePrompt(BUILTIN_NUDGE)).toBe(true)

  // 1. OpenAI Chat Completions: first, update, and NUDGE retry (leaves NUDGE intact, rewrites preceding prompt).
  const chatPayload = {
    messages: [
      { role: "user", content: "Real user turn" },
      { role: "user", content: BUILTIN_FIRST },
    ],
  }
  expect(replaceCompactionPayload(chatPayload, (m) => `CUSTOM_${m}`)).toBe("first")
  expect(chatPayload.messages[0]!.content).toBe("Real user turn")
  expect(chatPayload.messages[1]!.content).toBe("CUSTOM_first")

  const chatNudgePayload = {
    messages: [
      { role: "user", content: "Real user turn" },
      { role: "user", content: BUILTIN_UPDATE },
      { role: "user", content: BUILTIN_NUDGE },
    ],
  }
  expect(replaceCompactionPayload(chatNudgePayload, (m) => `CUSTOM_${m}`)).toBe("update")
  expect(chatNudgePayload.messages[1]!.content).toBe("CUSTOM_update")
  expect(chatNudgePayload.messages[2]!.content).toBe(BUILTIN_NUDGE)

  // 2. Anthropic merged consecutive user blocks (including NUDGE merged into same user turn).
  const anthropicMerged = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Real user turn" },
          { type: "text", text: BUILTIN_FIRST },
          { type: "text", text: BUILTIN_NUDGE },
        ],
      },
    ],
  }
  expect(replaceCompactionPayload(anthropicMerged, (m) => `CUSTOM_${m}`)).toBe("first")
  expect(anthropicMerged.messages[0]!.content[0]!.text).toBe("Real user turn")
  expect(anthropicMerged.messages[0]!.content[1]!.text).toBe("CUSTOM_first")
  expect(anthropicMerged.messages[0]!.content[2]!.text).toBe(BUILTIN_NUDGE)

  // 3. OpenAI Responses API `input`.
  const responsesPayload = {
    input: [
      { role: "user", content: [{ type: "input_text", text: "Turn 1" }] },
      { role: "user", content: [{ type: "input_text", text: BUILTIN_UPDATE }] },
    ],
  }
  expect(replaceCompactionPayload(responsesPayload, (m) => `CUSTOM_${m}`)).toBe("update")
  expect(responsesPayload.input[1]!.content[0]!.text).toBe("CUSTOM_update")

  // 4. Google Gemini `contents`.
  const geminiPayload = {
    contents: [
      { role: "user", parts: [{ text: "Turn 1" }, { text: BUILTIN_FIRST }] },
    ],
  }
  expect(replaceCompactionPayload(geminiPayload, (m) => `CUSTOM_${m}`)).toBe("first")
  expect(geminiPayload.contents[0]!.parts[0]!.text).toBe("Turn 1")
  expect(geminiPayload.contents[0]!.parts[1]!.text).toBe("CUSTOM_first")

  // 5. Ordinary user message must never be touched.
  const regularPayload = { messages: [{ role: "user", content: "Please summarize this file." }] }
  expect(replaceCompactionPayload(regularPayload, (m) => `CUSTOM_${m}`)).toBeUndefined()
  expect(regularPayload.messages[0]!.content).toBe("Please summarize this file.")
})

test("compaction-prompt replaces first, NUDGE retry, and update compaction prompts end-to-end while isolating other requests", async () => {
  mkdirSync(env.HOME, { recursive: true })
  const install = Bun.spawnSync(["bash", join(root, "install.sh")], { cwd: root, env })
  writeFileSync(join(run, "install.log"), Buffer.concat([install.stdout, install.stderr]))
  expect(install.exitCode).toBe(0)

  const configPath = join(env.XDG_CONFIG_HOME, "opencode", "opencode.json")
  const config = await Bun.file(configPath).json()
  expect(config.compaction?.background).toBe(false)
  expect(config.tool_output?.max_bytes).toBe(32768)
  expect(config.tool_output?.max_lines).toBeUndefined()

  delete config.plugins
  rmSync(join(env.XDG_CONFIG_HOME, "opencode", "plugins", "orchestrator"), { recursive: true, force: true })
  rmSync(join(env.XDG_CONFIG_HOME, "opencode", "plugins", "deepseek-fallback"), { recursive: true, force: true })

  type CapturedHit = {
    path: string
    body: Record<string, unknown>
  }
  const primaryHits: CapturedHit[] = []
  const compactionHits: CapturedHit[] = []
  const titleHits: CapturedHit[] = []
  let primaryTurns = 0
  let compactionCalls = 0

  const providerServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return new Response("WebSocket disabled in stub", { status: 426 })
      }
      if (request.method !== "POST") return new Response("method not allowed", { status: 405 })
      const url = new URL(request.url)
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>

      if (url.pathname.endsWith("/v1/responses")) {
        const rawInput = JSON.stringify(body.input ?? "")
        const isTitle = rawInput.includes("Reply with only the title.")
        if (isTitle) {
          titleHits.push({ path: url.pathname, body })
        } else {
          primaryHits.push({ path: url.pathname, body })
          primaryTurns++
        }
        const itemId = isTitle ? "msg_title" : `msg_${primaryTurns}`
        const respId = isTitle ? "resp_title" : `resp_${primaryTurns}`
        const text = isTitle ? "Stub Title" : `Primary reply #${primaryTurns}`
        // Report high usage on turns 1 and 2 so turns 2 and 3 each trigger synchronous compaction.
        const triggerNextCompaction = !isTitle && !rawInput.includes("Turn 3:")
        const inputTokens = triggerNextCompaction ? 265000 : 4000
        const outputTokens = triggerNextCompaction ? 5000 : 20
        const events = [
          { type: "response.created", response: { id: respId, object: "response", created_at: 0, status: "in_progress", model: body.model, output: [] } },
          { type: "response.output_item.added", output_index: 0, item: { id: itemId, type: "message", status: "in_progress", role: "assistant", content: [] } },
          { type: "response.content_part.added", item_id: itemId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
          { type: "response.output_text.delta", item_id: itemId, output_index: 0, content_index: 0, delta: text },
          { type: "response.content_part.done", item_id: itemId, output_index: 0, content_index: 0, part: { type: "output_text", text, annotations: [] } },
          { type: "response.output_item.done", output_index: 0, item: { id: itemId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] } },
          {
            type: "response.completed",
            response: {
              id: respId,
              object: "response",
              created_at: 0,
              status: "completed",
              model: body.model,
              output: [{ id: itemId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }],
              usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
            },
          },
        ]
        return new Response(events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        })
      }

      if (url.pathname.endsWith("/chat/completions")) {
        const messages = Array.isArray(body.messages) ? (body.messages as { role: string; content: unknown }[]) : []
        const joinedTail = messages
          .slice(-2)
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n")
        const isCompaction =
          joinedTail.includes("handoff brief") ||
          joinedTail.includes("<template>") ||
          joinedTail.includes("required summary template")

        if (!isCompaction) {
          titleHits.push({ path: url.pathname, body })
          return Response.json({
            id: "title_stub",
            object: "chat.completion",
            created: 0,
            model: body.model ?? "gpt-6-luna",
            choices: [{ index: 0, message: { role: "assistant", content: "Stub Title" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
          })
        }

        compactionCalls++
        compactionHits.push({ path: url.pathname, body })
        writeFileSync(join(run, "compaction-hits.json"), JSON.stringify(compactionHits, null, 2))

        // First compaction attempt intentionally omits ## headings to exercise OpenCode's NUDGE retry path.
        const content =
          compactionCalls === 1
            ? "Draft without required headings."
            : compactionCalls === 2
              ? "## Objective\n- First compacted objective\n## Verified Evidence\n- src/a.ts:10 verified"
              : "## Objective\n- Updated compacted objective\n## Verified Evidence\n- src/a.ts:10 preserved"

        if (!body.stream) {
          return Response.json({
            id: `compact_${compactionCalls}`,
            object: "chat.completion",
            created: 0,
            model: body.model ?? "gpt-6-luna",
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 },
          })
        }
        const chunk = {
          id: `compact_${compactionCalls}`,
          object: "chat.completion.chunk",
          created: 0,
          model: body.model ?? "gpt-6-luna",
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
        }
        const finish = {
          id: `compact_${compactionCalls}`,
          object: "chat.completion.chunk",
          created: 0,
          model: body.model ?? "gpt-6-luna",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 },
        }
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(finish)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      }

      return new Response("not found", { status: 404 })
    },
  })

  config.providers = {
    openai: {
      settings: { baseURL: `http://127.0.0.1:${providerServer.port}/v1`, apiKey: "test-key" },
      env: [],
    },
    vti: {
      ...config.providers.vti,
      settings: { baseURL: `http://127.0.0.1:${providerServer.port}/connector/ai/v1`, apiKey: "sbx-cs-vti" },
    },
    openrouter: {
      name: "Mock OpenRouter",
      package: "@opencode/ai/providers/openai/chat",
      settings: { baseURL: `http://127.0.0.1:${providerServer.port}/openrouter/v1`, apiKey: "test-or" },
      env: [],
      models: {
        "deepseek/deepseek-v4.1-flash-1214": {
          name: "DeepSeek V4.1 Flash 1214",
          variants: [{ id: "max", settings: { reasoningEffort: "max" } }],
        },
      },
    },
  }
  config.agents = {
    title: { model: "vti/gpt-6-luna" },
    compaction: { model: "openrouter/deepseek/deepseek-v4.1-flash-1214#max" },
    summary: { model: "vti/gpt-6-luna" },
  }
  writeFileSync(configPath, JSON.stringify(config, null, 2))

  mkdirSync("/tmp/opencode", { recursive: true })
  const project = mkdtempSync("/tmp/opencode/compaction-prompt-project.")
  const port = await pickFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const serverProc = Bun.spawn([binary, "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: project,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const serverStderr = new Response(serverProc.stderr).text()
  const reader = serverProc.stdout.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  let password = ""
  while (!password) {
    const { value, done } = await reader.read()
    if (done) break
    buffered += decoder.decode(value, { stream: true })
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const line of lines) {
      const match = line.match(/^server password (\S+)$/)
      if (match) password = match[1]!
    }
  }
  void (async () => {
    while (true) {
      const { done } = await reader.read()
      if (done) break
    }
  })()
  expect(password.length, `Missing server password; see ${run}`).toBeGreaterThan(0)
  const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const headers: Record<string, string> = {
      authorization: authHeader,
      "x-opencode-directory": project,
    }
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

  try {
    await api("GET", "/api/info")
    type PluginList = { data: { id: string; state: { status: string } }[] }
    let pluginReady = false
    for (let i = 0; i < 100; i++) {
      const plugins = await api<PluginList>("GET", `/api/plugin?location[directory]=${encodeURIComponent(project)}`)
      const target = plugins.data.find((item) => item.id === "compaction-prompt")
      if (target?.state.status === "active") {
        pluginReady = true
        break
      }
      await Bun.sleep(100)
    }
    expect(pluginReady).toBe(true)

    const created = await api<{ data: { id: string } }>("POST", "/api/session", {
      location: { directory: project },
      model: { providerID: "openai", id: "gpt-6-luna", variant: "medium" },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const sessionID = created.data.id

    const sendTurn = async (text: string) => {
      await api("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text })
      await api("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`)
    }

    await sendTurn("Turn 1: analyze module A.")
    await sendTurn("Turn 2: continue after first compaction.")
    await sendTurn("Turn 3: continue after second compaction.")

    // Expect 3 compaction requests: #1 first attempt, #2 NUDGE retry of first, #3 update compaction.
    expect(compactionHits.length).toBe(3)

    const expectedFirst = loadCompactionPrompt("first")!
    const expectedUpdate = loadCompactionPrompt("update")!

    const msgText = (msg: { content: unknown }) =>
      typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content)

    // #1: First compaction replaced cleanly, preserves model & reasoning_effort.
    const firstMsgs = compactionHits[0]!.body.messages as { role: string; content: unknown }[]
    expect(compactionHits[0]!.body.reasoning_effort).toBe("max")
    expect(msgText(firstMsgs.at(-1)!)).toBe(expectedFirst)
    expect(msgText(firstMsgs.at(-1)!)).not.toContain("<template>")
    expect(msgText(firstMsgs.at(-1)!)).not.toContain("It is fine to leave out information")

    // #2: NUDGE retry keeps NUDGE as last message and replaces preceding built-in prompt with first prompt.
    const nudgeMsgs = compactionHits[1]!.body.messages as { role: string; content: unknown }[]
    expect(isNudgePrompt(msgText(nudgeMsgs.at(-1)!))).toBe(true)
    expect(msgText(nudgeMsgs.at(-2)!)).toBe(expectedFirst)

    // #3: Second compaction uses update prompt and follows prior <conversation-checkpoint>.
    const updateMsgs = compactionHits[2]!.body.messages as { role: string; content: unknown }[]
    expect(updateMsgs.some((m) => msgText(m).includes("<conversation-checkpoint>"))).toBe(true)
    expect(msgText(updateMsgs.at(-1)!)).toBe(expectedUpdate)
    expect(msgText(updateMsgs.at(-1)!)).not.toContain("<template>")

    // Non-compaction requests (primary + title) stay completely untouched.
    expect(primaryHits.length).toBe(3)
    expect(titleHits.length).toBeGreaterThanOrEqual(1)
    for (const hit of [...primaryHits, ...titleHits]) {
      expect(JSON.stringify(hit.body)).not.toContain("handoff brief")
    }
  } finally {
    serverProc.kill()
    await serverProc.exited
    writeFileSync(join(run, "server.stderr.log"), await serverStderr)
    providerServer.stop(true)
    rmSync(project, { recursive: true, force: true })
  }
}, 120_000)
