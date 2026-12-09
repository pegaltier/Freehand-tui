import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import {
  credentialFor,
  home,
  loadAuth,
  loadConfig,
  paths,
  saveAuth,
  updateConfig,
  type Auth,
  type ProviderName,
} from "./config.ts"
import { formatCost, formatTokens } from "./meter.ts"
import { Session } from "./session.ts"

export const PROVIDERS: ProviderName[] = ["openai", "anthropic", "openai-chat", "openrouter", "copilot"]

export function statusLines(): string[] {
  const config = loadConfig()
  const lines: string[] = []
  for (const p of PROVIDERS) {
    const c = credentialFor(p, config)
    const how = c.source === "env" ? `environment (${c.envName})` : c.source === "saved" ? "saved key" : "not set"
    lines.push(`${p.padEnd(12)} ${how}`)
  }
  lines.push(`default      ${config.provider ?? "(first credential found)"}${config.model ? ` · ${config.model}` : ""}`)
  lines.push(`home         ${home()}`)
  return lines
}

export function saveKey(provider: ProviderName, key: string, makeDefault: boolean): void {
  const auth: Auth = loadAuth()
  auth[provider] = { api_key: key.trim() }
  saveAuth(auth)
  const config = loadConfig()
  if (makeDefault || !config.provider) updateConfig({ provider })
}

export function removeKey(provider: ProviderName): boolean {
  const auth = loadAuth()
  if (!auth[provider]) return false
  auth[provider] = undefined
  saveAuth(auth)
  return true
}

/** Reads a secret without echoing it when attached to a terminal. */
export async function readSecret(prompt: string): Promise<string> {
  process.stderr.write(prompt)
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = []
    for await (const c of process.stdin) chunks.push(c as Buffer)
    process.stderr.write("\n")
    return Buffer.concat(chunks).toString("utf8").split("\n")[0]!.trim()
  }
  return new Promise((resolve) => {
    let value = ""
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.setEncoding("utf8")
    const onData = (s: string) => { // scriptc-allow SC6107
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.setRawMode(false)
          process.stdin.pause()
          process.stdin.off("data", onData)
          process.stderr.write("\n")
          return resolve(value.trim())
        }
        if (ch === "\x03") process.exit(130)
        if (ch === "\x7f") value = value.slice(0, -1)
        else if (ch >= " ") value += ch
      }
    }
    process.stdin.on("data", onData)
  })
}

export function statsLines(days = 7, now = Date.now()): string[] {
  const since = now - days * 86_400_000
  const perDay = new Map<string, { input: number; cached: number; output: number; cost: number; sessions: number }>()
  for (const m of Session.list()) {
    if (m.updated < since) continue
    const day = new Date(m.updated).toISOString().slice(0, 10)
    const cur = perDay.get(day) ?? { input: 0, cached: 0, output: 0, cost: 0, sessions: 0 }
    cur.input += m.totals.input
    cur.cached += m.totals.cached
    cur.output += m.totals.output
    cur.cost += m.totals.cost
    cur.sessions++
    perDay.set(day, cur)
  }
  const lines = [`Token use over the last ${days} days`, ""]
  if (!perDay.size) return [...lines, "no sessions"]
  let total = { input: 0, output: 0, cost: 0 }
  for (const day of [...perDay.keys()].sort()) {
    const d = perDay.get(day)!
    const share = d.input ? Math.round((d.cached / d.input) * 100) : 0
    lines.push(
      `${day}  ${String(d.sessions).padStart(3)} sessions  in ${formatTokens(d.input).padStart(7)} (${share}% cached)  out ${formatTokens(d.output).padStart(7)}  ${formatCost(d.cost)}`,
    )
    total = { input: total.input + d.input, output: total.output + d.output, cost: total.cost + d.cost }
  }
  lines.push("", `total       in ${formatTokens(total.input)}  out ${formatTokens(total.output)}  ${formatCost(total.cost)}`)
  return lines
}

export interface Check {
  ok: boolean | "warn"
  name: string
  detail: string
}

function has(cmd: string, args: string[] = ["--version"]): string | null {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")[0]!
  } catch {
    return null
  }
}

/** An offline environment and security self-check: no API calls. */
export function doctor(): Check[] { // scriptc-allow SC6107
  const checks: Check[] = []
  const major = Number(process.versions.node.split(".")[0])
  checks.push({ ok: major >= 24, name: "node", detail: `v${process.versions.node} (24 or later needed)` })
  for (const tool of ["bash", "git"]) {
    const v = has(tool)
    checks.push({ ok: !!v, name: tool, detail: v ?? "not found on PATH" })
  }
  const authFile = paths.auth()
  if (existsSync(authFile)) {
    const mode = statSync(authFile).mode & 0o777
    checks.push({ ok: (mode & 0o077) === 0, name: "auth.json", detail: `mode ${mode.toString(8)} (only your account should read it)` })
  } else checks.push({ ok: "warn", name: "auth.json", detail: "no saved keys" })
  const any = PROVIDERS.some((p) => credentialFor(p).source !== "none")
  checks.push({ ok: any ? true : "warn", name: "credentials", detail: any ? "found" : "none: run `freehand login`" })
  try {
    loadConfig()
    checks.push({ ok: true, name: "config.json", detail: existsSync(paths.config()) ? "valid" : "absent (defaults)" })
  } catch (e) {
    checks.push({ ok: false, name: "config.json", detail: String(e) })
  }
  checks.push({
    ok: "warn",
    name: "sandbox",
    detail: "none: commands run with your permissions and nothing asks first; use a container or VM for untrusted code",
  })
  return checks
}

export function gc(days: number, dry: boolean): string[] {
  const cutoff = Date.now() - days * 86_400_000
  const out: string[] = []
  const drop = (path: string, why: string) => {
    out.push(`${dry ? "would remove" : "removed"} ${path} (${why})`)
    if (!dry) rmSync(path, { recursive: true, force: true })
  }
  const old = (p: string) => {
    try {
      return statSync(p).mtimeMs < cutoff
    } catch {
      return false
    }
  }
  if (existsSync(paths.trash())) {
    for (const d of readdirSync(paths.trash())) if (old(join(paths.trash(), d))) drop(join(paths.trash(), d), "trash")
  }
  const live = new Set(Session.ids())
  if (existsSync(paths.snapshots())) {
    for (const d of readdirSync(paths.snapshots())) {
      const p = join(paths.snapshots(), d)
      if (!live.has(d)) drop(p, "orphaned snapshots")
      else if (old(p)) drop(p, `snapshots older than ${days} days`)
    }
  }
  if (!out.length) out.push("nothing to reclaim")
  return out
}
