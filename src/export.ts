import { formatCost, formatTokens } from "./meter.ts"
import type { Event, Session } from "./session.ts"

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

function inline(s: string): string {
  return esc(s)
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" rel="noopener">$1</a>')
}

/** A small Markdown subset: fenced code, headings, lists, paragraphs and inline styles. */
export function markdownToHtml(src: string): string {
  const out: string[] = []
  const lines = src.split("\n")
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const fence = /^```(\w*)/.exec(line)
    if (fence) {
      const code: string[] = []
      i++
      while (i < lines.length && !lines[i]!.startsWith("```")) code.push(lines[i++]!)
      i++
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`)
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      out.push(`<h${h[1]!.length}>${inline(h[2]!)}</h${h[1]!.length}>`)
      i++
      continue
    }
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line)
      const items: string[] = []
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i]!)) {
        items.push(`<li>${inline(lines[i]!.replace(/^\s*([-*]|\d+\.)\s+/, ""))}</li>`)
        i++
      }
      out.push(`<${ordered ? "ol" : "ul"}>${items.join("")}</${ordered ? "ol" : "ul"}>`)
      continue
    }
    if (!line.trim()) {
      i++
      continue
    }
    const para: string[] = []
    while (i < lines.length && lines[i]!.trim() && !lines[i]!.startsWith("```") && !/^#{1,6}\s/.test(lines[i]!)) {
      para.push(lines[i++]!)
    }
    out.push(`<p>${inline(para.join("\n")).replace(/\n/g, "<br>")}</p>`)
  }
  return out.join("\n")
}

function render(e: Event): string {
  switch (e.t) {
    case "turn":
      return `<section class="user"><div class="who">You</div>${markdownToHtml(e.text)}</section>`
    case "assistant":
      return `<section class="assistant">${markdownToHtml(e.text)}</section>`
    case "thinking":
      return `<details class="thinking"><summary>Thinking</summary>${markdownToHtml(e.text)}</details>`
    case "command": {
      const status = e.exitCode === 0 || e.detached ? "ok" : "fail"
      return (
        `<details class="cmd ${status}"><summary><code>${esc(e.command.split("\n")[0]!.slice(0, 120))}</code>` +
        ` <span class="ms">${(e.ms / 1000).toFixed(1)}s</span></summary>` +
        `<pre>${esc(`$ ${e.command}\n${e.output}`)}</pre></details>`
      )
    }
    case "context":
      return `<div class="note">The model edited its context: ${formatTokens(e.before)} → ${formatTokens(e.after)} tokens</div>`
    case "meter":
      return `<div class="meter">${esc(e.line)}</div>`
    case "note":
      return `<div class="note">${esc(e.text)}</div>`
  }
}

const CSS = `
:root{color-scheme:light dark;--fg:#1d1d1f;--bg:#fff;--mut:#6b6b70;--line:#e2e2e6;--acc:#ff8a2a;--code:#f4f4f6}
@media(prefers-color-scheme:dark){:root{--fg:#ececf0;--bg:#0b0b0c;--mut:#9a9aa2;--line:#2a2a2e;--code:#17171a}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,sans-serif}
main{max-width:820px;margin:0 auto;padding:32px 20px 80px}
h1{font-size:20px;margin:0 0 4px}.sub{color:var(--mut);font-size:13px;margin-bottom:24px}
section.user{border-left:3px solid var(--acc);padding:2px 14px;margin:22px 0;background:var(--code)}
.who{font-size:12px;color:var(--mut);text-transform:uppercase;letter-spacing:.06em}
pre{background:var(--code);padding:10px 12px;overflow:auto;border-radius:6px;font-size:13px}
code{font-family:ui-monospace,Menlo,monospace;font-size:.92em}
details{margin:6px 0;color:var(--mut)}details.fail summary{color:#d33}
.ms,.meter,.note{color:var(--mut);font-size:12px}.meter{margin:2px 0 14px}.note{margin:8px 0;font-style:italic}
`

export function exportHtml(session: Session): string {
  const t = session.meta.totals
  const sub =
    `${esc(session.meta.cwd)} · ${esc(session.meta.model)} · ${t.turns} turns · ` +
    `${formatTokens(t.input + t.output)} tokens · ${formatCost(t.cost)}`
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${esc(session.meta.title || "Freehand session")}</title><style>${CSS}</style></head><body><main>` +
    `<h1>${esc(session.meta.title || "Freehand session")}</h1><div class="sub">${sub}</div>` +
    session.events.map(render).join("\n") +
    `</main></body></html>\n`
  )
}
