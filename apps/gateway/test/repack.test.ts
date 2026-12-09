// The geometric repack plan (src/packstore.ts).
import { describe, expect, it } from "vitest";
import { MAX_STREAM_PACKS, repackPlan } from "../src/packstore";

const p = (bytes: number, duplicates = 0) => ({ bytes, duplicates });

describe("repackPlan", () => {
  it("does nothing at or under the limit without overlaps", () => {
    expect(repackPlan([])).toBeNull();
    expect(repackPlan(Array.from({ length: MAX_STREAM_PACKS }, () => p(10)))).toBeNull();
  });

  it("merges past the limit, leaving at most the limit", () => {
    const packs = Array.from({ length: 20 }, () => p(10));
    const from = repackPlan(packs)!;
    expect(from + 1).toBeLessThanOrEqual(MAX_STREAM_PACKS);
  });

  it("keeps a big old pack and merges the small new ones", () => {
    const packs = [p(1_000_000), ...Array.from({ length: 9 }, () => p(100))];
    expect(repackPlan(packs)).toBe(1);
  });

  it("is geometric: the last kept pack is at least twice the merged pack", () => {
    const packs = [p(1000), p(400), p(300), ...Array.from({ length: 8 }, () => p(10))];
    const from = repackPlan(packs)!;
    const tail = packs.slice(from).reduce((a, x) => a + x.bytes, 0);
    expect(from).toBe(3);
    expect(packs[from - 1].bytes).toBeGreaterThanOrEqual(2 * tail);
  });

  it("takes in overlapping packs, even under the limit", () => {
    expect(repackPlan([p(1000), p(10), p(10, 1)])).toBe(1);
    expect(repackPlan([p(10, 1)])).toBe(0);
  });
});
