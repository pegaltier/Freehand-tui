import { spawn } from "node:child_process"
import type { McpServer } from "./config.ts"

// A minimal MCP client for `freehand mcp tools|call`. Freehand gives the model one tool, bash,
// and a server is reached with a command; only tools are asked of a server.

const PROTOCOL = "2025-06-18"

function expand(value: string, env = process.env): string {
  return value.replace(/\$\{(\w+)\}/g, (_, name: string) => env[name] ?? "")
}

interface Rpc {
  id?: number
  result?: unknown
  error?: { message: string }
}

interface Transport {
  request(method: string, params?: unknown): Promise<unknown>
  notify(method: string, params?: unknown): Promise<void>
  close(): void
}

function stdioTransport(server: McpServer): Transport {
  const [cmd, ...args] = server.command ?? []
  if (!cmd) throw new Error("server has no command")
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  for (const [k, v] of Object.entries(server.env ?? {})) env[k] = expand(v)
  const child = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "inherit"] })
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  let buffer = ""
  let next = 1
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8")
    let nl: number
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      let msg: Rpc
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (msg.id !== undefined && waiting.has(msg.id)) {
        const w = waiting.get(msg.id)!
        waiting.delete(msg.id)
        msg.error ? w.reject(new Error(msg.error.message)) : w.resolve(msg.result)
      } else if (msg.id !== undefined) {
        // a server's own requests (sampling, roots, elicitation) are declined
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not supported" } }) + "\n")
      }
    }
  })
  child.on("close", () => {
    for (const w of waiting.values()) w.reject(new Error("server closed"))
    waiting.clear()
  })
  child.on("error", (e) => {
    for (const w of waiting.values()) w.reject(e)
  })
  return {
    request(method, params) {
      const id = next++
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject })
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      })
    },
    async notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n")
    },
    close() {
      child.stdin.end()
      child.kill()
    },
  }
}

function httpTransport(server: McpServer): Transport {
  const url = expand(server.url ?? "")
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(server.headers ?? {})) headers[k] = expand(v)
  let session = ""
  let next = 1
  const send = async (body: unknown, wantsReply: boolean) => { // scriptc-allow SC6107
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL,
        ...(session ? { "mcp-session-id": session } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    })
    session = res.headers.get("mcp-session-id") ?? session
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`) // scriptc-allow SC6107
    if (!wantsReply) return undefined
    const text = await res.text()
    const type = res.headers.get("content-type") ?? ""
    const payload = type.includes("text/event-stream")
      ? text
          .split("\n\n")
          .map((b) => b.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join(""))
          .filter(Boolean)
          .map((j) => JSON.parse(j) as Rpc)
          .find((m) => m.id === (body as { id: number }).id)
      : (JSON.parse(text) as Rpc)
    if (!payload) throw new Error("no reply")
    if (payload.error) throw new Error(payload.error.message)
    return payload.result
  }
  return {
    request: (method, params) => send({ jsonrpc: "2.0", id: next++, method, params }, true), // scriptc-allow SC6107
    notify: async (method, params) => void (await send({ jsonrpc: "2.0", method, params }, false)), // scriptc-allow SC6107
    close() {},
  }
}

export async function withServer<T>(server: McpServer, fn: (t: Transport) => Promise<T>): Promise<T> { // scriptc-allow SC6107
  const t = server.url ? httpTransport(server) : stdioTransport(server)
  try {
    await t.request("initialize", {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "freehand-tui", version: "0.1.0" },
    })
    await t.notify("notifications/initialized")
    return await fn(t)
  } finally {
    t.close()
  }
}

export interface McpTool {
  name: string
  description?: string
  inputSchema?: unknown
}

export async function listTools(server: McpServer): Promise<McpTool[]> {
  return withServer(server, async (t) => { // scriptc-allow SC6107
    const tools: McpTool[] = []
    let cursor: string | undefined
    do {
      const r = (await t.request("tools/list", cursor ? { cursor } : {})) as { tools?: McpTool[]; nextCursor?: string }
      tools.push(...(r.tools ?? []))
      cursor = r.nextCursor
    } while (cursor)
    return tools
  })
}

export async function callTool(server: McpServer, name: string, args: unknown): Promise<string> {
  return withServer(server, async (t) => { // scriptc-allow SC6107
    const r = (await t.request("tools/call", { name, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean }
    const text = (r.content ?? [])
      .map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`))
      .join("\n")
    return r.isError ? `error: ${text}` : text
  })
}
