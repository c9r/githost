// What a turn or a call to Claude used, as it goes on a budget's ledger: one spend for each model, at
// Anthropic's list prices (prices.ts), its tokens by what they cost: read afresh, read from the
// cache, or written.
import type * as Session from "../session/session.ts";
import { costMicros } from "./prices.ts";

/** What one model used in a turn or a call. */
interface UsageSpend extends Session.ModelTokens {
  readonly microUsd: number;
}

/** A turn's use by model, priced: the helpers' with the main conversation's. */
function spendsOf(usage: readonly Session.TurnTokens[]): UsageSpend[] {
  const sums = new Map<string, UsageSpend>();
  for (const m of usage) {
    const was = sums.get(m.model);
    sums.set(m.model, {
      model: m.model,
      uncached: (was?.uncached ?? 0) + m.input + m.cacheCreation,
      cached: (was?.cached ?? 0) + m.cacheRead,
      output: (was?.output ?? 0) + m.output,
      microUsd: (was?.microUsd ?? 0) + costMicros(m.model, m),
    });
  }
  return [...sums.values()];
}

export type { UsageSpend as Spend };
export { spendsOf };
