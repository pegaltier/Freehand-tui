import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { paths, writeJson, type ProviderName } from "./config.ts"
import { emptyTotals, type Totals } from "./meter.ts"
import { Snapshots } from "./snapshots.ts"
import { Transcript } from "./transcript.ts"

export type Event =
  | { t: "turn"; at: number; text: string; images: string[]; snapshot: string | null; transcriptLen: number }
  | { t: "assistant"; at: number; text: string }
  | { t: "thinking"; at: number; text: string }
  | {
      t: "command"
      at: number
      command: string
      output: string
      exitCode: number | null
      ms: number
      detached?: boolean
    }
  | { t: "context"; at: number; before: number; after: number }
  | { t: "meter"; at: number; line: string }
  | { t: "note"; at: number; text: string }

export interface Meta {
  id: string
  title: string
  cwd: string
  created: number
  updated: number
  provider: ProviderName
  model: string
  effort?: "low" | "medium" | "high"
  totals: Totals
  firstSent: boolean
  trusted: boolean
}

export function newId(): string {
  const d = new Date()
  const stamp = d.toISOString().replace(/[-:T]/g, "").slice(0, 14)
  return `${stamp}-${randomBytes(3).toString("hex")}`
}

export class Session {
  readonly dir: string
  meta: Meta
  transcript: Transcript
  events: Event[] = []
  snapshots: Snapshots

  private constructor(dir: string, meta: Meta) {
    this.dir = dir
    this.meta = meta
    this.transcript = new Transcript(join(dir, "transcript.json"))
    this.snapshots = new Snapshots(meta.id, meta.cwd)
    const file = join(dir, "events.jsonl")
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line) continue
        try {
          this.events.push(JSON.parse(line) as Event)
        } catch {}
      }
    }
  }

  static create(init: { cwd: string; provider: ProviderName; model: string; effort?: Meta["effort"]; trusted?: boolean }): Session {
    const id = newId()
    const dir = join(paths.sessions(), id)
    mkdirSync(join(dir, "images"), { recursive: true })
    const now = Date.now()
    const meta: Meta = {
      id,
      title: "",
      cwd: resolve(init.cwd),
      created: now,
      updated: now,
      provider: init.provider,
      model: init.model,
      effort: init.effort,
      totals: emptyTotals(),
      firstSent: false,
      trusted: init.trusted ?? true,
    }
    const s = new Session(dir, meta)
    s.saveMeta()
    s.transcript.save()
    return s
  }

  static load(id: string): Session {
    const dir = join(paths.sessions(), id)
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Meta
    return new Session(dir, meta)
  }

  static ids(): string[] {
    try {
      return readdirSync(paths.sessions()).filter((d) => existsSync(join(paths.sessions(), d, "meta.json")))
    } catch {
      return []
    }
  }

  static list(cwd?: string): Meta[] {
    const out: Meta[] = []
    for (const id of Session.ids()) {
      try {
        const meta = JSON.parse(readFileSync(join(paths.sessions(), id, "meta.json"), "utf8")) as Meta
        if (!cwd || meta.cwd === resolve(cwd)) out.push(meta)
      } catch {}
    }
    return out.sort((a, b) => b.updated - a.updated)
  }

  /** Accepts a full id or a unique prefix. */
  static resolve(idOrPrefix: string): string {
    const ids = Session.ids()
    if (ids.includes(idOrPrefix)) return idOrPrefix
    const hits = ids.filter((i) => i.startsWith(idOrPrefix))
    if (hits.length === 1) return hits[0]!
    throw new Error(hits.length ? `ambiguous session id: ${idOrPrefix}` : `no such session: ${idOrPrefix}`)
  }

  static latest(cwd: string): Session | null {
    const meta = Session.list(cwd)[0]
    return meta ? Session.load(meta.id) : null
  }

  saveMeta(): void {
    this.meta.updated = Date.now()
    writeJson(join(this.dir, "meta.json"), this.meta)
  }

  log(event: Event): void {
    this.events.push(event)
    appendFileSync(join(this.dir, "events.jsonl"), JSON.stringify(event) + "\n")
  }

  private rewriteEvents(): void {
    writeFileSync(join(this.dir, "events.jsonl"), this.events.map((e) => JSON.stringify(e)).join("\n") + (this.events.length ? "\n" : ""))
  }

  rename(title: string): void {
    this.meta.title = title.trim()
    this.saveMeta()
  }

  /** The user's messages, oldest first, with where in the event log each begins. */
  turns(): { index: number; event: Extract<Event, { t: "turn" }> }[] {
    const out: { index: number; event: Extract<Event, { t: "turn" }> }[] = []
    this.events.forEach((event, index) => {
      if (event.t === "turn") out.push({ index, event })
    })
    return out
  }

  /** Puts files, context and conversation back to before the given turn event. */
  rewind(eventIndex: number): { restored: string[]; text: string } {
    const event = this.events[eventIndex]
    if (!event || event.t !== "turn") throw new Error("not a turn")
    const restored = event.snapshot ? this.snapshots.restore(event.snapshot) : []
    this.transcript.messages = this.transcript.messages.slice(0, event.transcriptLen)
    this.transcript.save()
    this.events = this.events.slice(0, eventIndex)
    this.rewriteEvents()
    this.saveMeta()
    return { restored, text: event.text }
  }

  /** A copy that continues on its own; this one stays as it was. */
  fork(): Session { // scriptc-allow SC6107
    const id = newId()
    const dir = join(paths.sessions(), id)
    cpSync(this.dir, dir, { recursive: true })
    const meta: Meta = { ...this.meta, id, title: this.meta.title ? `${this.meta.title} (fork)` : "", created: Date.now() }
    const copy = new Session(dir, meta)
    copy.transcript = new Transcript(join(dir, "transcript.json"))
    copy.saveMeta()
    return copy
  }

  /** Drops a session that never saw a message, so starting and quitting leaves nothing behind. */
  discardIfEmpty(): boolean {
    if (this.events.length) return false
    rmSync(this.dir, { recursive: true, force: true })
    rmSync(join(paths.snapshots(), this.meta.id), { recursive: true, force: true })
    return true
  }

  remove(): string {
    const target = join(paths.trash(), this.meta.id)
    mkdirSync(paths.trash(), { recursive: true })
    rmSync(target, { recursive: true, force: true })
    renameSync(this.dir, target)
    rmSync(join(paths.snapshots(), this.meta.id), { recursive: true, force: true })
    return target
  }

  imagePath(ext = "png"): string {
    return join(this.dir, "images", `${Date.now()}-${randomBytes(2).toString("hex")}.${ext}`)
  }
}

export function titleFrom(text: string): string {
  const line = text.trim().split("\n")[0] ?? ""
  return line.length > 60 ? `${line.slice(0, 57)}…` : line
}
