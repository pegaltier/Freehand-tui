import { readFileSync, writeFileSync } from "node:fs" // scriptc-allow SC6107
import { spawnSync } from "node:child_process"
import { parseArgs } from "node:util"
import { gc, doctor, PROVIDERS, readSecret, removeKey, saveKey, statsLines, statusLines } from "./admin.ts"
import { Agent, type Hooks } from "./agent.ts"
import {
  credentialFor,
  DEFAULT_MODELS,
  defaultProvider,
  loadConfig,
  mergeConfig,
  saveConfig,
  updateConfig,
  type Config,
  type McpServer,
  type ProviderName,
} from "./config.ts"
import { skillsFor } from "./context.ts"
import { exportHtml } from "./export.ts"
import { formatCost, formatDuration, formatTokens, PRICES } from "./meter.ts"
import { callTool, listTools } from "./mcp.ts"
import { createProvider, type Provider, type Reply } from "./providers.ts"
import { Session } from "./session.ts"

export const VERSION = "0.1.0"

const USAGE = `freehand-tui ${VERSION}: an agent harness that leaves the decisions to the model.

  freehand                      interactive session in this directory
  freehand -c                   continue the last session here (--resume [ID] to pick one; --fork)
  freehand -p "task"            headless: activity on stderr, the final summary on stdout
  freehand -p "task" --json     headless with one JSON event per line on stdout
  git diff | freehand -p -      headless: the task is read from standard input

  freehand login [provider]     save an API key (openai | anthropic | openai-chat | openrouter | copilot)
  freehand logout [provider]    remove a saved key
  freehand status               which credentials are there
  freehand check                small live requests that confirm the sign-in works
  freehand models               the models you can use
  freehand skills               the skills a session here is told about
  freehand sessions [--all]     list; "sessions export ID [-o page.html]", "sessions rm ID"
  freehand stats                token use over the last 7 days
  freehand doctor               offline environment and security self-check
  freehand gc [--days N] [--dry-run]
  freehand mcp                  add | remove | list | tools NAME [TOOL] | call NAME TOOL [JSON]
  freehand update               upgrade with npm

options:
  --provider openai|anthropic|openai-chat|openrouter|copilot   --model ID   --effort low|medium|high
  --api-base URL   --api-key-env VAR        --cwd DIR    -h, --help   -v, --version
`

interface Flags {
  provider?: string
  model?: string
  effort?: string
  "api-base"?: string
  "api-key-env"?: string
  cwd?: string
  prompt?: string
  json?: boolean
  continue?: boolean
  resume?: string
  fork?: boolean
  all?: boolean
  days?: string
  "dry-run"?: boolean
  default?: boolean
  "key-env"?: string
  output?: string
  url?: string
  header?: string[]
  env?: string[]
  persistent?: boolean
  help?: boolean
  version?: boolean
}

