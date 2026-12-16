// What reported tokens cost (V9, src/usage/prices.ts): list prices by model id, the longest prefix
// first; a platform prefix, a date or a `[1m]` suffix matches; an unknown model is priced at the
// dearest known, so a budget never under-counts; amounts are micro-dollars, rounded up.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Session from "../src/session/session.ts";
import { DEAREST, PRICES, costMicros, priceOf } from "../src/usage/prices.ts";

const tokens = (
  counts: Partial<Omit<Session.TurnTokens, "model">>,
): Omit<Session.TurnTokens, "model"> => ({
  input: 0,
  output: 0,
  cacheCreation: 0,
  cacheRead: 0,
  cacheCreation1h: 0,
  ...counts,
});

void describe("prices", () => {
  void it("lists the longest prefix first, so a longer id is never priced as its prefix", () => {
    const lengths = PRICES.map(([id]) => id.length);
    assert.deepEqual(
      lengths,
      lengths.toSorted((a, b) => b - a),
    );
    assert.equal(priceOf("claude-opus-5-5").price.input, 4);
    assert.equal(priceOf("claude-opus-5").price.input, 5);
  });

  void it("matches an id with a platform prefix, a date or a context tag after it", () => {
    for (const model of [
      "claude-opus-5-5[1m]",
      "us.anthropic.claude-opus-5-5",
      "claude-opus-5-5@20260101",
      "CLAUDE-OPUS-5-5-20260101",
    ])
      assert.equal(priceOf(model).known, true, model);
    assert.equal(priceOf("claude-haiku-4-5-20251001").price.output, 5);
  });

  void it("prices another model at the dearest known, and says it didn't know it", () => {
    assert.deepEqual(priceOf("claude-opus-5-50"), {
      price: DEAREST,
      known: false,
    });
    assert.deepEqual(priceOf("gpt-x"), { price: DEAREST, known: false });
  });

  void it("costs each kind of token at its rate, cache writes at 1.25× input", () => {
    // Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 cache write.
    assert.equal(
      costMicros(
        "claude-opus-5-5",
        tokens({
          input: 1000,
          output: 100,
          cacheRead: 5000,
          cacheCreation: 300,
        }),
      ),
      4000 + 2000 + 1000 + 1500,
    );
  });

  void it("costs the part of the cache writes kept an hour at 2× input", () => {
    // Opus 5.5: 100 at $5 and 200 at $8.
    assert.equal(
      costMicros(
        "claude-opus-5-5",
        tokens({ cacheCreation: 300, cacheCreation1h: 200 }),
      ),
      500 + 1600,
    );
  });

  void it("rounds a fraction of a micro-dollar up", () => {
    // Haiku 5.5: 10 × 0.1 + 5 × 0.5 = 3.5.
    assert.equal(
      costMicros("claude-haiku-5-5", tokens({ input: 10, output: 5 })),
      4,
    );
    assert.equal(costMicros("mystery", tokens({ output: 1 })), 50);
  });

  void it("costs nothing for no tokens", () => {
    assert.equal(costMicros("claude-opus-5-5", tokens({})), 0);
  });
});
