// Run: bun test scripts/verify-user-sanity.test.ts
// Uses isolated HOME/XDG directories, a standalone OpenCode V2 server, and
// local provider + Jev stubs; never calls a real model, registry, or live config.
import { expect, mock, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"
import type { UserSanitySnapshot, UserSanityStatus } from "../plugins/user-sanity/rpc"

const root = resolve(import.meta.dir, "..")
mkdirSync(join(root, ".opencode", "runs"), { recursive: true })
const run = mkdtempSync(join(root, ".opencode", "runs", "user-sanity."))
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
  SANDBOX_ID: process.env.SANDBOX_ID ?? "verify-user-sanity",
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
      entry: "bun test scripts/verify-user-sanity.test.ts",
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

test("pure helpers extract sliding window, cache profile by mtime, parse Jev, and format pure telemetry", async () => {
  mock.module("@opencode/plugin", () => ({
    Plugin: { define: <T>(def: T) => def },
  }))
  const mod = await import("../plugins/user-sanity/server")

  // 1. Imports stay zero external npm dependencies.
  const serverSource = readFileSync(join(root, "plugins", "user-sanity", "server.ts"), "utf8")
  const serverImports = new Bun.Transpiler({ loader: "ts", target: "bun" })
    .scan(serverSource)
    .imports.map((i) => i.path)
  expect(serverImports).toEqual(["node:fs", "node:os", "node:path", "@opencode/plugin", "./rpc"])

  const tuiSource = readFileSync(join(root, "plugins", "user-sanity", "tui.tsx"), "utf8")
  const tuiImports = new Bun.Transpiler({ loader: "tsx", target: "bun" })
    .scan(tuiSource)
    .imports.map((i) => i.path)
  expect(tuiImports).toEqual(["solid-js", "@opencode/plugin/tui", "./rpc"])

  // 2. extractRecentTurns filters synthetic/harness tags and keeps human text after <system-update>.
  const extracted = mod.extractRecentTurns([
    { type: "user", id: "u1", content: [{ type: "text", text: "Turn 1 instruction" }] },
    { type: "assistant", id: "a1", content: [{ type: "text", text: "Turn 1 reply" }] },
    {
      type: "user",
      id: "u_synth",
      synthetic: true,
      content: [{ type: "text", text: "synthetic should be skipped" }],
    },
    {
      type: "user",
      id: "u_bg",
      content: [{ type: "text", text: '<background-result kind="subagent">done</background-result>' }],
    },
    {
      type: "user",
      id: "u2",
      content: [{ type: "text", text: "<system-update>date changed</system-update>\n不要改 docker-compose.yml" }],
    },
  ])
  expect(extracted.latestUser).toEqual({ id: "u2", text: "不要改 docker-compose.yml", messageIndex: 4 })
  expect(extracted.userKeys).toEqual([
    { messageIndex: 0, id: "u1" },
    { messageIndex: 4, id: "u2" },
  ])
  expect(extracted.recentConversation).toEqual([
    { role: "user", text: "Turn 1 instruction" },
    { role: "assistant", text: "Turn 1 reply" },
  ])

  // 3. loadUserProfile caches by mtime and hot-reloads on edit.
  mod.resetProfileCache()
  const profilePath = join(run, "profile-unit.md")
  expect(mod.loadUserProfile(profilePath)).toBeUndefined()
  writeFileSync(profilePath, "baseline v1")
  expect(mod.loadUserProfile(profilePath)).toBe("baseline v1")
  writeFileSync(profilePath, "baseline v2 updated")
  const future = new Date(Date.now() + 2000)
  utimesSync(profilePath, future, future)
  expect(mod.loadUserProfile(profilePath)).toBe("baseline v2 updated")

  // 4. buildJevPayload includes user_profile and Rubric v2 questions.
  const payload = mod.buildJevPayload({
    recentConversation: extracted.recentConversation,
    currentUserMessage: extracted.latestUser!.text,
    userProfile: "baseline v2 updated",
  })
  expect(payload.model).toBe(mod.DEFAULT_JEV_MODEL)
  expect((payload.state as Record<string, unknown>).user_profile).toBe("baseline v2 updated")

  // 5. parseJevResponse caps trajectory to 5 entries and formatSanityContext emits pure telemetry + profile.
  const snap = mod.parseJevResponse(
    {
      answers: {
        sanity: { score: 1.39, confidence: 0.68 },
        emotion: { choice: "frustrated", confidence: 0.98 },
        correcting: { noul: 0.98 },
        doubtful: { noul: 0.85 },
        sarcastic: { noul: 0.12 },
      },
    },
    {
      sessionID: "ses_1",
      lastMessageID: "u2",
      previousTrajectory: [3.0, 2.8, 2.5, 2.1, 1.8],
      profileLoaded: true,
      now: 1700000000000,
    },
  )
  expect(snap).not.toBeNull()
  expect(snap!.trajectory).toEqual([2.8, 2.5, 2.1, 1.8, 1.39])

  const xml = mod.formatSanityContext(snap!)
  expect(xml).toContain("<user-sanity>")
  expect(xml).toContain('sanity="1.39/4.00" confidence="0.68" emotion="frustrated (0.98)"')
  expect(xml).toContain('correcting="0.98" doubtful="0.85" sarcastic="0.12"')
  expect(xml).toContain("<trajectory>2.80 -> 2.50 -> 2.10 -> 1.80 -> 1.39</trajectory>")
  expect(xml).not.toContain("<user-profile>")
  // Pure telemetry: no directive instructions.
  expect(xml).not.toContain("必须")
  expect(xml).not.toContain("禁止")

  const sysWithProfile = mod.formatSystemContext({ includeInfo: true, userProfile: "baseline v2 updated" })
  expect(sysWithProfile).toContain("<user-sanity-info>")
  expect(sysWithProfile).toContain("0.00–4.00")
  expect(sysWithProfile).toContain("1 明显挫败")
  expect(sysWithProfile).toContain("2 紧绷")
  expect(sysWithProfile).toContain("<user-profile>\nbaseline v2 updated\n</user-profile>")
  expect(sysWithProfile).not.toContain("必须")
  expect(sysWithProfile).not.toContain("禁止")
  expect(sysWithProfile).not.toContain("建议")
  expect(sysWithProfile).not.toContain("应当")

  const sysNoProfile = mod.formatSystemContext({ includeInfo: true })
  expect(sysNoProfile).toContain("<user-sanity-info>")
  expect(sysNoProfile).not.toContain("</user-profile>")

  const sysNoInfo = mod.formatSystemContext({ includeInfo: false, userProfile: "profile only" })
  expect(sysNoInfo).not.toContain("<user-sanity-info>")
  expect(sysNoInfo).toContain("<user-profile>\nprofile only\n</user-profile>")
  expect(mod.formatSystemContext({ includeInfo: false })).toBeUndefined()

  // 5b. isValidSnapshot rejects malformed trajectory / non-finite numbers.
  expect(mod.isValidSnapshot(snap)).toBe(true)
  expect(mod.isValidSnapshot({ ...snap!, trajectory: [1, "bad"] })).toBe(false)
  expect(mod.isValidSnapshot({ ...snap!, sanity: Number.NaN })).toBe(false)

  // 6. injectSanityIntoMessages replays historical blocks onto prior user messages, appends to latest,
  //    and still injects when the user literally mentions "<user-sanity>" in prose.
  const wireMessages: unknown[] = [
    { role: "user", content: "Turn 1 mentions <user-sanity> tag literally" },
    { role: "assistant", content: "Reply 1" },
    { role: "user", content: [{ type: "text", text: "Turn 2" }] },
  ]
  const exWire = mod.extractRecentTurns(wireMessages)
  const blocks: Record<string, string> = {
    [exWire.userKeys[0]!.id]: xml,
    [exWire.userKeys[1]!.id]: xml,
  }
  mod.injectSanityIntoMessages(wireMessages, exWire.userKeys, blocks)
  expect((wireMessages[0] as { content: string }).content).toBe(`Turn 1 mentions <user-sanity> tag literally\n\n${xml}`)
  expect((wireMessages[2] as { content: Array<{ type: string; text: string }> }).content).toEqual([
    { type: "text", text: "Turn 2" },
    { type: "text", text: xml },
  ])
  // Calling injectSanityIntoMessages a second time is idempotent.
  mod.injectSanityIntoMessages(wireMessages, exWire.userKeys, blocks)
  expect((wireMessages[0] as { content: string }).content).toBe(`Turn 1 mentions <user-sanity> tag literally\n\n${xml}`)
  expect((wireMessages[2] as { content: Array<{ type: string; text: string }> }).content.length).toBe(2)

  // 7. <conversation-checkpoint> is stripped as harness content and isolates fallback keys across compaction epochs.
  const checkpointOnly = mod.extractRecentTurns([
    {
      role: "user",
      content: "<conversation-checkpoint>\n<summary>\n## Objective\n- Fix bug\n</summary>\n</conversation-checkpoint>",
    },
  ])
  expect(checkpointOnly.latestUser).toBeNull()
  expect(checkpointOnly.userKeys).toEqual([])
  expect(checkpointOnly.recentConversation).toEqual([])

  const preCompact = mod.extractRecentTurns([{ role: "user", content: "继续" }])
  const afterCheckpoint = mod.extractRecentTurns([
    {
      role: "user",
      content: "<conversation-checkpoint>\n<summary>\n## Objective\n- Fix bug\n</summary>\n</conversation-checkpoint>",
    },
    { role: "assistant", content: "Resumed reply" },
    { role: "user", content: "继续" },
  ])
  expect(afterCheckpoint.latestUser?.text).toBe("继续")
  expect(afterCheckpoint.userKeys.length).toBe(1)
  expect(afterCheckpoint.userKeys[0]!.messageIndex).toBe(2)
  expect(afterCheckpoint.recentConversation).toEqual([{ role: "assistant", text: "Resumed reply" }])
  expect(afterCheckpoint.latestUser!.id).not.toBe(preCompact.latestUser!.id)

  // 8. <skill_content> is collapsed to a short marker so long skill docs do not truncate the user's real message.
  const longSkillBody = "x".repeat(3000)
  const withSkill = mod.extractRecentTurns([
    {
      role: "user",
      content: `<skill_content name="correct-course">\n${longSkillBody}\n</skill_content>为什么不加载 @write-prompt ？`,
    },
  ])
  expect(withSkill.latestUser?.text).toContain("[invoked skill: correct-course]")
  expect(withSkill.latestUser?.text).toContain("为什么不加载 @write-prompt ？")
  expect(withSkill.latestUser?.text).not.toContain("xxxx")

  // 9. resolveOpenRouterApiKey supports OPENROUTER_API_KEY and list-based credentials.yaml fallback.
  const credFile = join(run, "unit-credentials.yaml")
  expect(mod.resolveOpenRouterApiKey({ env: {}, credentialsFile: credFile })).toBeUndefined()
  writeFileSync(
    credFile,
    [
      "# OpenRouter",
      "- value: sk-or-from-yaml",
      "  placeholder: sbx-cs-openrouter",
      "# Other",
      "- value: sk-other",
      "  placeholder: sbx-cs-other",
    ].join("\n"),
  )
  expect(mod.resolveOpenRouterApiKey({ env: {}, credentialsFile: credFile })).toBe("sk-or-from-yaml")
  expect(
    mod.resolveOpenRouterApiKey({ env: { OPENROUTER_API_KEY: "sbx-cs-openrouter" }, credentialsFile: credFile }),
  ).toBe("sk-or-from-yaml")
  expect(mod.resolveOpenRouterApiKey({ env: { OPENROUTER_API_KEY: "sk-or-env" }, credentialsFile: credFile })).toBe(
    "sk-or-env",
  )
  // Legacy object mapping format is rejected (returns undefined when env is unset).
  writeFileSync(credFile, "openrouter:\n  value: sk-or-by-name\n  placeholder: sbx-cs-openrouter\n")
  expect(mod.resolveOpenRouterApiKey({ env: {}, credentialsFile: credFile })).toBeUndefined()
})

test("user-sanity plugin evaluates via OpenRouter Jev, deduplicates tool loops, isolates subagents, and updates TUI sidebar", async () => {
  mkdirSync(baseEnv.HOME, { recursive: true })
  const install = Bun.spawnSync(["bash", join(root, "install.sh")], { cwd: root, env: baseEnv })
  writeFileSync(join(run, "install.log"), Buffer.concat([install.stdout, install.stderr]))
  expect(install.exitCode).toBe(0)

  // Verify default profile.md was installed directly and matches repo source.
  const userSanityDir = join(baseEnv.XDG_CONFIG_HOME, "opencode", "user-sanity")
  const installedProfile = readFileSync(join(userSanityDir, "profile.md"), "utf8").trim()
  expect(installedProfile).toBe(readFileSync(join(root, "plugins", "user-sanity", "profile.md"), "utf8").trim())
  expect(installedProfile).toContain("# User Profile")
  const profileText = installedProfile

  type JevCaptured = {
    auth: string | null
    body: {
      model: string
      state: {
        recent_conversation?: Array<{ role: string; text: string }>
        current_user_message?: string
        user_profile?: string
      }
      questions: Record<string, unknown>
    }
  }
  const jevCalls: JevCaptured[] = []
  let failNextJev = false

  const jevServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/api/alpha/decisions") {
        return new Response("not found", { status: 404 })
      }
      const body = (await request.json()) as JevCaptured["body"]
      jevCalls.push({ auth: request.headers.get("authorization"), body })
      writeFileSync(join(run, "jev-requests.json"), JSON.stringify(jevCalls, null, 2))

      if (failNextJev) {
        failNextJev = false
        return new Response("upstream error", { status: 500 })
      }

      const msg = body.state.current_user_message ?? ""
      if (msg.includes("不要改")) {
        return Response.json({
          model: body.model,
          answers: {
            sanity: { score: 2.05, confidence: 0.95 },
            emotion: { choice: "frustrated", confidence: 0.87 },
            correcting: { noul: 0.98 },
            doubtful: { noul: 0.67 },
            sarcastic: { noul: 0.17 },
          },
        })
      }
      return Response.json({
        model: body.model,
        answers: {
          sanity: { score: 3.0, confidence: 1.0 },
          emotion: { choice: "calm", confidence: 1.0 },
          correcting: { noul: 0.05 },
          doubtful: { noul: 0.05 },
          sarcastic: { noul: 0.02 },
        },
      })
    },
  })

  type ChatCaptured = {
    model: string
    messages: { role: string; content: unknown }[]
  }
  const chatCalls: ChatCaptured[] = []
  let compactionCalls = 0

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
    usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  ) => {
    const result = {
      id: "verify-user-sanity",
      object: "chat.completion",
      created: 0,
      model,
      choices: [choice],
      usage,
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

  const providerServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 })
      }
      const body = (await request.json()) as ChatCaptured & { stream?: boolean }
      chatCalls.push({ model: body.model, messages: body.messages })
      writeFileSync(join(run, "chat-requests.json"), JSON.stringify(chatCalls, null, 2))

      if (body.model === "title-model") {
        const joined = JSON.stringify(body.messages)
        if (joined.includes("<template>") || joined.includes("handoff brief") || joined.includes("required summary template")) {
          compactionCalls += 1
          return respondChoice(
            body.model,
            {
              index: 0,
              message: {
                role: "assistant",
                content: "## Objective\n- Compacted objective\n## Work State\n- Active",
              },
              finish_reason: "stop",
            },
            body.stream,
          )
        }
        return respondChoice(
          body.model,
          { index: 0, message: { role: "assistant", content: "Title" }, finish_reason: "stop" },
          body.stream,
        )
      }

      const serialized = JSON.stringify(body.messages)
      const toolResults = body.messages.filter((m) => m.role === "tool")

      // Trigger one tool call on Turn 1 to verify Jev is NOT called twice within the same user turn.
      if (serialized.includes("TURN1_WITH_TOOL") && toolResults.length === 0) {
        return respondChoice(
          body.model,
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_glob_1",
                  type: "function",
                  function: { name: "glob", arguments: JSON.stringify({ pattern: "*" }) },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
          body.stream,
        )
      }

      // Trigger one tool call on Turn 3 (during Jev outage) to verify failed Jev is NOT retried on every tool step.
      if (serialized.includes("TURN3_FAIL_WITH_TOOL") && !serialized.includes("call_glob_3")) {
        return respondChoice(
          body.model,
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_glob_3",
                  type: "function",
                  function: { name: "glob", arguments: JSON.stringify({ pattern: "*.txt" }) },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
          body.stream,
        )
      }

      // Trigger high token usage + tool call on Turn 4 so OpenCode performs synchronous compaction mid-turn.
      if (serialized.includes("TURN4_COMPACT_TRIGGER") && !serialized.includes("<conversation-checkpoint>")) {
        return respondChoice(
          body.model,
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_glob_4",
                  type: "function",
                  function: { name: "glob", arguments: JSON.stringify({ pattern: "*.txt" }) },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
          body.stream,
          { prompt_tokens: 195000, completion_tokens: 1000, total_tokens: 196000 },
        )
      }

      return respondChoice(
        body.model,
        { index: 0, message: { role: "assistant", content: "ACK" }, finish_reason: "stop" },
        body.stream,
      )
    },
  })

  const project = join(run, "project")
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, "sample.txt"), "hello")

  const configPath = join(baseEnv.XDG_CONFIG_HOME, "opencode", "opencode.json")
  const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>
  config.compaction = {
    ...(config.compaction as Record<string, unknown>),
    background: false,
    model: "mock/title-model",
  }
  config.agents = {
    ...(config.agents as Record<string, unknown>),
    title: { model: "mock/title-model" },
    compaction: { model: "mock/title-model" },
    summary: { model: "mock/title-model" },
  }
  config.providers = {
    mock: {
      name: "Mock",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `${providerServer.url}v1`, apiKey: "test-key" },
      env: [],
      models: {
        "main-model": {
          name: "Main Model",
          limit: { context: 200000, output: 8192 },
          capabilities: { toolcall: true },
        },
        "title-model": {
          name: "Title Model",
          limit: { context: 32000, output: 1024 },
        },
      },
    },
  }
  writeFileSync(configPath, JSON.stringify(config, null, 2))

  const serverEnv = {
    ...baseEnv,
    OPENROUTER_API_KEY: "test-openrouter-key",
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

    const rpcStatus = async (sessionID: string) => {
      const res = await api<{ output: UserSanityStatus }>(
        "POST",
        `/api/rpc/user-sanity/status?location[directory]=${encodeURIComponent(project)}`,
        { input: { sessionID } },
      )
      return res.output
    }

    const createSession = async (body: Record<string, unknown>) =>
      (await api<{ data: { id: string } }>("POST", "/api/session", body)).data

    const runTurn = async (sessionID: string, text: string) => {
      const start = chatCalls.length
      await api("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { text })
      await api("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`)
      const turns = chatCalls.slice(start).filter((c) => c.model === "main-model")
      expect(turns.length).toBeGreaterThan(0)
      return turns.map((c) => ({
        system: JSON.stringify(c.messages.filter((m) => m.role === "system" || m.role === "developer")),
        users: c.messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)),
      }))
    }

    // Wait for user-sanity plugin to be active with both server and tui features.
    await api("GET", "/api/info")
    type PluginList = {
      data: { id: string; features: Record<string, boolean>; state: { status: string; error?: unknown } }[]
    }
    let userSanityPlugin: PluginList["data"][number] | undefined
    for (let i = 0; i < 100; i++) {
      const plugins = await api<PluginList>("GET", `/api/plugin?location[directory]=${encodeURIComponent(project)}`)
      writeFileSync(join(run, "plugins.json"), JSON.stringify(plugins, null, 2))
      userSanityPlugin = plugins.data.find((item) => item.id === "user-sanity")
      if (userSanityPlugin && userSanityPlugin.state.status !== "loading") break
      await Bun.sleep(100)
    }
    expect(userSanityPlugin, `user-sanity plugin not discovered; see ${run}/plugins.json`).toBeDefined()
    expect(userSanityPlugin?.state.status).toBe("active")
    expect(userSanityPlugin?.features).toMatchObject({ server: true, tui: true })

    // 1. Turn 1 with a tool call: 2 model steps in the same turn, but only 1 Jev call.
    const rootSession = await createSession({
      location: { directory: project },
      model: { providerID: "mock", id: "main-model" },
    })
    const turn1 = await runTurn(rootSession.id, "TURN1_WITH_TOOL 请帮我看下目录")
    expect(turn1.length).toBe(2)
    expect(jevCalls.length).toBe(1)
    expect(jevCalls[0]!.auth).toBe("Bearer test-openrouter-key")
    expect(jevCalls[0]!.body.state.user_profile).toBe(profileText)
    expect(jevCalls[0]!.body.state.current_user_message).toContain("TURN1_WITH_TOOL")
    for (const step of turn1) {
      // System prompt carries static <user-sanity-info> and <user-profile> only, never dynamic telemetry.
      expect(step.system).toContain("<user-sanity-info>")
      expect(step.system).toContain("<user-profile>")
      expect(step.system).toContain(JSON.stringify(profileText).slice(1, -1))
      expect(step.system).not.toContain("</user-sanity>")
      expect(step.system).not.toContain('sanity=\\"3.00/4.00\\"')
      // Dynamic <user-sanity> lives on the user message.
      expect(step.users.at(-1)).toContain("<user-sanity>")
      expect(step.users.at(-1)).toContain('sanity=\\"3.00/4.00\\"')
    }
    // Tool loop preserves exact byte-for-byte prefix on both system and user message.
    expect(turn1[1]!.system).toBe(turn1[0]!.system)
    expect(turn1[1]!.users[0]).toBe(turn1[0]!.users[0])

    const status1 = await rpcStatus(rootSession.id)
    expect(status1.snapshot?.sanity).toBe(3)
    expect(status1.snapshot?.trajectory).toEqual([3])
    expect(status1.snapshot?.profileLoaded).toBe(true)

    // 2. Turn 2: sliding window includes Turn 1, trajectory appends [3, 2.05], and full prefix stays byte-identical.
    const turn2 = await runTurn(rootSession.id, "不要改 docker-compose.yml，只改 config.yaml")
    expect(jevCalls.length).toBe(2)
    expect(jevCalls[1]!.body.state.recent_conversation?.length).toBeGreaterThanOrEqual(2)
    expect(turn2[0]!.system).toBe(turn1[0]!.system)
    expect(turn2[0]!.users[0]).toBe(turn1[0]!.users[0])
    expect(turn2[0]!.users.at(-1)).toContain('sanity=\\"2.05/4.00\\"')
    expect(turn2[0]!.users.at(-1)).toContain("<trajectory>3.00 -> 2.05</trajectory>")
    const status2 = await rpcStatus(rootSession.id)
    expect(status2.snapshot?.sanity).toBe(2.05)
    expect(status2.snapshot?.emotion).toBe("frustrated")
    expect(status2.snapshot?.trajectory).toEqual([3, 2.05])

    // 3. Child subagent session: Jev is NOT called and neither <user-sanity> nor <user-profile> is injected.
    const childSession = await createSession({
      location: { directory: project },
      parentID: rootSession.id,
      model: { providerID: "mock", id: "main-model" },
    })
    const childTurn = await runTurn(childSession.id, "subagent task")
    // Child completion wakes parent with <background-result>; wait for parent to settle and verify no extra Jev call.
    await api("POST", `/api/experimental/session/${encodeURIComponent(rootSession.id)}/wait`)
    expect(jevCalls.length).toBe(2)
    expect(childTurn[0]!.system).not.toContain("<user-sanity>")
    expect(childTurn[0]!.system).not.toContain("<user-sanity-info>")
    expect(childTurn[0]!.system).not.toContain("<user-profile>")
    expect(childTurn[0]!.users.at(-1)).not.toContain("<user-sanity>")

    // 4. Fail-safe: when Jev returns HTTP 500, turn still succeeds, tool loop does NOT retry failed Jev on step 2,
    //    prefix stays intact, and new user message has no stale telemetry.
    failNextJev = true
    const turn3 = await runTurn(rootSession.id, "TURN3_FAIL_WITH_TOOL Third turn during Jev outage")
    expect(turn3.length).toBe(2)
    expect(jevCalls.length).toBe(3)
    expect(turn3.at(-1)!.system).toBe(turn1[0]!.system)
    expect(turn3.at(-1)!.users[0]).toBe(turn1[0]!.users[0])
    expect(turn3.at(-1)!.users.at(-1)).not.toContain("<user-sanity>")

    // 4.5. Compaction isolation: synchronous compaction and its <conversation-checkpoint> must NOT trigger Jev or receive <user-sanity>.
    const turn4 = await runTurn(rootSession.id, "TURN4_COMPACT_TRIGGER 请触发压缩")
    expect(compactionCalls).toBe(1)
    expect(turn4.length).toBe(2)
    // Only Turn 4's real human message triggers Jev (call #4); neither compaction nor checkpoint continuation triggers another call.
    expect(jevCalls.length).toBe(4)
    expect(jevCalls[3]!.body.state.current_user_message).toContain("TURN4_COMPACT_TRIGGER")
    const resumedUsers = turn4[1]!.users
    const checkpointUser = resumedUsers.find((u) => u.includes("<conversation-checkpoint>"))
    expect(checkpointUser).toBeDefined()
    expect(checkpointUser).not.toContain("<user-sanity>")

    // Turn 5 after compaction: only the real user turn triggers Jev, and checkpoint is excluded from recent_conversation.
    const turn5 = await runTurn(rootSession.id, "Turn 5 after compaction")
    expect(jevCalls.length).toBe(5)
    expect(jevCalls[4]!.body.state.current_user_message).toBe("Turn 5 after compaction")
    expect(JSON.stringify(jevCalls[4]!.body.state.recent_conversation ?? [])).not.toContain("<conversation-checkpoint>")
    const turn5Checkpoint = turn5[0]!.users.find((u) => u.includes("<conversation-checkpoint>"))
    expect(turn5Checkpoint).toBeDefined()
    expect(turn5Checkpoint).not.toContain("<user-sanity>")
    expect(turn5[0]!.users.at(-1)).toContain("<user-sanity>")

    // 5. TUI sidebar slot formatting and RPC event wiring.
    const solidMock = {
      createSignal: <T>(initial: T) => {
        let value = initial
        const get = () => value
        const set = (next: T | ((prev: T) => T)) => {
          value = typeof next === "function" ? (next as (prev: T) => T)(value) : next
          return value
        }
        return [get, set] as const
      },
      createEffect: (fn: () => void) => fn(),
      Show: (props: { when: unknown; children: unknown }) => props.when,
    }
    mock.module("react/jsx-dev-runtime", () => ({
      jsxDEV: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
      Fragment: Symbol("Fragment"),
    }))
    mock.module("solid-js", () => solidMock)
    mock.module("@opencode/plugin/tui", () => ({
      Plugin: { define: <T>(def: T) => def },
    }))
    const tuiMod = await import("../plugins/user-sanity/tui.tsx")
    const display = tuiMod.formatSidebarDisplay(status2.snapshot as UserSanitySnapshot)
    expect(display.header).toBe("User Sanity (profile)")
    expect(display.meterLine).toBe("█████░░░░░ 2.05/4.00 ↓ (95%)")
    expect(display.signalsLine).toBe("frustrated 87% · corr 98% · doubt 67% · sarc 17%")
    expect(display.trajectoryLine).toBe("3.0 → 2.0")

    let registeredSlot: { append?: string; render?: (arg: { sessionID: string }) => unknown } | undefined
    let listener: ((ev: { details: { type: string; location?: { directory: string }; data: unknown } }) => void) | undefined
    const invalidated: string[] = []
    const cleanup = tuiMod.default.setup({
      location: { directory: project },
      theme: { text: { strong: "#fff", base: "#ddd", muted: "#888" } },
      ui: {
        slot: (opts: { append?: string; render?: (arg: { sessionID: string }) => unknown }) => {
          registeredSlot = opts
          return () => {}
        },
      },
      data: {
        location: { default: () => ({ directory: project }) },
        listen: (fn: typeof listener) => {
          listener = fn
          return () => {}
        },
        session: {
          root: (id: string) => id,
          get: () => undefined,
          invalidate: (id: string) => invalidated.push(id),
        },
      },
      client: {
        rpc: () => ({
          status: (input: { sessionID: string }) => rpcStatus(input.sessionID),
        }),
      },
    } as never)

    expect(registeredSlot?.append).toBe("sidebar.content")
    expect(listener).toBeDefined()
    // Malformed metadata snapshot is rejected instead of crashing formatSidebarDisplay.
    expect(tuiMod.readMetadataSnapshot({ metadata: { userSanity: { sanity: 2, emotion: "calm", signals: {} } } })).toBeNull()
    expect(tuiMod.readMetadataSnapshot({ metadata: { userSanity: status2.snapshot } })).toEqual(status2.snapshot)

    // Cross-directory updated event (e.g. after session.move to a worktree) is still accepted by sessionID.
    listener!({
      details: {
        type: "rpc.user-sanity.updated",
        location: { directory: "/other/worktree" },
        data: status2,
      },
    })
    expect(invalidated).toEqual([rootSession.id])

    // Stale updated event with an older updatedAt must not overwrite a newer snapshot.
    const olderStatus = {
      sessionID: rootSession.id,
      snapshot: { ...(status2.snapshot as UserSanitySnapshot), sanity: 0.5, updatedAt: (status2.snapshot as UserSanitySnapshot).updatedAt - 10_000 },
    }
    listener!({
      details: {
        type: "rpc.user-sanity.updated",
        location: { directory: project },
        data: olderStatus,
      },
    })
    const rendered = registeredSlot!.render!({ sessionID: rootSession.id }) as { props?: { when?: UserSanitySnapshot } }
    expect(rendered?.props?.when?.sanity).toBe(2.05)

    if (typeof cleanup === "function") cleanup()
  } finally {
    serverProc.kill()
    await serverProc.exited
    writeFileSync(join(run, "server.stdout.log"), await restStdout)
    writeFileSync(join(run, "server.stderr.log"), await serverStderr)
    providerServer.stop(true)
    jevServer.stop(true)
  }
}, 120_000)
