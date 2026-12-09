import { wrap } from "tui"
import { formatDuration, formatTokens } from "./meter.ts"
import type { Event } from "./session.ts"

const READ_COMMANDS = new Set(["cat", "head", "tail", "ls", "grep", "rg", "find", "wc", "tree", "file", "stat", "less", "nl"])

/** "read" for commands that only look at files, "run" for everything else. */
export function classify(command: string): "read" | "run" {
  const first = command.trim().split(/\s+/)[0] ?? ""
  if (READ_COMMANDS.has(first)) return "read"
  if (first === "sed" && /\s-n\b/.test(command)) return "read"
  if (first === "git" && /^git\s+(diff|log|show|status|blame)\b/.test(command.trim())) return "read"
  return "run"
}

export function summarize(commands: Extract<Event, { t: "command" }>[]): string {
  const reads = commands.filter((c) => classify(c.command) === "read").length
  const runs = commands.length - reads
  const parts: string[] = []
  if (reads) parts.push(`Read ${reads} ${reads === 1 ? "file" : "files"}`)
  if (runs) parts.push(`${parts.length ? "ran" : "Ran"} ${runs} shell ${runs === 1 ? "command" : "commands"}`)
  return parts.join(", ")
}

export type Role = "user" | "assistant" | "muted" | "ok" | "fail" | "heading" | "plain" | "note"

export interface Row {
  role: Role
  text?: string
  /** Markdown to be laid out to the width and drawn by the caller. */
  markdown?: string
}

export function tail(text: string, lines: number): string[] {
  const all = text.replace(/\n+$/, "").split("\n")
  return all.length > lines ? ["…", ...all.slice(-lines)] : all
}

/**
 * Turns the event log into rows: your messages, the model's replies, and a run of commands as one
 * line. A failed command stays under that line with the end of its output; `expanded` shows every
 * command with all of its output.
 */
export function rowsFor(events: readonly Event[], opts: { expanded: boolean; width: number; showThinking: boolean }): Row[] {
  const rows: Row[] = []
  const width = Math.max(10, opts.width - 2)
  let run: Extract<Event, { t: "command" }>[] = []

  const flush = () => {
    if (!run.length) return
    rows.push({ role: "muted", text: `⏺ ${summarize(run)}` })
    for (const c of run) {
      const failed = c.exitCode !== null && c.exitCode !== 0
      if (opts.expanded) {
        rows.push({ role: "plain", text: `  $ ${c.command.split("\n")[0]}` })
        for (const l of c.output.split("\n")) for (const w of wrap(l, width - 2)) rows.push({ role: "muted", text: `    ${w}` })
      } else if (failed) {
        rows.push({ role: "fail", text: `  ✗ ${c.command.split("\n")[0]!.slice(0, width)}  (exit ${c.exitCode}, ${formatDuration(c.ms)})` })
        for (const l of tail(c.output, 4)) rows.push({ role: "muted", text: `    ${l.slice(0, width)}` })
      }
    }
    run = []
  }

  for (const e of events) {
    if (e.t === "command") {
      run.push(e)
      continue
    }
    flush()
    switch (e.t) {
      case "turn": {
        rows.push({ role: "plain", text: "" })
        const lines = e.text.split("\n")
        lines.forEach((line, i) => {
          const wrapped = wrap(line, width - 2)
          wrapped.forEach((w, j) => rows.push({ role: "user", text: `${i === 0 && j === 0 ? "› " : "  "}${w}` }))
        })
        if (e.images.length) rows.push({ role: "muted", text: `  [${e.images.length} image${e.images.length > 1 ? "s" : ""}]` })
        break
      }
      case "assistant":
        rows.push({ role: "plain", text: "" })
        rows.push({ role: "assistant", markdown: e.text })
        break
      case "thinking":
        if (opts.showThinking) rows.push({ role: "muted", text: `  ✻ ${e.text.split("\n")[0]!.slice(0, width)}` })
        break
      case "context": {
        const delta = e.after - e.before
        rows.push({ role: "note", text: `✎ The model edited its context (${delta <= 0 ? "−" : "+"}${formatTokens(Math.abs(delta))} tokens)` })
        break
      }
      case "note":
        for (const line of e.text.split("\n")) for (const w of wrap(line, width)) rows.push({ role: "note", text: w })
        break
      case "meter":
        break
    }
  }
  flush()
  return rows
}

