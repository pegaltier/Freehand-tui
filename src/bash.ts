import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync } from "node:fs"
import { join } from "node:path"

export interface BashResult {
  output: string
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  detached?: { pid: number; log: string }
  durationMs: number
}

export interface BashOptions {
  command: string
  cwd: string
  timeout?: number
  detach?: boolean
  signal?: AbortSignal
  env?: Record<string, string>
  logDir?: string
  onOutput?: (chunk: string) => void
  maxChars?: number
}

const DEFAULT_TIMEOUT = 120
const MAX_CHARS = 30_000

// Keeps the head and the tail: the start says what ran, the end says how it ended.
export function clip(text: string, max = MAX_CHARS): string {
  if (text.length <= max) return text
  const half = Math.floor(max / 2)
  const cut = text.length - max
  return `${text.slice(0, half)}\n… [${cut} characters cut] …\n${text.slice(-half)}`
}

function killTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {}
  }
}

export function runBash(opts: BashOptions): Promise<BashResult> {
  const started = Date.now()
  const env = { ...process.env, ...opts.env, TERM: "dumb", PAGER: "cat", GIT_PAGER: "cat", NO_COLOR: "1" }

  if (opts.detach) {
    const dir = opts.logDir ?? opts.cwd
    mkdirSync(dir, { recursive: true })
    const log = join(dir, `job-${Date.now()}.log`)
    const fd = openSync(log, "a")
    const child = spawn("bash", ["-c", opts.command], {
      cwd: opts.cwd,
      env,
      detached: true,
      stdio: ["ignore", fd, fd],
    })
    child.unref()
    closeSync(fd)
    return Promise.resolve({
      output: `started in the background: pid ${child.pid}, output in ${log}`,
      exitCode: null,
      timedOut: false,
      aborted: false,
      detached: { pid: child.pid ?? 0, log },
      durationMs: Date.now() - started,
    })
  }

  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", opts.command], {
      cwd: opts.cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    let timedOut = false
    let aborted = false
    let settled = false
    const seconds = opts.timeout && opts.timeout > 0 ? opts.timeout : DEFAULT_TIMEOUT
    const append = (b: Buffer) => {
      const s = b.toString("utf8")
      out += s
      // bounded memory for runaway output
      if (out.length > 4 * MAX_CHARS) out = out.slice(0, MAX_CHARS) + out.slice(-2 * MAX_CHARS)
      opts.onOutput?.(s)
    }
    child.stdout.on("data", append)
    child.stderr.on("data", append)

    const stop = (why: "timeout" | "abort") => {
      if (why === "timeout") timedOut = true
      else aborted = true
      killTree(child.pid, "SIGTERM")
      setTimeout(() => killTree(child.pid, "SIGKILL"), 1500).unref()
    }
    const timer = setTimeout(() => stop("timeout"), seconds * 1000)
    const onAbort = () => stop("abort")
    if (opts.signal?.aborted) onAbort()
    else opts.signal?.addEventListener("abort", onAbort, { once: true })

    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onAbort)
      let text = clip(out, opts.maxChars)
      if (timedOut) text += `\n[killed after ${seconds}s timeout]`
      if (aborted) text += "\n[interrupted]"
      else if (code !== 0 && code !== null) text += `\n[exit ${code}]`
      resolve({ output: text, exitCode: code, timedOut, aborted, durationMs: Date.now() - started })
    }
    child.on("close", (code) => finish(code))
    child.on("error", (e) => {
      out += String(e) // scriptc-allow SC6107
      finish(127)
    })
  })
}
