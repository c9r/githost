// Spend (V9, program projects/runner/notebooks/server.md "Spend"): what reported tokens cost, in
// notional USD at Anthropic's list prices. Notional: githost bills nobody for it. It prices what a
// session's plugin reported (usage-sql.ts), so it's as good as the report, and labeled reported.
// Amounts are integer micro-dollars (1 USD = 1_000_000), so sums never drift.
import type { Tokens } from "./usage-sql";

/** One USD in micro-dollars. */
export const USD = 1_000_000;

/** A model's list prices, USD per million tokens. */
export interface Price {
  readonly input: number;
  readonly output: number;
  /** A prompt-cache read. */
  readonly cacheRead: number;
  /** A prompt-cache write: the 5-minute TTL's 1.25× input (the plugin's report doesn't split TTLs). */
  readonly cacheWrite: number;
}

const p = (input: number, output: number, cacheRead: number): Price => ({
  input,
  output,
  cacheRead,
  cacheWrite: input * 1.25,
});

/**
 * List prices by model id prefix, as of 2026-11 (the claude-api skill's table, cached 2026-11-03),
 * longest first. A reported id matches with a platform's prefix (`us.anthropic.`), a date
 * (`-20251001`, `@20251001`) or a `[1m]` after it; anything else is another model.
 */
export const PRICES: readonly (readonly [string, Price])[] = (
  [
    ["claude-fable-5-2", p(8, 40, 0.2)],
    ["claude-mythos-5-2", p(8, 40, 0.2)],
    ["claude-fable-5-1", p(10, 50, 0.25)],
    ["claude-mythos-5-1", p(10, 50, 0.25)],
    ["claude-fable-5", p(10, 50, 1)],
    ["claude-mythos-5", p(10, 50, 1)],
    ["claude-opus-5-5", p(4, 20, 0.2)],
    ["claude-opus-5", p(5, 25, 0.5)],
    ["claude-opus-4-8", p(5, 25, 0.5)],
    ["claude-opus-4-7", p(5, 25, 0.5)],
    ["claude-opus-4-6", p(5, 25, 0.5)],
    ["claude-opus-4-5", p(5, 25, 0.5)],
    ["claude-sonnet-5-5", p(2, 10, 0.1)],
    ["claude-sonnet-5", p(2, 10, 0.2)],
    ["claude-sonnet-4-6", p(3, 15, 0.3)],
    ["claude-sonnet-4-5", p(3, 15, 0.3)],
    ["claude-sonnet-4", p(3, 15, 0.3)],
    ["claude-haiku-5-5", p(0.1, 0.5, 0.01)],
    ["claude-haiku-4-5", p(1, 5, 0.1)],
  ] as const
)
  .slice()
  .sort((a, b) => b[0].length - a[0].length);

/** The dearest known model: what an unknown one is priced at, so a budget never under-counts. */
export const DEAREST: Price = p(10, 50, 1);

/** What may follow a model's id: a date, a context-window tag, a platform's version. */
const SUFFIX = /^(?:[-@]\d{8})?(?:\[[a-z0-9]+\])?(?:-v\d+(?::\d+)?)?$/;

/** A model's price, and whether it was known (false: priced at DEAREST). */
export function priceOf(model: string): { price: Price; known: boolean } {
  const lc = model.toLowerCase();
  const at = lc.indexOf("claude-");
  const m = at < 0 ? lc : lc.slice(at);
  for (const [id, price] of PRICES)
    if (m.startsWith(id) && SUFFIX.test(m.slice(id.length)))
      return { price, known: true };
  return { price: DEAREST, known: false };
}

/** What `t` cost on `model`, in micro-dollars (rounded up: a budget never under-counts). */
export function costMicros(model: string, t: Tokens): number {
  const { price } = priceOf(model);
  // USD per MTok is micro-dollars per token.
  return Math.ceil(
    t.input * price.input +
      t.output * price.output +
      t.cacheCreation * price.cacheWrite +
      t.cacheRead * price.cacheRead,
  );
}

/** USD for the API, from micro-dollars: at most 6 decimals. */
export const usd = (micros: number): number => micros / USD;

/** Micro-dollars from a USD amount the API took, or null when it isn't one. */
export function microsOf(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const m = Math.round(v * USD);
  return Number.isSafeInteger(m) ? m : null;
}
