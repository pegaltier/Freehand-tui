import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createTestApp } from "tui"

const tmp = mkdtempSync(join(tmpdir(), "fh-"))
process.env.FREEHAND_HOME = join(tmp, "home")

const { costOf, meterLine, emptyTotals, addUsage } = await import("../src/meter.ts")
const { Transcript, repair } = await import("../src/transcript.ts")
const { runBash, clip } = await import("../src/bash.ts")
const { rowsFor, classify, closest } = await import("../src/viewmodel.ts")
const { expandCommand, frontmatter } = await import("../src/context.ts")
const { markdownToHtml } = await import("../src/export.ts")
const { main } = await import("../src/cli.ts")
const { credentialFor } = await import("../src/config.ts")
const { createProvider } = await import("../src/providers.ts")
const { toAnthropicMessages, toChatMessages } = await import("../src/providers.ts")
const { Session } = await import("../src/session.ts")
const { Ui } = await import("../src/ui.ts")

test("cost and meter", () => {
  assert.equal(costOf("gpt-5", { input: 1_000_000, cached: 0, output: 0 }), 1.25)
  const t = addUsage(emptyTotals(), { input: 2000, cached: 1000, output: 100 }, "gpt-5", 5000)
  assert.match(meterLine(t), /turn 1 .*50% cached.*elapsed 5s/)
})

test("transcript picks up edits made on disk", () => {
  const file = join(tmp, "t.json")
  const t = new Transcript(file)
  t.append({ role: "user", content: "a" }, { role: "user", content: "b" })
  t.save()
  assert.equal(t.reload(), null)
  writeFileSync(file, JSON.stringify([{ role: "user", content: "only" }]))
  assert.ok(t.reload())
  assert.equal(t.messages.length, 1)
  writeFileSync(file, "{broken")
  assert.equal(t.reload(), null)
  assert.equal(t.messages.length, 1)
})

test("repair drops unanswered calls", () => {
  const out = repair([
    { role: "assistant", text: "", calls: [{ id: "1", name: "bash", args: {} }] },
    { role: "tool", callId: "zzz", output: "orphan" },
  ])
  assert.equal(out.length, 0)
})

test("anthropic merges tool results into one user turn", () => {
  const out = toAnthropicMessages([
    { role: "assistant", text: "", calls: [{ id: "a", name: "bash", args: { command: "x" } }] },
    { role: "tool", callId: "a", output: "ok" },
    { role: "user", content: "next" },
  ]) as { role: string; content: { type: string }[] }[]
  assert.equal(out.length, 2)
  assert.equal(out[1]!.content[0]!.type, "tool_result")
  assert.equal((toChatMessages("s", []) as unknown[]).length, 1)
})

test("openrouter and copilot credentials and providers", () => {
  const env = { GH_TOKEN: "gh", OPENROUTER_API_KEY: "or" }
  assert.deepEqual(credentialFor("copilot", {}, env), { provider: "copilot", source: "env", key: "gh", envName: "GH_TOKEN" })
  assert.equal(credentialFor("openrouter", {}, env).key, "or")
  assert.equal(createProvider("copilot", credentialFor("copilot", {}, env)).name, "copilot")
  assert.equal(createProvider("openrouter", credentialFor("openrouter", {}, env)).name, "openrouter")
})

test("provider reads non-iterable response streams across chunk boundaries", async (t) => {
  const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hé"}}]}\r\n\r\ndata: [DONE]\r\n\r\n')
  const unicode = bytes.indexOf(0xc3)
  const cr = bytes.indexOf(0x0d)
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, unicode + 1))
      controller.enqueue(bytes.slice(unicode + 1, cr + 1))
      controller.enqueue(bytes.slice(cr + 1))
    },
    cancel() { cancelled = true },
  })
  Object.defineProperty(stream, Symbol.asyncIterator, { value: undefined })
  t.mock.method(globalThis, "fetch", async () => new Response(stream))
  const provider = createProvider("openai-chat", { provider: "openai-chat", source: "env", key: "key" }, { apiBase: "https://example.test" })
  const deltas: string[] = []
  const reply = await provider.complete({ model: "model", system: "system", messages: [], onText: (delta) => deltas.push(delta) })
  assert.equal(reply.text, "hé")
  assert.deepEqual(deltas, ["hé"])
  assert.equal(cancelled, true)
  assert.equal(stream.locked, false)
})

test("provider reports a missing streaming response body", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }))
  const provider = createProvider("openai-chat", { provider: "openai-chat", source: "env", key: "key" }, { apiBase: "https://example.test" })
  await assert.rejects(provider.complete({ model: "model", system: "system", messages: [] }), /Streaming response has no body/)
})

