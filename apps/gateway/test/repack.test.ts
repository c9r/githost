// The geometric repack plan (src/packstore.ts).
import { describe, expect, it } from "vitest";
import {
  MAX_STREAM_PACKS,
  REPACK_MAX_BYTES,
  reclaimPick,
  reclaimVerdict,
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

describe("reclaimPick (the rewrite's trigger)", () => {
  const GiB = 2 ** 30;
  /** A scanned pack: bytes, live, unreachable (the rest duplicated), duplicated entries. */
  const l = (
    key: string,
    bytes: number,
    live: number,
    unreachable = 0,
    duplicates = bytes - live - unreachable > 0 ? 1 : 0,
  ) => ({ key, bytes, live, unreachable, duplicates });
  it("takes nothing from clean packs or small duplication in unfrozen ones", () => {
    expect(
      reclaimPick([l("a", GiB, 0.9 * GiB), l("b", 100, 50)], 4 * GiB),
    ).toBe(undefined);
    expect(reclaimPick([], 4 * GiB)).toBe(undefined);
  });
  it("takes any pack holding unreachable bytes, however few, the most first", () => {
    expect(reclaimPick([l("a", 4 * GiB, 4 * GiB - 1, 1)], 4 * GiB)).toBe("a");
    const packs = [
      l("a", 100, 10, 90),
      l("b", 3 * GiB, 3 * GiB - 1000, 1000),
      l("c", 3 * GiB, GiB),
    ];
    expect(reclaimPick(packs, 4 * GiB)).toBe("b");
  });
  it("then a frozen pack with any duplicates, however few", () => {
    const packs = [
      l("a", 3 * GiB, 3 * GiB),
      l("b", 3 * GiB, 3 * GiB - 10),
      l("c", GiB, 0.4 * GiB),
    ];
    expect(reclaimPick(packs, 4 * GiB)).toBe("b");
    // A duplicate of nothing but a few bytes still counts: the exact count says it overlaps.
    expect(reclaimPick([l("a", 3 * GiB, 3 * GiB, 0, 1)], 4 * GiB)).toBe("a");
    // Frozen and clean: nothing.
    expect(reclaimPick([l("a", 3 * GiB, 3 * GiB)], 4 * GiB)).toBe(undefined);
  });
  it("then a duplicated pack under half live, the most duplicated first", () => {
    const packs = [l("a", 100, 10), l("b", 3 * GiB, GiB), l("c", GiB, GiB)];
    expect(reclaimPick(packs, 4 * GiB)).toBe("b");
  });
  it("then the most duplicated pack once duplication passes an eighth of the live bytes", () => {
    const packs = [
      l("a", 2 * GiB, 1.5 * GiB),
      l("b", 2 * GiB, 1.4 * GiB),
      l("c", 2 * GiB, 2 * GiB),
    ];
    // 1.1 GiB duplicated of 4.9 GiB live: over 4.9 / 8, whatever the merge cap.
    expect(reclaimPick(packs, 2 * GiB)).toBe("b");
    expect(reclaimPick(packs, 64 * GiB)).toBe("b");
    const under = [l("a", 2 * GiB, 1.8 * GiB), l("c", 2 * GiB, 2 * GiB)];
    expect(reclaimPick(under, 4 * GiB)).toBe(undefined);
    expect(reclaimVerdict(under, 4 * GiB).why).toMatch(/^under threshold: /);
    expect(reclaimVerdict([], 4 * GiB)).toEqual({
      key: undefined,
      why: "nothing scanned",
    });
  });
  it("keeps up to the floor's duplication in a small repository, and no more", () => {
    const MiB = 2 ** 20;
    const kept = [l("a", 100 * MiB, 100 * MiB), l("b", 60 * MiB, 40 * MiB)];
    expect(reclaimPick(kept, 4 * GiB)).toBe(undefined);
    const taken = [l("a", 100 * MiB, 100 * MiB), l("b", 200 * MiB, 120 * MiB)];
    expect(reclaimPick(taken, 4 * GiB)).toBe("b");
  });
  it("in r1's shape (an old 1.2 GB pack, newer packs over half live that repeat part of it), converges to 9/8 of the content", () => {
    // r1 on the dogfood: 2.46 GB stored. Under the old trigger (rMax / 2 = 2 GiB of duplication)
    // none of this was taken; under max(live / 8, 64 MiB) the newer packs are, the most duplicated
    // first, until what's left is under the threshold.
    const G = 1e9;
    let packs = [
      l("old", 1.2 * G, 1.2 * G),
      ...Array.from({ length: 6 }, (_, i) =>
        l(`new${i}`, 0.21 * G, (0.11 + i * 0.001) * G),
      ),
    ];
    expect(packs.reduce((a, p) => a + p.bytes, 0)).toBeCloseTo(2.46 * G);
    const content = packs.reduce((a, p) => a + p.live, 0);
    let rewrites = 0;
    for (;;) {
      const k = reclaimPick(packs, 4 * GiB);
      if (k === undefined) break;
      rewrites++;
      packs = packs.map((p) => (p.key === k ? l(k, p.live, p.live) : p));
    }
    expect(rewrites).toBeGreaterThan(0);
    expect(packs.reduce((a, p) => a + p.bytes, 0)).toBeLessThanOrEqual(
      content * (9 / 8),
    );
  });
});