function parse(argv: string[]) { // scriptc-allow SC6107
  // `--resume` alone means "let me pick"
  const args = argv.map((a, i) => (a === "--resume" && (argv[i + 1] === undefined || argv[i + 1]!.startsWith("-")) ? "--resume=" : a))
  const dash = args.indexOf("--")
  const head = dash >= 0 ? args.slice(0, dash) : args
  const parsed = parseArgs({
    args: head,
    allowPositionals: true,
    strict: true,
    options: {
      provider: { type: "string" },
      model: { type: "string", short: "m" },
      effort: { type: "string" },
      "api-base": { type: "string" },
      "api-key-env": { type: "string" },
      cwd: { type: "string" },
      prompt: { type: "string", short: "p" },
      json: { type: "boolean" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string" },
      fork: { type: "boolean" },
      all: { type: "boolean" },
      days: { type: "string" },
      "dry-run": { type: "boolean" },
      default: { type: "boolean" },
      "key-env": { type: "string" },
      output: { type: "string", short: "o" },
      url: { type: "string" },
      header: { type: "string", multiple: true },
      env: { type: "string", multiple: true },
      persistent: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  })
  return { values: parsed.values as Flags, positionals: parsed.positionals, after: dash >= 0 ? args.slice(dash + 1) : [] }
}

function validProvider(p: string | undefined): ProviderName | undefined {
  if (p === undefined) return undefined
  if (!(PROVIDERS as string[]).includes(p)) throw new Error(`unknown provider "${p}" (openai, anthropic, openai-chat, openrouter, copilot)`)
  return p as ProviderName
}

// Command-line flags win over config.json for this run only.
function runtimeConfig(flags: Flags): Config {
  return mergeConfig(loadConfig(), {
    api_base: flags["api-base"] || undefined,
    api_key_env: flags["api-key-env"] || undefined,
  })
}

export function providerFactory(config: Config) {
  return (name: ProviderName): Provider | null => {
    const cred = credentialFor(name, config)
    if (cred.source === "none" && !(name === "openai-chat" && config.api_base)) return null
    return createProvider(name, cred, { apiBase: config.api_base })
  }
}

async function headless(session: Session, config: Config, provider: Provider, prompt: string, json: boolean): Promise<number> { // scriptc-allow SC6107
  const agent = new Agent(session, provider, config)
  const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n")
  const hooks: Hooks = {
    onEvent: (e) => {
      if (json) return void out(e)
      if (e.t === "command") {
        process.stderr.write(`$ ${e.command.split("\n")[0]!.slice(0, 100)}${e.exitCode ? `  [exit ${e.exitCode}]` : ""}\n`)
      } else if (e.t === "context") {
        process.stderr.write(`[context edited: ${formatTokens(e.before)} → ${formatTokens(e.after)} tokens]\n`)
      } else if (e.t === "meter") process.stderr.write(`${e.line}\n`)
      else if (e.t === "note") process.stderr.write(`${e.text}\n`)
    },
  }
  const ctl = new AbortController()
  const onSig = () => ctl.abort()
  process.on("SIGINT", onSig)
  process.on("SIGTERM", onSig)
  try {
    const final = await agent.run(prompt, { signal: ctl.signal, hooks })
    if (!json) process.stdout.write(final.endsWith("\n") ? final : final + "\n")
    return ctl.signal.aborted ? 130 : 0
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e) // scriptc-allow SC6107
    if (json) out({ t: "error", message: msg })
    else process.stderr.write(`error: ${msg}\n`)
    return 1
  }
}

async function check(config: Config, flags: Flags): Promise<number> {
  const name = validProvider(flags.provider) ?? defaultProvider(config)
  const model = flags.model ?? config.model ?? DEFAULT_MODELS[name]
  const provider = providerFactory(config)(name)
  if (!provider) {
    console.error(`no credentials for ${name}: run \`freehand login ${name}\``)
    return 1
  }
  let ok = true
  const step = async (label: string, prompt: string, pass: (r: Reply) => boolean) => {
    const t = Date.now()
    try {
      const r = await provider.complete({ model, system: "You are a connectivity check.", messages: [{ role: "user", content: prompt }] })
      const good = pass(r)
      ok &&= good
      console.log(`${good ? "✓" : "✗"} ${label} (${formatDuration(Date.now() - t)})`)
    } catch (e) {
      ok = false
      console.log(`✗ ${label}: ${e instanceof Error ? e.message : e}`)
    }
  }
  console.log(`provider ${name} · model ${model}`)
  await step("a plain reply", "Reply with the single word OK.", (r) => !!r.text.trim())
  await step("a bash tool call", "Use the bash tool to run `echo hi`.", (r) => r.calls.length > 0)
  return ok ? 0 : 1
}

function sessionsCmd(pos: string[], flags: Flags): number {
  const [sub, id] = pos
  if (sub === "export") {
    if (!id) throw new Error("usage: freehand sessions export ID [-o page.html]")
    const s = Session.load(Session.resolve(id))
    const file = flags.output ?? `freehand-${s.meta.id}.html`
    writeFileSync(file, exportHtml(s))
    console.log(`saved ${file}`)
    return 0
  }
  if (sub === "rm") {
    if (!id) throw new Error("usage: freehand sessions rm ID")
    console.log(`moved to ${Session.load(Session.resolve(id)).remove()}`)
    return 0
  }
  const list = Session.list(flags.all ? undefined : process.cwd())
  if (!list.length) console.log("no sessions")
  for (const m of list) {
    const when = new Date(m.updated).toISOString().slice(0, 16).replace("T", " ")
    console.log(`${m.id}  ${when}  ${formatCost(m.totals.cost).padStart(7)}  ${m.title || "(untitled)"}${flags.all ? `  ${m.cwd}` : ""}`)
  }
  return 0
}

async function mcpCmd(pos: string[], flags: Flags, after: string[]): Promise<number> { // scriptc-allow SC6107
  const servers = loadConfig().mcp_servers ?? {}
  const [sub, name, ...rest] = pos
  if (!sub || sub === "list") {
    const names = Object.keys(servers)
    if (!names.length) console.log("no MCP servers")
    for (const n of names) console.log(`${n}  ${servers[n]!.url ?? servers[n]!.command?.join(" ")}${servers[n]!.persistent ? "  (persistent)" : ""}`)
    return 0
  }
  if (sub === "add") {
    if (!name) throw new Error("usage: freehand mcp add NAME -- COMMAND [ARGS...]  |  freehand mcp add NAME --url URL")
    if (!flags.url && !after.length) throw new Error("give a command after `--`, or --url")
    const kv = (items?: string[]) => Object.fromEntries((items ?? []).map((s) => [s.slice(0, s.indexOf("=")), s.slice(s.indexOf("=") + 1)]))
    // One literal, so every server lists its keys in the same order.
    const server: McpServer = {
      command: flags.url ? undefined : after,
      url: flags.url || undefined,
      env: flags.env?.length ? kv(flags.env) : undefined,
      headers: flags.header?.length ? kv(flags.header) : undefined,
      persistent: flags.persistent ? true : undefined,
    }
    updateConfig({ mcp_servers: { ...servers, [name]: server } })
    console.log(`added ${name}`)
    return 0
  }
  const server = name ? servers[name] : undefined
  if (!name || !server) throw new Error(`no such server: ${name ?? ""}`)
  if (sub === "remove") {
    const next = { ...servers }
    delete next[name]
    updateConfig({ mcp_servers: next })
    console.log(`removed ${name}`)
    return 0
  }
  if (sub === "tools") {
    const tools = await listTools(server)
    const [tool] = rest
    if (tool) {
      const t = tools.find((x) => x.name === tool)
      if (!t) throw new Error(`no such tool: ${tool}`)
      console.log(`${t.name}\n${t.description ?? ""}\n${JSON.stringify(t.inputSchema, null, 2)}`)
    } else for (const t of tools) console.log(`${t.name}${t.description ? `  ${t.description.split("\n")[0]}` : ""}`)
    return 0
  }
  if (sub === "call") {
    const [tool, json] = rest
    if (!tool) throw new Error("usage: freehand mcp call NAME TOOL [JSON]")
    console.log(await callTool(server, tool, json ? JSON.parse(json) : {}))
    return 0
  }
  throw new Error(`unknown mcp command: ${sub}`)
}

export async function main(argv: string[]): Promise<number> { // scriptc-allow SC6107
  const { values: flags, positionals, after } = parse(argv)
  if (flags.version) return console.log(VERSION), 0
  const [command, ...pos] = positionals
  if (flags.help || command === "help") return process.stdout.write(USAGE), 0
  if (flags.cwd) process.chdir(flags.cwd)

  switch (command) {
    case "login": {
      const provider = validProvider(pos[0]) ?? "openai"
      if (flags["key-env"]) {
        saveConfig({ ...loadConfig(), api_key_env: flags["key-env"], ...(flags.default ? { provider } : {}) })
        console.log(`${provider}: will read the key from $${flags["key-env"]}`)
        return 0
      }
      const key = await readSecret(`${provider} API key (typed unseen): `)
      if (!key) throw new Error("no key given")
      saveKey(provider, key, !!flags.default)
      console.log(`saved the ${provider} key in ~/.freehand/auth.json`)
      return 0
    }
    case "logout": {
      const provider = validProvider(pos[0])
      const removed = (provider ? [provider] : PROVIDERS).filter((p) => removeKey(p))
      console.log(removed.length ? `removed: ${removed.join(", ")}` : "no saved keys")
      return 0
    }
    case "status":
      console.log(statusLines().join("\n"))
      return 0
    case "check":
      return check(runtimeConfig(flags), flags)
    case "models": {
      const config = runtimeConfig(flags)
      const name = validProvider(flags.provider) ?? defaultProvider(config)
      let names: string[] = []
      try {
        names = (await providerFactory(config)(name)?.models?.()) ?? []
      } catch (e) {
        console.error(`could not list ${name} models: ${e instanceof Error ? e.message : e}`)
      }
      if (!names.length) names = Object.keys(PRICES).filter((k) => (name === "anthropic") === k.startsWith("claude"))
      console.log(names.join("\n"))
      return 0
    }
    case "skills": {
      const skills = skillsFor(process.cwd())
      if (!skills.length) console.log("no skills")
      for (const s of skills) console.log(`${s.name}: ${s.description}\n  ${s.path}`)
      return 0
    }
    case "sessions":
      return sessionsCmd(pos, flags)
    case "stats":
      console.log(statsLines().join("\n"))
      return 0
    case "doctor": {
      const checks = doctor()
      for (const c of checks) console.log(`${c.ok === true ? "✓" : c.ok === "warn" ? "!" : "✗"} ${c.name.padEnd(12)} ${c.detail}`)
      return checks.some((c) => c.ok === false) ? 1 : 0
    }
    case "gc":
      for (const l of gc(Number(flags.days ?? 30), !!flags["dry-run"])) console.log(l)
      return 0
    case "mcp":
      return mcpCmd(pos, flags, after)
    case "update":
      return spawnSync("npm", ["install", "-g", "freehand-tui@latest"], { stdio: "inherit" }).status ?? 1
    case undefined:
      break
    default:
      throw new Error(`unknown command "${command}" (see --help)`)
  }

  const config = runtimeConfig(flags)
  const make = providerFactory(config)
  let session: Session | null = null
  if (flags.resume) session = Session.load(Session.resolve(flags.resume))
  else if (flags.continue) {
    session = Session.latest(process.cwd())
    if (!session) console.error("no earlier session here; starting a new one")
  }
  if (session && flags.fork) session = session.fork()
  if (!session) {
    const provider = validProvider(flags.provider) ?? (flags.model && /^claude/i.test(flags.model) ? "anthropic" : defaultProvider(config))
    const effort = flags.effort ?? config.effort
    if (effort && !["low", "medium", "high"].includes(effort)) throw new Error("--effort is low, medium or high")
    session = Session.create({
      cwd: process.cwd(),
      provider,
      model: flags.model ?? config.model ?? DEFAULT_MODELS[provider],
      effort: effort as "low" | "medium" | "high" | undefined,
    })
  } else {
    if (flags.model) session.meta.model = flags.model
    if (flags.provider) session.meta.provider = validProvider(flags.provider)!
    session.saveMeta()
  }

  if (flags.prompt !== undefined) {
    const prompt = flags.prompt === "-" ? readFileSync(0, "utf8") : flags.prompt
    if (!prompt.trim()) throw new Error("the task is empty")
    const provider = make(session.meta.provider)
    if (!provider) {
      throw new Error(`no credentials for ${session.meta.provider}: run \`freehand login ${session.meta.provider}\` or set ${credentialFor(session.meta.provider, config).envName}`)
    }
    return headless(session, config, provider, prompt, !!flags.json)
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    session.discardIfEmpty()
    throw new Error("interactive mode needs a terminal; use -p for headless runs")
  }
  const { Ui } = await import("./ui.ts")
  const ui = new Ui({ session, makeProvider: make })
  if (flags.resume === "") ui.openResume()
  const code = await ui.run()
  ui.session.discardIfEmpty()
  return code
}

if (import.meta.main) {
  main(process.argv.slice(2)).then( // scriptc-allow SC6107
    (code) => process.exit(code),
    (e) => {
      console.error(`freehand: ${e instanceof Error ? e.message : e}`)
      process.exit(1)
    },
  )
}
