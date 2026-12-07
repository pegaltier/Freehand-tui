import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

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
