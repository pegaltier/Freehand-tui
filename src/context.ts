import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { homedir, platform, release } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { loadConfig, paths } from "./config.ts"

export interface Skill {
  name: string
  description: string
  path: string
}

function gitRoot(cwd: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  } catch {
    return null
  }
}

function frontmatter(text: string): { data: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!m) return { data: {}, body: text }
  const data: Record<string, string> = {}
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line)
    if (kv) data[kv[1]!] = kv[2]!.replace(/^["']|["']$/g, "")
  }
  return { data, body: m[2]! }
}

export { frontmatter }

/** AGENTS.md from the repository root down to cwd; CLAUDE.md where a directory has no AGENTS.md. */
export function instructionFiles(cwd: string): { path: string; text: string }[] {
  const root = gitRoot(cwd) ?? resolve(cwd)
  const chain: string[] = []
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    chain.unshift(dir)
    if (dir === root || dirname(dir) === dir) break
  }
  const files: { path: string; text: string }[] = []
  if (existsSync(paths.agents())) files.push({ path: paths.agents(), text: readFileSync(paths.agents(), "utf8") })
  for (const dir of chain) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const p = join(dir, name)
      if (existsSync(p)) {
        files.push({ path: p, text: readFileSync(p, "utf8") })
        break
      }
    }
  }
  return files
}

function scanSkills(dir: string): Skill[] {
  const out: Skill[] = []
  let entries: string[] = []
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const entry of entries) {
    const file = join(dir, entry, "SKILL.md")
    try {
      if (!statSync(file).isFile()) continue
      const { data } = frontmatter(readFileSync(file, "utf8"))
      if (data.name && data.description) out.push({ name: data.name, description: data.description, path: file })
    } catch {}
  }
  return out
}

export function skillsFor(cwd: string, trusted = true): Skill[] {
  const dirs = [paths.skills()]
  if (trusted) {
    const root = gitRoot(cwd) ?? resolve(cwd)
    for (const base of new Set([root, resolve(cwd)])) {
      dirs.push(join(base, ".agents", "skills"), join(base, ".freehand", "skills"))
    }
  }
  const seen = new Map<string, Skill>()
  for (const d of dirs) for (const s of scanSkills(d)) seen.set(s.name, s)
  return [...seen.values()]
}

/** What the first message of a session carries, besides the user's own words. */
export function environmentBlock(cwd: string, opts: { trusted?: boolean; now?: Date } = {}): string { // scriptc-allow SC6107
  const config = loadConfig()
  const root = gitRoot(cwd)
  const lines = [
    "<environment>",
    `cwd: ${resolve(cwd)}`,
    `os: ${platform()} ${release()}`,
    `shell: ${basename(process.env.SHELL || "bash")}`,
    `date: ${(opts.now ?? new Date()).toISOString().slice(0, 10)}`,
    `git root: ${root ?? "none"}`,
    "</environment>",
  ]
  const parts = [lines.join("\n")]
  for (const f of instructionFiles(cwd)) {
    const label = f.path.startsWith(homedir()) ? f.path.replace(homedir(), "~") : f.path
    parts.push(`<instructions path="${label}">\n${f.text.trim()}\n</instructions>`)
  }
  const skills = skillsFor(cwd, opts.trusted ?? true)
  if (skills.length) {
    parts.push(
      "<skills>\n" + skills.map((s) => `- ${s.name}: ${s.description} (${s.path})`).join("\n") + "\n</skills>",
    )
  }
  const servers = Object.keys(config.mcp_servers ?? {})
  if (servers.length) {
    parts.push(
      `<mcp>\nMCP servers: ${servers.join(", ")}. List a server's tools with \`freehand mcp tools NAME\`; call one with \`freehand mcp call NAME TOOL '{json}'\`.\n</mcp>`,
    )
  }
  return parts.join("\n\n")
}

export interface UserCommand {
  name: string
  description: string
  body: string
}

export function userCommands(cwd: string, trusted = true): UserCommand[] {
  const dirs = [paths.commands()]
  if (trusted) dirs.push(join(gitRoot(cwd) ?? resolve(cwd), ".freehand", "commands"))
  const out = new Map<string, UserCommand>()
  for (const dir of dirs) {
    let files: string[] = []
    try {
      files = readdirSync(dir)
    } catch {
      continue
    }
    for (const f of files) {
      if (!f.endsWith(".md")) continue
      const { data, body } = frontmatter(readFileSync(join(dir, f), "utf8"))
      const name = f.slice(0, -3)
      out.set(name, { name, description: data.description ?? "", body: body.trim() })
    }
  }
  return [...out.values()]
}

export function expandCommand(cmd: UserCommand, args: string): string {
  return cmd.body.includes("$ARGUMENTS") ? cmd.body.replaceAll("$ARGUMENTS", args) : args ? `${cmd.body}\n\n${args}` : cmd.body
}
