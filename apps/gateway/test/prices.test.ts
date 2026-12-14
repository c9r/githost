// What reported tokens cost (V9, src/runners/prices.ts): list prices by model id, the longest
// prefix first; a date or `[1m]` suffix matches; an unknown model is priced at the dearest known,
// so a budget never under-counts; amounts are micro-dollars, rounded up.
import { describe, expect, it } from "vitest";
import { costMicros, DEAREST, priceOf } from "../src/runners/prices";

const t = (
  o: Partial<
    Record<"input" | "output" | "cacheCreation" | "cacheRead", number>
  >,
) => ({
  requests: 1,
  input: 0,
  output: 0,
  cacheCreation: 0,
  cacheRead: 0,
  ...o,
});

describe("prices", () => {
  it("prices a model by its id, the longest prefix first, suffixes and all", () => {
    expect(priceOf("claude-opus-5-5").price.input).toBe(4);
    expect(priceOf("claude-opus-5").price.input).toBe(5);
    expect(priceOf("claude-opus-5-5[1m]")).toMatchObject({ known: true });
    expect(priceOf("claude-haiku-4-5-20251001").price.output).toBe(5);
    expect(priceOf("claude-sonnet-4-6").price.input).toBe(3);
    expect(priceOf("claude-opus-5-50")).toMatchObject({ known: false });
    expect(priceOf("gpt-x")).toEqual({ price: DEAREST, known: false });
  });

  it("costs each kind of token at its rate, in micro-dollars rounded up", () => {
    // Opus 5.5: $4 in, $20 out, $0.20 cache read, $5 cache write (1.25×).
    expect(
      costMicros(
        "claude-opus-5-5",
        t({ input: 1000, output: 100, cacheRead: 5000, cacheCreation: 300 }),
      ),
    ).toBe(4000 + 2000 + 1000 + 1500);
    expect(costMicros("claude-haiku-5-5", t({ input: 10, output: 5 }))).toBe(4);
    expect(costMicros("mystery", t({ output: 1 }))).toBe(50);
  });
});