test("copilot exchanges and refreshes credentials for models and chat", async (t) => {
  const requests: { url: string; authorization: string | null }[] = []
  let exchanges = 0
  let chats = 0
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const authorization = new Headers(init?.headers).get("authorization")
    requests.push({ url, authorization })
    if (url === "https://api.github.com/copilot_internal/v2/token") {
      return Response.json({ token: `session-${++exchanges}`, expires_at: Date.now() / 1000 + 3600 })
    }
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "model" }] })
    if (chats++ === 0) return new Response("expired", { status: 401 })
    return new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n')
  })
  const provider = createProvider("copilot", { provider: "copilot", source: "env", key: "github-key" }, { apiBase: "https://example.test" })
  assert.deepEqual(await provider.models!(), ["model"])
  const reply = await provider.complete({ model: "model", system: "system", messages: [] })
  assert.equal(reply.text, "hello")
  assert.deepEqual(requests.map((r) => r.authorization), [
    "token github-key", "Bearer session-1", "Bearer session-1", "token github-key", "Bearer session-2",
  ])
  assert.equal(exchanges, 2)
  now += 3_600_000
  assert.deepEqual(await provider.models!(), ["model"])
  assert.equal(exchanges, 3)
  assert.equal(requests.at(-1)?.authorization, "Bearer session-3")
})

test("copilot uses the account endpoint directly for fine-grained tokens", async (t) => {
  const requests: { url: string; authorization: string | null }[] = []
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    requests.push({ url, authorization: new Headers(init?.headers).get("authorization") })
    if (url === "https://api.github.com/copilot_internal/user") {
      return Response.json({ endpoints: { api: "https://api.individual.githubcopilot.com" } })
    }
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "model" }] })
    return new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n')
  })
  const provider = createProvider("copilot", { provider: "copilot", source: "env", key: "github_pat_test" })
  assert.deepEqual(await provider.models!(), ["model"])
  assert.equal((await provider.complete({ model: "model", system: "system", messages: [] })).text, "hello")
  assert.deepEqual(requests, [
    { url: "https://api.github.com/copilot_internal/user", authorization: "token github_pat_test" },
    { url: "https://api.individual.githubcopilot.com/models", authorization: "Bearer github_pat_test" },
    { url: "https://api.individual.githubcopilot.com/chat/completions", authorization: "Bearer github_pat_test" },
  ])
})

test("copilot rejects untrusted account endpoints and reports access errors", async (t) => {
  let calls = 0
  t.mock.method(globalThis, "fetch", async () => {
    calls++
    return calls === 1
      ? Response.json({ endpoints: { api: "https://githubcopilot.com.attacker.test" } })
      : new Response("", { status: 404 })
  })
  const provider = createProvider("copilot", { provider: "copilot", source: "env", key: "github_pat_test" })
  await assert.rejects(provider.models!(), /untrusted API endpoint/)
  await assert.rejects(provider.models!(), /404.*Copilot Requests permission/)
  assert.equal(calls, 2)
})

test("copilot surfaces token exchange failures and rejects invalid responses", async (t) => {
  let calls = 0
  t.mock.method(globalThis, "fetch", async () => {
    calls++
    return calls === 1 ? new Response("", { status: 403 }) : Response.json({ token: "bad" })
  })
  const provider = createProvider("copilot", { provider: "copilot", source: "env", key: "github-key" })
  await assert.rejects(provider.models!(), /Copilot token exchange failed: 403/)
  await assert.rejects(provider.models!(), /invalid or expired token/)
  assert.equal(calls, 2)
})

test("bash runs, times out, detaches", async () => {
  const ok = await runBash({ command: "echo hi; exit 3", cwd: tmp })
  assert.match(ok.output, /hi[\s\S]*\[exit 3\]/)
  const slow = await runBash({ command: "sleep 5", cwd: tmp, timeout: 0.3 })
  assert.ok(slow.timedOut)
  const bg = await runBash({ command: "sleep 0.1", cwd: tmp, detach: true, logDir: tmp })
  assert.ok(bg.detached?.pid)
  assert.match(clip("x".repeat(100), 20), /characters cut/)
})

test("view model folds commands into one line", () => {
  const cmd = (command: string, exitCode: number) => ({ t: "command" as const, at: 0, command, output: "boom", exitCode, ms: 10 })
  const rows = rowsFor([cmd("cat a", 0), cmd("ls", 0), cmd("make", 2)], { expanded: false, width: 80, showThinking: false })
  assert.equal(rows[0]!.text, "⏺ Read 2 files, ran 1 shell command")
  assert.ok(rows.some((r) => r.role === "fail"))
  assert.equal(classify("git diff"), "read")
  assert.equal(closest("modle", ["model", "mcp"]), "model")
})

