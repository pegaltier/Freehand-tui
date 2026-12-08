import { copyFileSync, existsSync } from "node:fs"
import { extname, join, resolve } from "node:path"
import { runBash } from "./bash.ts"
import { loadConfig, type Config } from "./config.ts"
import { environmentBlock } from "./context.ts"
import { addUsage, contextWindow, meterLine } from "./meter.ts"
import { systemPrompt } from "./prompt.ts"
import type { Provider, Reply } from "./providers.ts"
import { titleFrom, type Event, type Session } from "./session.ts"
import { repair, type Message, type ToolCall, type UserPart } from "./transcript.ts"

export interface Hooks {
  onEvent?: (event: Event) => void
  onText?: (delta: string) => void
  onThinking?: (delta: string) => void
  onCommandStart?: (call: ToolCall) => void
  onCommandOutput?: (chunk: string) => void
  onStep?: () => void
}

export interface RunOptions {
  images?: string[]
  signal?: AbortSignal
  hooks?: Hooks
}

export class Agent {
  readonly session: Session
  provider: Provider
  config: Config
  private queued: string[] = []

  constructor(session: Session, provider: Provider, config: Config = loadConfig()) {
    this.session = session
    this.provider = provider
    this.config = config
  }

  /** A message sent while the model works: it is delivered at the model's next step. */
  queue(text: string): void {
    this.queued.push(text)
  }

  /** Takes back the last queued message before the model has read it. */
  unqueue(): string | undefined {
    return this.queued.pop()
  }

  get queuedCount(): number {
    return this.queued.length
  }

  private emit(hooks: Hooks | undefined, event: Event): void {
    this.session.log(event)
    hooks?.onEvent?.(event)
  }

  private userParts(text: string, images: string[]): UserPart[] {
    const parts: UserPart[] = []
    if (!this.session.meta.firstSent) {
      parts.push({ type: "text", text: environmentBlock(this.session.meta.cwd, { trusted: this.session.meta.trusted }) })
    }
    parts.push({ type: "text", text })
    for (const img of images) {
      const src = resolve(this.session.meta.cwd, img)
      if (!existsSync(src)) continue
      const dest = this.session.imagePath(extname(src).slice(1) || "png")
      copyFileSync(src, dest)
      parts.push({ type: "image", path: dest })
    }
    return parts
  }

