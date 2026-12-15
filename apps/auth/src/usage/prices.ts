// Spend (V9, program projects/runner/notebooks/server.md "Spend (V9)"): what reported tokens cost, in
// notional USD at Anthropic's list prices. Notional: githost bills nobody for it. Amounts are
// integer micro-dollars (1 USD = 1_000_000), so sums never drift. Ported from the gateway's
// src/runners/prices.ts.
import type * as Session from "../session/session.ts";

/** One USD in micro-dollars. */
const USD = 1_000_000;

/** A model's list prices, USD per million tokens (so micro-dollars per token). */
interface Price {
  readonly input: number;
  readonly output: number;
  /** A prompt-cache read. */
  readonly cacheRead: number;
  /** A prompt-cache write kept five minutes: 1.25× input. */
  readonly cacheWrite: number;
  /** One kept an hour: 2× input. */
  readonly cacheWrite1h: number;
}

/** A model's price, and whether githost knew it (false: priced at the dearest). */
interface Priced {
  readonly price: Price;
  readonly known: boolean;
}

const price = (input: number, output: number, cacheRead: number): Price => ({
  input,
  output,
  cacheRead,
  cacheWrite: input * 1.25,
  cacheWrite1h: input * 2,
});

/**
 * List prices by model id prefix, as of 2026-12-15 (platform.claude.com/docs/en/about-claude/pricing),
 * longest first. A reported id matches with a platform's prefix (`us.anthropic.`), a date
 * (`-20251001`, `@20251001`) or a `[1m]` after it; anything else is another model.
 */
const LISTED: readonly (readonly [string, Price])[] = [
  ["claude-fable-5-2", price(8, 40, 0.2)],
  ["claude-mythos-5-2", price(8, 40, 0.2)],
  ["claude-fable-5-1", price(10, 50, 0.25)],
  ["claude-mythos-5-1", price(10, 50, 0.25)],
  ["claude-fable-5", price(10, 50, 1)],
  ["claude-mythos-5", price(10, 50, 1)],
  ["claude-opus-5-5", price(4, 20, 0.2)],
  ["claude-opus-5", price(5, 25, 0.5)],
  ["claude-opus-4-8", price(5, 25, 0.5)],
  ["claude-opus-4-7", price(5, 25, 0.5)],
  ["claude-opus-4-6", price(5, 25, 0.5)],
  ["claude-opus-4-5", price(5, 25, 0.5)],
  ["claude-opus-4-1", price(15, 75, 1.5)],
  ["claude-opus-4", price(15, 75, 1.5)],
  ["claude-sonnet-5-5", price(2, 10, 0.1)],
  ["claude-sonnet-5", price(2, 10, 0.2)],
  ["claude-sonnet-4-6", price(3, 15, 0.3)],
  ["claude-sonnet-4-5", price(3, 15, 0.3)],
  ["claude-sonnet-4", price(3, 15, 0.3)],
  ["claude-haiku-5-5", price(0.1, 0.5, 0.01)],
  ["claude-haiku-4-5", price(1, 5, 0.1)],
];
const PRICES = LISTED.toSorted((a, b) => b[0].length - a[0].length);

/** The dearest model still offered to everyone: what an unknown one is priced at, so a budget holds for a model newer than this list. */
const DEAREST: Price = price(10, 50, 1);

/** What may follow a model's id: a date, a context-window tag, a platform's version. */
const SUFFIX = /^(?:[-@]\d{8})?(?:\[[a-z0-9]+\])?(?:-v\d+(?::\d+)?)?$/;

/** A model's price, and whether it was known. */
function priceOf(model: string): Priced {
  const lc = model.toLowerCase();
  const at = lc.indexOf("claude-");
  const id = at < 0 ? lc : lc.slice(at);
  for (const [prefix, listed] of PRICES)
    if (id.startsWith(prefix) && SUFFIX.test(id.slice(prefix.length)))
      return { price: listed, known: true };
  return { price: DEAREST, known: false };
}

/** What `tokens` cost on `model`, in micro-dollars, rounded up: a budget never under-counts. */
function costMicros(
  model: string,
  tokens: Omit<Session.TurnTokens, "model">,
): number {
  const { price: listed } = priceOf(model);
  return Math.ceil(
    tokens.input * listed.input +
      tokens.output * listed.output +
      (tokens.cacheCreation - tokens.cacheCreation1h) * listed.cacheWrite +
      tokens.cacheCreation1h * listed.cacheWrite1h +
      tokens.cacheRead * listed.cacheRead,
  );
}

export type { Price, Priced };
export { DEAREST, PRICES, USD, costMicros, priceOf };
