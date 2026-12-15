// What a turn used as it's written to a budget's ledger (src/usage/usage.ts): one spend for each model,
// its helpers' with its own, priced, with its tokens by what they cost.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Session from "../src/session/session.ts";
import { spendsOf } from "../src/usage/usage.ts";

const used = (
  model: string,
  counts: Partial<Session.TurnTokens>,
): Session.TurnTokens => ({
  model,
  input: 0,
  output: 0,
  cacheCreation: 0,
  cacheRead: 0,
  cacheCreation1h: 0,
  ...counts,
});

void describe("spendsOf", () => {
  void it("counts cache writes with what's read afresh, and cache reads apart", () => {
    // Opus 5.5: $4 in, $5 and $8 cache writes, $0.20 cache read, $20 out.
    assert.deepEqual(
      spendsOf([
        used("claude-opus-5-5", {
          input: 10,
          cacheCreation: 300,
          cacheCreation1h: 200,
          cacheRead: 5000,
          output: 20,
        }),
      ]),
      [
        {
          model: "claude-opus-5-5",
          uncached: 310,
          cached: 5000,
          output: 20,
          microUsd: 40 + 500 + 1600 + 1000 + 400,
        },
      ],
    );
  });

  void it("is one spend for each model, whoever of the turn used it", () => {
    assert.deepEqual(
      spendsOf([
        used("claude-opus-5-5", { output: 20 }),
        used("mystery", { output: 1 }),
        used("claude-opus-5-5", { input: 5, output: 10 }),
      ]),
      [
        {
          model: "claude-opus-5-5",
          uncached: 5,
          cached: 0,
          output: 30,
          microUsd: 620,
        },
        { model: "mystery", uncached: 0, cached: 0, output: 1, microUsd: 50 },
      ],
    );
  });

  void it("is nothing for a turn that used nothing", () => {
    assert.deepEqual(spendsOf([]), []);
  });
});
