import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export type ProviderName = "openai" | "anthropic" | "openai-chat" | "openrouter" | "copilot"

export interface McpServer {
  command?: string[]
  url?: string
  env?: Record<string, string>
  headers?: Record<string, string>
  persistent?: boolean
}

export interface Config {
  provider?: ProviderName
  model?: string
  effort?: "low" | "medium" | "high"
  theme?: "auto" | "dark" | "light"
  notify?: "bell" | "system" | "off"
  mouse?: boolean
  editor_mode?: "default" | "vim"
  show_thinking?: boolean
  api_base?: string
  api_key_env?: string
  compaction?: { enabled?: boolean; threshold?: number; keep_recent?: number }
  prices?: Record<string, { input: number; cached?: number; output: number }>
  mcp_servers?: Record<string, McpServer>
  bash_default_timeout?: number
}

export interface Auth {
  openai?: { api_key: string }
  anthropic?: { api_key: string }
  "openai-chat"?: { api_key: string }
  openrouter?: { api_key: string }
  copilot?: { api_key: string }
}

export function home(): string {
  return process.env.FREEHAND_HOME || join(homedir(), ".freehand")
}

export const paths = {
  config: () => join(home(), "config.json"),
  auth: () => join(home(), "auth.json"),
  sessions: () => join(home(), "sessions"),
  trash: () => join(home(), "trash"),
  snapshots: () => join(home(), "snapshots"),
  skills: () => join(home(), "skills"),
  commands: () => join(home(), "commands"),
  agents: () => join(home(), "AGENTS.md"),
  history: () => join(home(), "history.json"),
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T
  } catch {
    return fallback
  }
}

// Written to a temp file and renamed so a crash never leaves half a file behind.
export function writeJson(file: string, value: unknown, mode = 0o644): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode })
  renameSync(tmp, file)
  if (mode !== 0o644) chmodSync(file, mode)
}

export function loadConfig(): Config {
  return readJson<Config>(paths.config(), {})
}

export function saveConfig(config: Config): void {
  writeJson(paths.config(), config)
}

// One literal in Config's key order: a spread would copy the file's order, whatever it is.
export function mergeConfig(cur: Config, patch: Partial<Config>): Config {
  return {
    provider: patch.provider ?? cur.provider,
    model: patch.model ?? cur.model,
    effort: patch.effort ?? cur.effort,
    theme: patch.theme ?? cur.theme,
    notify: patch.notify ?? cur.notify,
    mouse: patch.mouse ?? cur.mouse,
    editor_mode: patch.editor_mode ?? cur.editor_mode,
    show_thinking: patch.show_thinking ?? cur.show_thinking,
    api_base: patch.api_base ?? cur.api_base,
    api_key_env: patch.api_key_env ?? cur.api_key_env,
    compaction: patch.compaction ?? cur.compaction,
    prices: patch.prices ?? cur.prices,
    mcp_servers: patch.mcp_servers ?? cur.mcp_servers,
    bash_default_timeout: patch.bash_default_timeout ?? cur.bash_default_timeout,
  }
}

export function updateConfig(patch: Partial<Config>): Config { // scriptc-allow SC6107
  const next = mergeConfig(loadConfig(), patch)
  saveConfig(next)
  return next
}

export function loadAuth(): Auth {
  return readJson<Auth>(paths.auth(), {})
}

export function saveAuth(auth: Auth): void {
  writeJson(paths.auth(), auth, 0o600)
}

export const ENV_KEYS: Record<ProviderName, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  "openai-chat": "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  copilot: "COPILOT_GITHUB_TOKEN",
}

// Extra variables tried after the main one.
const ENV_FALLBACKS: Partial<Record<ProviderName, string[]>> = { copilot: ["GH_TOKEN", "GITHUB_TOKEN"] }

export const DEFAULT_MODELS: Record<ProviderName, string> = {
  openai: "gpt-5",
  anthropic: "claude-sonnet-4-5",
  "openai-chat": "gpt-5",
  openrouter: "anthropic/claude-sonnet-4.5",
  copilot: "gpt-5",
}

export interface Credential {
  provider: ProviderName
  source: "env" | "saved" | "none"
  key: string
  envName?: string
}

export function credentialFor(provider: ProviderName, config = loadConfig(), env = process.env): Credential {
  const envName = provider === "openai-chat" ? config.api_key_env || ENV_KEYS[provider] : ENV_KEYS[provider]
  for (const name of [envName, ...(ENV_FALLBACKS[provider] ?? [])]) {
    if (env[name]) return { provider, source: "env", key: env[name]!, envName: name }
  }
  const saved = loadAuth()[provider]?.api_key
  if (saved) return { provider, source: "saved", key: saved }
  return { provider, source: "none", key: "", envName }
}

// The first credential that exists decides the provider when config does not.
export function defaultProvider(config = loadConfig(), env = process.env): ProviderName {
  if (config.provider) return config.provider
  for (const p of ["openai", "anthropic", "openrouter", "copilot"] as const) {
    if (credentialFor(p, config, env).source !== "none") return p
  }
  return "openai"
}

export function ensureHome(): void {
  if (!existsSync(home())) mkdirSync(home(), { recursive: true, mode: 0o700 })
}