export interface SlashCommand {
  name: string
  description: string
  group: "session" | "model" | "view" | "tools" | "account"
}

export const COMMANDS: SlashCommand[] = [
  { name: "model", description: "switch model (and provider)", group: "model" },
  { name: "effort", description: "set reasoning effort", group: "model" },
  { name: "thinking", description: "show or hide the model's thinking", group: "view" },
  { name: "theme", description: "dark, light or auto", group: "view" },
  { name: "resume", description: "pick a session to continue", group: "session" },
  { name: "init", description: "ask the model to write an AGENTS.md", group: "tools" },
  { name: "review", description: "ask the model to review uncommitted changes", group: "tools" },
  { name: "context", description: "edit the model's transcript in $EDITOR", group: "tools" },
  { name: "skills", description: "the skills sessions here are told about", group: "tools" },
  { name: "diff", description: "files changed since your last message (all | PATH)", group: "tools" },
  { name: "undo", description: "restore files to before one of your messages", group: "session" },
  { name: "copy", description: "copy the last reply (N | code)", group: "tools" },
  { name: "fork", description: "go on in a copy of this session", group: "session" },
  { name: "branch", description: "alias of /fork", group: "session" },
  { name: "vim", description: "vim keys in the input (not in this build)", group: "view" },
  { name: "mouse", description: "toggle mouse scrolling", group: "view" },
  { name: "export", description: "save the session as a web page", group: "session" },
  { name: "status", description: "model, credentials, context, skills", group: "tools" },
  { name: "usage", description: "token use and cost", group: "tools" },
  { name: "new", description: "start a fresh session", group: "session" },
  { name: "clear", description: "alias of /new", group: "session" },
  { name: "rename", description: "name this session", group: "session" },
  { name: "mcp", description: "MCP servers (NAME lists its tools)", group: "tools" },
  { name: "login", description: "paste an API key", group: "account" },
  { name: "logout", description: "remove a saved key", group: "account" },
  { name: "help", description: "commands and keys", group: "view" },
  { name: "quit", description: "leave", group: "view" },
  { name: "exit", description: "alias of /quit", group: "view" },
]

export const KEYS: [string, string][] = [
  ["Enter", "send (while the model works, delivered at its next step)"],
  ["Alt+Enter, Ctrl-J", "new line"],
  ["↑ ↓", "go through what you sent"],
  ["↑ on empty input, busy", "take back the last queued message"],
  ["Ctrl-R", "search what you sent"],
  ["Ctrl-F", "find words in the conversation (Enter: older)"],
  ["Alt-↑ Alt-↓", "previous / next message of yours"],
  ["PgUp PgDn End", "scroll / back to newest"],
  ["Alt-P", "switch model"],
  ["Ctrl-L", "redraw"],
  ["Ctrl-G", "write the message in $VISUAL or $EDITOR"],
  ["Ctrl-Z", "suspend (fg brings it back)"],
  ["Esc, Ctrl-C", "stop the turn"],
  ["Esc Esc", "clear the input, or rewind"],
  ["Ctrl-V", "paste an image"],
  ["Ctrl-Right", "complete a /command or @file"],
  ["Ctrl-O", "show commands' output in full"],
  ["Ctrl-D", "quit"],
  ["!cmd / !!cmd", "run a command and share it / without sharing"],
]

export function distance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
  }
  return dp[a.length]![b.length]!
}

export function closest(word: string, names: string[]): string | null {
  let best: string | null = null
  let score = 3
  for (const n of names) {
    const d = n.startsWith(word) ? 0 : distance(word, n)
    if (d < score) {
      score = d
      best = n
    }
  }
  return best
}

export function lastCodeBlock(text: string): string | null {
  const blocks = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)]
  return blocks.length ? blocks[blocks.length - 1]![1]!.replace(/\n$/, "") : null
}
