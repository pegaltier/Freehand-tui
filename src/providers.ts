import { readFileSync } from "node:fs"
import { extname } from "node:path"
import { type Credential, type ProviderName } from "./config.ts"
import { partsOf, type Message, type ToolCall } from "./transcript.ts"
import type { Usage } from "./meter.ts"

export interface Request {
  model: string
  system: string
  messages: Message[]
  effort?: "low" | "medium" | "high"
  signal?: AbortSignal
  onText?: (delta: string) => void
  onThinking?: (delta: string) => void
}

export interface Reply {
  text: string
  calls: ToolCall[]
  usage: Usage
}

export interface Provider {
  name: ProviderName
  complete(req: Request): Promise<Reply>
  models?(): Promise<string[]>
}

export const BASH_SCHEMA = {
  type: "object",
  properties: {
    command: { type: "string", description: "The shell command to run." },
    timeout: { type: "number", description: "Seconds to wait before the command is killed. Set it per command." },
    detach: { type: "boolean", description: "Run in the background and return at once with the pid and a log file." },
  },
  required: ["command"],
} as const

const BASH_DESCRIPTION =
  "Run a command in a bash shell in the session's working directory. You choose the timeout; detach for long jobs."

export class ProviderError extends Error {
  status: number
  constructor(message: string, status = 0) {
    super(message)
    this.status = status
  }
}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
}

function loadImage(path: string): { media: string; data: string } | null {
  try {
    const media = IMAGE_TYPES[extname(path).toLowerCase()] ?? "image/png"
    return { media, data: readFileSync(path).toString("base64") }
  } catch {
    return null
  }
}

async function* sse(res: Response): AsyncGenerator<{ event: string; data: string }> {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n")
    let i: number
    while ((i = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, i)
      buffer = buffer.slice(i + 2)
      let event = "message"
      const data: string[] = []
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim()
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
      }
      if (data.length) yield { event, data: data.join("\n") }
    }
  }
}

async function post(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 600)
    throw new ProviderError(`${res.status} ${res.statusText}: ${detail}`, res.status)
  }
  return res
}

/** Retries rate limits and server errors a few times, with backoff. */
export async function withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal, tries = 4): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (e) {
      const status = e instanceof ProviderError ? e.status : 0
      const retryable = status === 429 || status >= 500 || (status === 0 && e instanceof TypeError)
      if (!retryable || attempt >= tries - 1 || signal?.aborted) throw e
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt))
    }
  }
}

const parseArgs = (raw: string): ToolCall["args"] => {
  try {
    return JSON.parse(raw || "{}")
  } catch {
    return { command: raw }
  }
}

// ---------------------------------------------------------------------------------------------
// OpenAI Responses

export function toResponsesInput(messages: Message[]): unknown[] {
  const input: unknown[] = []
  for (const m of messages) {
    if (m.role === "user") {
      const content = partsOf(m.content).flatMap((p): object[] => {
        if (p.type === "text") return [{ type: "input_text", text: p.text }]
        const img = loadImage(p.path)
        return img ? [{ type: "input_image", image_url: `data:${img.media};base64,${img.data}` }] : []
      })
      input.push({ role: "user", content })
    } else if (m.role === "assistant") {
      if (m.text) input.push({ role: "assistant", content: [{ type: "output_text", text: m.text }] })
      for (const c of m.calls) {
        input.push({ type: "function_call", call_id: c.id, name: c.name, arguments: JSON.stringify(c.args) })
      }
    } else {
      input.push({ type: "function_call_output", call_id: m.callId, output: m.output })
    }
  }
  return input
}

