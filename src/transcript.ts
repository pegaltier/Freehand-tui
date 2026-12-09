import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export type UserPart = { type: "text"; text: string } | { type: "image"; path: string }

export interface ToolCall {
  id: string
  name: string
  args: { command?: string; timeout?: number; detach?: boolean }
}

export type Message =
  | { role: "user"; content: string | UserPart[] }
  | { role: "assistant"; text: string; calls: ToolCall[] }
  | { role: "tool"; callId: string; output: string }

export function partsOf(content: string | UserPart[]): UserPart[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : content
}

export function textOf(message: Message): string {
  if (message.role === "user") {
    return partsOf(message.content)
      .map((p) => (p.type === "text" ? p.text : "[image]"))
      .join("\n")
  }
  if (message.role === "assistant") return message.text
  return message.output
}

export function approxTokens(messages: Message[]): number {
  let chars = 0
  for (const m of messages) {
    chars += textOf(m).length
    if (m.role === "assistant") chars += JSON.stringify(m.calls).length
  }
  return Math.ceil(chars / 4)
}

/**
 * The model's editable context: a JSON array on disk. The framework writes it after every turn and
 * re-reads it before every request, so whatever the model left in the file is what is sent next.
 */
export class Transcript {
  readonly path: string
  messages: Message[] = []
  private digest = ""

  constructor(path: string) {
    this.path = path
    if (existsSync(path)) this.messages = this.parse(readFileSync(path, "utf8"))
    this.digest = this.hash()
  }

  private hash(): string {
    return createHash("sha256").update(JSON.stringify(this.messages)).digest("hex")
  }

  private parse(raw: string): Message[] { // scriptc-allow SC6107
    const data: unknown = JSON.parse(raw)
    if (!Array.isArray(data)) throw new Error("transcript must be a JSON array")
    return data.filter(valid) as Message[]
  }

  append(...messages: Message[]): void {
    this.messages.push(...messages)
  }

  save(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(this.path, JSON.stringify(this.messages, null, 1) + "\n")
    this.digest = this.hash()
  }

  /** Picks up edits made on disk since the last save. Returns the token change, or null if untouched. */
  reload(): { before: number; after: number } | null {
    if (!existsSync(this.path)) return null
    let next: Message[]
    try {
      next = this.parse(readFileSync(this.path, "utf8"))
    } catch {
      return null // a half-written or invalid edit is ignored; the last good version stays
    }
    const incoming = createHash("sha256").update(JSON.stringify(next)).digest("hex")
    if (incoming === this.digest) return null
    const before = approxTokens(this.messages)
    this.messages = next
    this.digest = incoming
    return { before, after: approxTokens(next) }
  }
}

function valid(m: unknown): boolean { // scriptc-allow SC6107
  if (!m || typeof m !== "object") return false
  const r = (m as { role?: unknown }).role
  return r === "user" || r === "assistant" || r === "tool"
}

// Calls without results (or results without calls) would be rejected by every provider.
export function repair(messages: Message[]): Message[] { // scriptc-allow SC6107
  const out: Message[] = []
  const answered = new Set(messages.flatMap((m) => (m.role === "tool" ? [m.callId] : [])))
  const called = new Set<string>()
  for (const m of messages) {
    if (m.role === "assistant") {
      const calls = m.calls.filter((c) => answered.has(c.id))
      for (const c of calls) called.add(c.id)
      out.push({ role: "assistant", text: m.text, calls })
    } else if (m.role === "tool") {
      if (called.has(m.callId)) out.push(m)
    } else out.push(m)
  }
  return out.filter((m) => m.role !== "assistant" || m.text || m.calls.length)
}
