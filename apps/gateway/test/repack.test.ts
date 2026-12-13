// The geometric repack plan (src/packstore.ts).
import { describe, expect, it } from "vitest";
import {
  MAX_STREAM_PACKS,
  REPACK_MAX_BYTES,
  repackMax,
  repackPlan,
} from "../src/packstore";

type P = { bytes: number; duplicates: number };
const p = (bytes: number, duplicates = 0): P => ({ bytes, duplicates });
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => from + i);
/** xs[i], failing the test when the index is out of range. */
const at = <T>(xs: readonly T[], i: number): T => {
  const x = xs[i];
  if (x === undefined)
    throw new Error(`no element ${i} in a list of ${xs.length}`);
  return x;
};
const sum = (packs: P[], idx: number[]) =>
  idx.reduce((a, i) => a + at(packs, i).bytes, 0);

/** Apply a plan as the Repo DO does: drop the merged packs, append their merge (no overlaps). */
function apply(packs: P[], plan: number[]): P[] {
  const merged = sum(packs, plan);
  return [...packs.filter((_, i) => !plan.includes(i)), p(merged)];
}

describe("repackPlan", () => {
  it("does nothing at or under the limit without overlaps", () => {
    expect(repackPlan([])).toBeNull();
    expect(
      repackPlan(Array.from({ length: MAX_STREAM_PACKS }, () => p(10))),
    ).toBeNull();
  });

  it("merges past the limit, leaving at most the limit", () => {
    const packs = Array.from({ length: 20 }, () => p(10));
    const plan = repackPlan(packs)!;
    expect(plan).toEqual(range(at(plan, 0), 20));
    expect(at(plan, 0) + 1).toBeLessThanOrEqual(MAX_STREAM_PACKS);
  });

  it("keeps a big old pack and merges the small new ones", () => {
    const packs = [p(1_000_000), ...Array.from({ length: 9 }, () => p(100))];
    expect(repackPlan(packs)).toEqual(range(1, 10));
  });

  it("is geometric: the last kept pack is at least twice the merged pack", () => {
    const packs = [
      p(1000),
      p(400),
      p(300),
      ...Array.from({ length: 8 }, () => p(10)),
    ];
    const plan = repackPlan(packs)!;
    expect(plan).toEqual(range(3, 11));
    expect(at(packs, 2).bytes).toBeGreaterThanOrEqual(2 * sum(packs, plan));
  });

  it("takes in overlapping packs, even under the limit", () => {
    expect(repackPlan([p(1000), p(10), p(10, 1)])).toEqual([1, 2]);
    expect(repackPlan([p(10, 1)])).toEqual([0]);
  });
});

describe("repackPlan with a merge cap (LANDING #124)", () => {
  const CAP = 64;

  it("never merges more than the cap", () => {
    const packs = Array.from({ length: 20 }, () => p(20));
    const plan = repackPlan(packs, MAX_STREAM_PACKS, CAP)!;
    expect(sum(packs, plan)).toBeLessThanOrEqual(CAP);
    expect(plan.length).toBeGreaterThanOrEqual(2);
  });

  it("leaves frozen packs (over half the cap) out of every merge", () => {
    const packs = [p(500), p(33), ...Array.from({ length: 9 }, () => p(5))];
    const plan = repackPlan(packs, MAX_STREAM_PACKS, CAP)!;
    expect(plan).not.toContain(0);
    expect(plan).not.toContain(1);
    expect(sum(packs, plan)).toBeLessThanOrEqual(CAP);
  });

  it("keeps merging new small packs geometrically beside a frozen one", () => {
    // One frozen pack, then pushes of 1 arrive one by one: every merge stays under the cap,
    // never touches the frozen pack, and the unfrozen packs never exceed their share.
    let packs: P[] = [p(1000)];
    let merges = 0;
    for (let push = 0; push < 200; push++) {
      packs.push(p(1));
      for (
        let plan = repackPlan(packs, MAX_STREAM_PACKS, CAP);
        plan !== null;
        plan = repackPlan(packs, MAX_STREAM_PACKS, CAP)
      ) {
        expect(plan).not.toContain(0);
        expect(sum(packs, plan)).toBeLessThanOrEqual(CAP);
        packs = apply(packs, plan);
        merges++;
      }
      expect(at(packs, 0).bytes).toBe(1000);
      expect(
        packs.filter((x) => x.bytes <= CAP / 2).length,
      ).toBeLessThanOrEqual(MAX_STREAM_PACKS - 1);
    }
    expect(merges).toBeGreaterThan(10);
    // Total bytes are conserved (no overlaps), and merges froze some packs along the way.
    expect(packs.reduce((a, x) => a + x.bytes, 0)).toBe(1200);
    expect(packs.filter((x) => x.bytes > CAP / 2).length).toBeGreaterThan(1);
  });

  it("merges unfrozen packs that sit between frozen ones (none stranded)", () => {
    const packs = [
      p(10),
      p(10),
      p(40),
      p(10),
      p(10),
      p(40),
      p(10),
      p(10),
      p(10),
      p(10),
    ];
    const plan = repackPlan(packs, MAX_STREAM_PACKS, CAP)!;
    expect(plan).not.toContain(2);
    expect(plan).not.toContain(5);
    // The plan is a suffix of the unfrozen packs, wherever they sit.
    const unfrozen = [0, 1, 3, 4, 6, 7, 8, 9];
    expect(unfrozen.slice(unfrozen.indexOf(at(plan, 0)))).toEqual(plan);
  });

  it("stops (null) when frozen packs alone pass the stream limit and the unfrozen are within their share", () => {
    const frozen = Array.from({ length: MAX_STREAM_PACKS + 2 }, () => p(100));
    expect(
      repackPlan([...frozen, p(1), p(1), p(1)], MAX_STREAM_PACKS, CAP),
    ).toBeNull();
    // Their share is at least half the stream limit.
    const over = [
      ...frozen,
      ...Array.from({ length: MAX_STREAM_PACKS / 2 + 1 }, () => p(1)),
    ];
    expect(repackPlan(over, MAX_STREAM_PACKS, CAP)).not.toBeNull();
  });

  it("dedupes an overlapping unfrozen pack; ignores overlap in a frozen one it can't merge", () => {
    expect(repackPlan([p(100), p(10, 1)], MAX_STREAM_PACKS, CAP)).toEqual([1]);
    expect(repackPlan([p(100, 1), p(10)], MAX_STREAM_PACKS, CAP)).toBeNull();
  });

  it("reads the cap from the environment, else 4 GiB", () => {
    expect(repackMax({})).toBe(REPACK_MAX_BYTES);
    expect(REPACK_MAX_BYTES).toBe(4 * 2 ** 30);
    expect(repackMax({ REPACK_MAX_BYTES: "67108864" })).toBe(64 << 20);
    expect(repackMax({ REPACK_MAX_BYTES: "nonsense" })).toBe(REPACK_MAX_BYTES);
  });
});