export function openaiResponses(cred: Credential, base = "https://api.openai.com/v1"): Provider {
  return {
    name: "openai",
    async models() {
      const res = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${cred.key}` } })
      const body = (await res.json()) as { data?: { id: string }[] }
      return (body.data ?? []).map((m) => m.id).sort()
    },
    async complete(req) {
      const body: Record<string, unknown> = {
        model: req.model,
        instructions: req.system,
        input: toResponsesInput(req.messages),
        tools: [{ type: "function", name: "bash", description: BASH_DESCRIPTION, parameters: BASH_SCHEMA }],
        stream: true,
        store: false,
      }
      if (req.effort) body.reasoning = { effort: req.effort }
      const res = await withRetry(
        () => post(`${base}/responses`, { authorization: `Bearer ${cred.key}` }, body, req.signal),
        req.signal,
      )
      let text = ""
      const calls: ToolCall[] = []
      let usage: Usage = { input: 0, cached: 0, output: 0 }
      for await (const { data } of sse(res)) {
        if (data === "[DONE]") break
        const ev = JSON.parse(data) as any
        switch (ev.type) {
          case "response.output_text.delta":
            text += ev.delta
            req.onText?.(ev.delta)
            break
          case "response.reasoning_summary_text.delta":
            req.onThinking?.(ev.delta)
            break
          case "response.output_item.done":
            if (ev.item?.type === "function_call") {
              calls.push({ id: ev.item.call_id, name: ev.item.name, args: parseArgs(ev.item.arguments) })
            }
            break
          case "response.completed": {
            const u = ev.response?.usage
            if (u) {
              usage = {
                input: u.input_tokens ?? 0,
                cached: u.input_tokens_details?.cached_tokens ?? 0,
                output: u.output_tokens ?? 0,
              }
            }
            break
          }
          case "response.failed":
          case "error":
            throw new ProviderError(ev.response?.error?.message ?? ev.message ?? "response failed")
        }
      }
      return { text, calls, usage }
    },
  }
}

// ---------------------------------------------------------------------------------------------
// Anthropic Messages

export function toAnthropicMessages(messages: Message[]): unknown[] {
  const out: { role: "user" | "assistant"; content: any[] }[] = []
  const push = (role: "user" | "assistant", blocks: any[]) => {
    const last = out[out.length - 1]
    if (last && last.role === role) last.content.push(...blocks)
    else out.push({ role, content: blocks })
  }
  for (const m of messages) {
    if (m.role === "user") {
      const blocks = partsOf(m.content).flatMap((p): object[] => {
        if (p.type === "text") return p.text ? [{ type: "text", text: p.text }] : []
        const img = loadImage(p.path)
        return img ? [{ type: "image", source: { type: "base64", media_type: img.media, data: img.data } }] : []
      })
      push("user", blocks)
    } else if (m.role === "assistant") {
      const blocks: any[] = []
      if (m.text) blocks.push({ type: "text", text: m.text })
      for (const c of m.calls) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: c.args })
      push("assistant", blocks)
    } else {
      push("user", [{ type: "tool_result", tool_use_id: m.callId, content: m.output || "(no output)" }])
    }
  }
  // tool_result blocks must lead the user turn
  for (const m of out) {
    if (m.role === "user") m.content.sort((a, b) => Number(b.type === "tool_result") - Number(a.type === "tool_result"))
  }
  return out
}

export function anthropic(cred: Credential, base = "https://api.anthropic.com/v1"): Provider {
  return {
    name: "anthropic",
    async models() {
      const res = await fetch(`${base}/models?limit=100`, {
        headers: { "x-api-key": cred.key, "anthropic-version": "2023-06-01" },
      })
      const body = (await res.json()) as { data?: { id: string }[] }
      return (body.data ?? []).map((m) => m.id)
    },
    async complete(req) {
      const budget = { low: 2048, medium: 8192, high: 24576 }
      const body: Record<string, unknown> = {
        model: req.model,
        system: req.system,
        max_tokens: req.effort ? budget[req.effort] + 16384 : 32768,
        messages: toAnthropicMessages(req.messages),
        tools: [{ name: "bash", description: BASH_DESCRIPTION, input_schema: BASH_SCHEMA }],
        stream: true,
      }
      if (req.effort) body.thinking = { type: "enabled", budget_tokens: budget[req.effort] }
      const res = await withRetry(
        () =>
          post(
            `${base}/messages`,
            { "x-api-key": cred.key, "anthropic-version": "2023-06-01" },
            body,
            req.signal,
          ),
        req.signal,
      )
      let text = ""
      const calls: ToolCall[] = []
      const pending = new Map<number, { id: string; name: string; json: string }>()
      const usage: Usage = { input: 0, cached: 0, output: 0 }
      for await (const { data } of sse(res)) {
        const ev = JSON.parse(data) as any
        if (ev.type === "message_start") {
          const u = ev.message?.usage ?? {}
          const cached = u.cache_read_input_tokens ?? 0
          usage.cached = cached
          usage.input = (u.input_tokens ?? 0) + cached + (u.cache_creation_input_tokens ?? 0)
        } else if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
          pending.set(ev.index, { id: ev.content_block.id, name: ev.content_block.name, json: "" })
        } else if (ev.type === "content_block_delta") {
          const d = ev.delta
          if (d.type === "text_delta") {
            text += d.text
            req.onText?.(d.text)
          } else if (d.type === "thinking_delta") req.onThinking?.(d.thinking)
          else if (d.type === "input_json_delta") {
            const p = pending.get(ev.index)
            if (p) p.json += d.partial_json
          }
        } else if (ev.type === "content_block_stop") {
          const p = pending.get(ev.index)
          if (p) {
            calls.push({ id: p.id, name: p.name, args: parseArgs(p.json) })
            pending.delete(ev.index)
          }
        } else if (ev.type === "message_delta") {
          usage.output = ev.usage?.output_tokens ?? usage.output
        } else if (ev.type === "error") {
          throw new ProviderError(ev.error?.message ?? "stream error")
        }
      }
      return { text, calls, usage }
    },
  }
}

// ---------------------------------------------------------------------------------------------
// OpenAI-compatible Chat Completions

export function toChatMessages(system: string, messages: Message[]): unknown[] {
  const out: unknown[] = [{ role: "system", content: system }]
  for (const m of messages) {
    if (m.role === "user") {
      const parts = partsOf(m.content).flatMap((p): object[] => {
        if (p.type === "text") return [{ type: "text", text: p.text }]
        const img = loadImage(p.path)
        return img ? [{ type: "image_url", image_url: { url: `data:${img.media};base64,${img.data}` } }] : []
      })
      out.push({ role: "user", content: parts })
    } else if (m.role === "assistant") {
      const msg: Record<string, unknown> = { role: "assistant", content: m.text || null }
      if (m.calls.length) {
        msg.tool_calls = m.calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        }))
      }
      out.push(msg)
    } else {
      out.push({ role: "tool", tool_call_id: m.callId, content: m.output })
    }
  }
  return out
}

export function openaiChat(
  cred: Credential,
  base: string,
  opts: { name?: Provider["name"]; headers?: Record<string, string> } = {},
): Provider {
  const root = base.replace(/\/$/, "")
  const extra = opts.headers ?? {}
  return {
    name: opts.name ?? "openai-chat",
    async models() {
      const res = await fetch(`${root}/models`, { headers: { authorization: `Bearer ${cred.key}`, ...extra } })
      const body = (await res.json()) as { data?: { id: string }[] }
      return (body.data ?? []).map((m) => m.id).sort()
    },
    async complete(req) {
      const body: Record<string, unknown> = {
        model: req.model,
        messages: toChatMessages(req.system, req.messages),
        tools: [{ type: "function", function: { name: "bash", description: BASH_DESCRIPTION, parameters: BASH_SCHEMA } }],
        stream: true,
        stream_options: { include_usage: true },
      }
      if (req.effort) body.reasoning_effort = req.effort
      const headers: Record<string, string> = cred.key ? { authorization: `Bearer ${cred.key}`, ...extra } : { ...extra }
      const res = await withRetry(() => post(`${root}/chat/completions`, headers, body, req.signal), req.signal)
      let text = ""
      const acc = new Map<number, { id: string; name: string; args: string }>()
      let usage: Usage = { input: 0, cached: 0, output: 0 }
      for await (const { data } of sse(res)) {
        if (data === "[DONE]") break
        const ev = JSON.parse(data) as any
        if (ev.usage) {
          usage = {
            input: ev.usage.prompt_tokens ?? 0,
            cached: ev.usage.prompt_tokens_details?.cached_tokens ?? 0,
            output: ev.usage.completion_tokens ?? 0,
          }
        }
        const delta = ev.choices?.[0]?.delta
        if (!delta) continue
        if (delta.content) {
          text += delta.content
          req.onText?.(delta.content)
        }
        if (delta.reasoning_content) req.onThinking?.(delta.reasoning_content)
        for (const tc of delta.tool_calls ?? []) {
          const cur = acc.get(tc.index) ?? { id: "", name: "", args: "" }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.name += tc.function.name
          if (tc.function?.arguments) cur.args += tc.function.arguments
          acc.set(tc.index, cur)
        }
      }
      const calls = [...acc.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([i, c]) => ({ id: c.id || `call_${i}`, name: c.name || "bash", args: parseArgs(c.args) }))
      return { text, calls, usage }
    },
  }
}

export function createProvider(
  name: ProviderName,
  cred: Credential,
  opts: { apiBase?: string } = {},
): Provider {
  if (name === "anthropic") return anthropic(cred, opts.apiBase)
  if (name === "openai-chat") {
    if (!opts.apiBase) throw new Error("--provider openai-chat needs --api-base <url> (or api_base in config.json)")
    return openaiChat(cred, opts.apiBase)
  }
  if (name === "openrouter") {
    return openaiChat(cred, opts.apiBase || "https://openrouter.ai/api/v1", {
      name,
      headers: { "http-referer": "https://github.com/pegaltier/freehand-tui", "x-title": "freehand-tui" },
    })
  }
  if (name === "copilot") {
    return openaiChat(cred, opts.apiBase || "https://api.githubcopilot.com", {
      name,
      headers: {
        "copilot-integration-id": "copilot-developer-cli",
        "editor-version": "freehand-tui/0.1.0",
        "openai-intent": "conversation-agent",
      },
    })
  }
  return openaiResponses(cred, opts.apiBase)
}