test("submitted prompt and animated progress appear while the snapshot is pending", async () => {
  const work = mkdtempSync(join(tmp, "ui-"))
  writeFileSync(join(work, "file.txt"), "before")
  const session = Session.create({ cwd: work, provider: "openai-chat", model: "test" })
  const snapshot = session.snapshots.takeAsync.bind(session.snapshots)
  let releaseSnapshot!: () => void
  const gate = new Promise<void>((resolve) => { releaseSnapshot = resolve })
  session.snapshots.takeAsync = async () => {
    await gate
    return snapshot()
  }
  let finishReply!: () => void
  let started!: () => void
  const providerStarted = new Promise<void>((resolve) => { started = resolve })
  const replyGate = new Promise<void>((resolve) => { finishReply = resolve })
  const ui = new Ui({
    session,
    makeProvider: () => ({
      name: "openai-chat",
      complete: async () => {
        started()
        await replyGate
        return { text: "Done", calls: [], usage: { input: 0, cached: 0, output: 0 } }
      },
    }),
  })
  const app = createTestApp({ view: (frame) => ui["view"](frame), keys: (key, frame) => ui["keys"](key, frame), theme: ui.theme, columns: 80, rows: 15 })
  ui["redrawFn"] = () => app.frame.redraw()
  app.type("Please check the file")
  app.press("enter")
  app.settle()
  const prompt = app.find("› Please check the file")
  assert.ok(prompt)
  assert.equal(app.cell(prompt.x, prompt.y).fg, 4)
  assert.ok(app.find("Thinking…"))
  const statusBefore = app.screen().find((line) => line.includes("Thinking…"))
  app.advance(250)
  ui["redrawFn"]()
  app.settle()
  assert.notEqual(app.screen().find((line) => line.includes("Thinking…")), statusBefore)
  assert.equal(session.events.length, 0)

  releaseSnapshot()
  await providerStarted
  app.settle()
  assert.equal(app.screen().filter((line) => line.includes("Please check the file")).length, 1)
  assert.ok(session.turns()[0]?.event.snapshot)
  finishReply()
  await new Promise<void>((resolve) => setImmediate(resolve))
  app.settle()
  assert.equal(ui.busy, false)
  assert.ok(app.find("Done"))
  assert.equal(app.find("Thinking…"), null)
})

test("user commands and export", () => {
  const { data, body } = frontmatter("---\ndescription: Fix it\n---\nFix $ARGUMENTS now")
  assert.equal(data.description, "Fix it")
  assert.equal(expandCommand({ name: "fix", description: "", body: body.trim() }, "42"), "Fix 42 now")
  assert.match(markdownToHtml("# T\n\n`a<b`"), /<h1>T<\/h1>[\s\S]*<code>a&lt;b<\/code>/)
})

test("headless run end to end against a fake OpenAI server", async () => {
  let call = 0
  const bodies: any[] = []
  const server = createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      bodies.push(JSON.parse(raw))
      res.setHeader("content-type", "text/event-stream")
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`)
      if (call++ === 0) {
        send({ type: "response.output_item.done", item: { type: "function_call", call_id: "c1", name: "bash", arguments: JSON.stringify({ command: "echo hello > out.txt && echo done" }) } })
        send({ type: "response.completed", response: { usage: { input_tokens: 100, output_tokens: 10 } } })
      } else {
        send({ type: "response.output_text.delta", delta: "Wrote out.txt" })
        send({ type: "response.completed", response: { usage: { input_tokens: 150, output_tokens: 5, input_tokens_details: { cached_tokens: 100 } } } })
      }
      res.end()
    })
  })
  await new Promise<void>((r) => server.listen(0, r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const work = mkdtempSync(join(tmp, "work-"))
  process.chdir(work)
  process.env.OPENAI_API_KEY = "k"
  const lines: string[] = []
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((s: string) => (lines.push(String(s)), true)) as typeof process.stdout.write
  let code: number
  try {
    code = await main(["-p", "make a file", "--api-base", base, "--provider", "openai"])
  } finally {
    process.stdout.write = write
  }
  server.close()
  assert.equal(code, 0)
  assert.equal(readFileSync(join(work, "out.txt"), "utf8").trim(), "hello")
  assert.match(lines.join(""), /Wrote out\.txt/)
})