  /** Runs one task: loops until the model replies without calling a tool. Returns that final reply. */
  async run(text: string, opts: RunOptions = {}): Promise<string> {
    const { session } = this
    const { hooks, signal } = opts
    const images = opts.images ?? []
    const snapshot = await session.snapshots.takeAsync()

    this.emit(hooks, {
      t: "turn",
      at: Date.now(),
      text,
      images,
      snapshot,
      transcriptLen: session.transcript.messages.length,
    })
    if (!session.meta.title) session.meta.title = titleFrom(text)
    session.transcript.append({ role: "user", content: this.userParts(text, images) })
    session.meta.firstSent = true
    session.transcript.save()
    session.saveMeta()

    let final = ""
    while (true) {
      const edit = session.transcript.reload()
      if (edit) this.emit(hooks, { t: "context", at: Date.now(), before: edit.before, after: edit.after })
      await this.compactIfNeeded(signal)

      const stepStart = Date.now()
      let partial = ""
      let reply: Reply
      try {
        reply = await this.provider.complete({
          model: session.meta.model,
          system: systemPrompt(session.transcript.path),
          messages: repair(session.transcript.messages),
          effort: session.meta.effort,
          signal,
          onText: (d) => {
            partial += d
            hooks?.onText?.(d)
          },
          onThinking: hooks?.onThinking,
        })
      } catch (e) {
        if (signal?.aborted) {
          // the model keeps what it had written
          if (partial) {
            session.transcript.append({ role: "assistant", text: partial, calls: [] })
            this.emit(hooks, { t: "assistant", at: Date.now(), text: partial })
          }
          this.emit(hooks, { t: "note", at: Date.now(), text: "Interrupted." })
          session.transcript.save()
          session.saveMeta()
          return partial
        }
        session.transcript.save()
        throw e
      }

      const calls = reply.calls.filter((c) => c.name === "bash")
      session.transcript.append({ role: "assistant", text: reply.text, calls })
      if (reply.text) this.emit(hooks, { t: "assistant", at: Date.now(), text: reply.text })

      // Every call needs an answer, even when the others were interrupted.
      const results: Message[] = []
      for (const call of reply.calls) {
        if (call.name !== "bash") continue
        if (signal?.aborted) {
          results.push({ role: "tool", callId: call.id, output: "[interrupted before running]" })
          continue
        }
        hooks?.onCommandStart?.(call)
        const r = await runBash({
          command: call.args.command ?? "",
          cwd: session.meta.cwd,
          timeout: call.args.timeout ?? this.config.bash_default_timeout,
          detach: call.args.detach,
          signal,
          logDir: join(session.dir, "jobs"),
          env: { FREEHAND_SESSION: session.meta.id, FREEHAND_TRANSCRIPT: session.transcript.path },
          onOutput: hooks?.onCommandOutput,
        })
        this.emit(hooks, {
          t: "command",
          at: Date.now(),
          command: call.args.command ?? "",
          output: r.output,
          exitCode: r.exitCode,
          ms: r.durationMs,
          detached: !!r.detached,
        })
        results.push({ role: "tool", callId: call.id, output: r.output })
      }

      session.meta.totals = addUsage(
        session.meta.totals,
        reply.usage,
        session.meta.model,
        Date.now() - stepStart,
        this.config.prices,
      )
      const line = meterLine(session.meta.totals)
      this.emit(hooks, { t: "meter", at: Date.now(), line })
      hooks?.onStep?.()

      if (results.length) {
        const last = results[results.length - 1]
        if (last && last.role === "tool") last.output = `${last.output}\n${line}`
        session.transcript.append(...results)
      }

      if (calls.length === 0) {
        final = reply.text
        session.transcript.save()
        session.saveMeta()
        break
      }
      if (signal?.aborted) {
        this.emit(hooks, { t: "note", at: Date.now(), text: "Interrupted." })
        session.transcript.save()
        session.saveMeta()
        break
      }
      const queued = this.queued.splice(0)
      for (const q of queued) {
        session.transcript.append({ role: "user", content: q })
        this.emit(hooks, {
          t: "turn",
          at: Date.now(),
          text: q,
          images: [],
          snapshot: await session.snapshots.takeAsync(),
          transcriptLen: session.transcript.messages.length - 1,
        })
      }
      session.transcript.save()
      session.saveMeta()
    }
    return final
  }

  /** Optional and off by default: summarizes old messages once the context passes a threshold. */
  private async compactIfNeeded(signal?: AbortSignal): Promise<void> {
    const c = this.config.compaction
    if (!c?.enabled) return
    const { session } = this
    const limit = (c.threshold ?? 0.8) * contextWindow(session.meta.model)
    if (session.meta.totals.context < limit) return
    const keep = c.keep_recent ?? 6
    const msgs = session.transcript.messages
    let cut = Math.max(0, msgs.length - keep)
    while (cut < msgs.length && msgs[cut]?.role === "tool") cut++
    if (cut <= 1) return
    const old = msgs.slice(0, cut)
    const reply = await this.provider.complete({
      model: session.meta.model,
      system: "Summarize the conversation so far so work can continue from the summary alone: the task, what was done, files touched, open problems, next steps. Reply with the summary only.",
      messages: [...repair(old), { role: "user", content: "Write the summary now." }],
      signal,
    })
    const summary: Message = { role: "user", content: `[summary of earlier work]\n${reply.text}` }
    session.transcript.messages = [summary, ...msgs.slice(cut)]
    session.transcript.save()
    this.session.log({ t: "note", at: Date.now(), text: `Compacted ${cut} messages.` })
  }
}
