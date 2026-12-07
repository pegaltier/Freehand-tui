export interface Usage {
  input: number
  cached: number
  output: number
}

export interface Price {
  input: number
  cached?: number
  output: number
}

// USD per million tokens. Longest matching prefix wins; override with `prices` in config.json.
export const PRICES: Record<string, Price> = {
  "gpt-5": { input: 1.25, cached: 0.125, output: 10 },
  "gpt-5-mini": { input: 0.25, cached: 0.025, output: 2 },
  "gpt-5-nano": { input: 0.05, cached: 0.005, output: 0.4 },
  "gpt-4.1": { input: 2, cached: 0.5, output: 8 },
  "gpt-4.1-mini": { input: 0.4, cached: 0.1, output: 1.6 },
  "gpt-4o": { input: 2.5, cached: 1.25, output: 10 },
  "o3": { input: 2, cached: 0.5, output: 8 },
  "o4-mini": { input: 1.1, cached: 0.275, output: 4.4 },
  "claude-opus-4": { input: 15, cached: 1.5, output: 75 },
  "claude-sonnet-4": { input: 3, cached: 0.3, output: 15 },
  "claude-haiku-4": { input: 1, cached: 0.1, output: 5 },
  "claude-3-5-haiku": { input: 0.8, cached: 0.08, output: 4 },
}

export const CONTEXT_WINDOWS: Record<string, number> = {
  "gpt-5": 400_000,
  "gpt-4.1": 1_000_000,
  "gpt-4o": 128_000,
  "o3": 200_000,
  "o4-mini": 200_000,
  "claude": 200_000,
}

function lookup<T>(table: Record<string, T>, model: string): T | undefined {
  const name = model.toLowerCase().split("/").pop() ?? model
  let best: string | undefined
  for (const key of Object.keys(table)) {
    if (name.startsWith(key) && (!best || key.length > best.length)) best = key
  }
  return best ? table[best] : undefined
}

export function priceOf(model: string, overrides?: Record<string, Price>): Price | undefined {
  return (overrides && lookup(overrides, model)) || lookup(PRICES, model)
}

export function contextWindow(model: string): number {
  return lookup(CONTEXT_WINDOWS, model) ?? 128_000
}

export function costOf(model: string, usage: Usage, overrides?: Record<string, Price>): number {
  const price = priceOf(model, overrides)
  if (!price) return 0
  const fresh = Math.max(0, usage.input - usage.cached)
  const cached = price.cached ?? price.input
  return (fresh * price.input + usage.cached * cached + usage.output * price.output) / 1_000_000
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`
  return `${(n / 1_000_000).toFixed(2)}M`
}

export function formatCost(usd: number): string {
  if (usd === 0) return "$0"
  return usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`
}

export interface Totals {
  turns: number
  input: number
  cached: number
  output: number
  cost: number
  elapsedMs: number
  context: number
}

export function emptyTotals(): Totals {
  return { turns: 0, input: 0, cached: 0, output: 0, cost: 0, elapsedMs: 0, context: 0 }
}

export function addUsage(
  totals: Totals,
  usage: Usage,
  model: string,
  elapsedMs: number,
  overrides?: Record<string, Price>,
): Totals {
  return {
    turns: totals.turns + 1,
    input: totals.input + usage.input,
    cached: totals.cached + usage.cached,
    output: totals.output + usage.output,
    cost: totals.cost + costOf(model, usage, overrides),
    elapsedMs: totals.elapsedMs + elapsedMs,
    context: usage.input,
  }
}

// The one line the model sees after every turn.
export function meterLine(totals: Totals): string {
  const tokens = totals.input + totals.output
  const cachedShare = totals.input > 0 ? Math.round((totals.cached / totals.input) * 100) : 0
  return (
    `[meter] turn ${totals.turns} | context ${formatTokens(totals.context)} | ` +
    `tokens ${formatTokens(tokens)} (${cachedShare}% cached) | cost ${formatCost(totals.cost)} | ` +
    `elapsed ${formatDuration(totals.elapsedMs)}`
  )
}
