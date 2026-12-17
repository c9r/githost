// A fetch streamed from stored packs is one Worker request, whose CPU grows with its bytes: past
// MAX_STREAM_BYTES the plan answers undefined and the engine builds the pack instead.
import { describe, expect, it } from "vitest";
import { MAX_CONCAT_GETS, MAX_STREAM_BYTES } from "@githost/engine/contract";
import {
  MAX_CLONE_PACKS,
  MAX_STREAM_PACKS,
  REPACK_MAX_BYTES,
  mergedCut,
  cloneDeclined,
  planClone,
  planStream,
  reheadDeclined,
} from "../src/packs/plan.ts";
import type * as PacksSql from "../src/packs/packs-sql.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

/** A pushed pack of `bytes` whose cut builds `head` on `bottom`. */
function pack(
  key: string,
  bytes: number,
  bottom: string,
  head: string,
): PacksSql.Val {
  return {
    key,
    objects: 10,
    bytes,
    duplicates: 0,
    cut: { bottom: [bottom], heads: [head] },
    merged: null,
    hidden: false,
  };
}

describe("stream plans", () => {
  const half = MAX_STREAM_BYTES / 2;

  it("every pack a stream may read, each at the merge cap, fits the byte cap", () => {
    // At the defaults a clone streams rather than going to the engine. Raising a cap has to keep
    // this, and the byte cap's CPU within the stream Workers' limit (the engine's stream-cost test).
    expect(MAX_STREAM_PACKS * REPACK_MAX_BYTES).toBeLessThanOrEqual(
      MAX_STREAM_BYTES,
    );
  });

  it("a clone of packs up to MAX_STREAM_BYTES streams", () => {
    const packs = [pack("r/1", half, A, B), pack("r/2", half, B, C)];
    expect(planClone(packs)?.packs).toEqual(packs);
  });

  it("a clone of packs past MAX_STREAM_BYTES goes to the engine", () => {
    const packs = [pack("r/1", half, A, B), pack("r/2", half + 1, B, C)];
    expect(planClone(packs)).toBeUndefined();
  });

  it("never streams a pack holding a refused ref's commits, and streams those beside it", () => {
    const held = { ...pack("r/2", 10, B, C), stray: [A] };
    const packs = [pack("r/1", 10, A, B), held];
    expect(planClone(packs)).toBeUndefined();
    expect(planStream(packs, [C], [B])).toBeUndefined();
    expect(planStream(packs, [B], [A])?.packs).toEqual([packs[0]]);
    expect(planClone([{ ...held, stray: [] }])).toBeDefined();
  });

  it("streams a pack marked only by moves (readable by id), and never one that also holds what a reader can't read", () => {
    const first = pack("r/1", 10, A, B);
    // A deletion's or forced update's marks, generic or named: every object they cover may be read
    // by id by any reader of the repository, so the packs stream whole, to a clone, a fetch or a
    // re-headed cover.
    for (const stray of [["moved"], ["moved:" + C], ["moved", "moved:" + C]]) {
      const moved = { ...pack("r/2", 10, B, C), stray };
      const packs = [first, moved];
      expect(planClone(packs)?.packs).toEqual(packs);
      expect(planStream(packs, [C], [A])?.packs).toEqual(packs);
      expect(reheadDeclined(packs)).toBeUndefined();
    }
    // Beside a refused ref's tip, or a mark nobody can name (an administrator's removal of a kept
    // tip): never handed out whole.
    for (const stray of [
      ["moved:" + C, A],
      ["moved", "unknown"],
    ]) {
      const held = { ...pack("r/2", 10, B, C), stray };
      const packs = [first, held];
      expect(planClone(packs)).toBeUndefined();
      expect(planStream(packs, [C], [A])).toBeUndefined();
      expect(reheadDeclined(packs)).toMatch(/^1 packs are marked \(r\/2: /);
    }
    // A hidden pack with any mark still means a ref may reach into it.
    const hidden = { ...pack("r/3", 10, A, C), hidden: true, stray: ["moved"] };
    expect(planClone([first, hidden])).toBeUndefined();
    expect(reheadDeclined([first, hidden])).toMatch(/^a hidden pack is marked/);
  });

  it("never gives a clone or fetch a hidden pack, and builds a clone while a ref may reach into one", () => {
    // A hidden pack holds a deleted branch's commits (clone-carries.md, step 2), with a cut whose
    // head is the kept tip.
    const hidden = { ...pack("r/3", 10, A, C), hidden: true };
    const shown = pack("r/1", 10, A, B);
    const packs = [shown, hidden];
    expect(planClone(packs)?.packs).toEqual([shown]);
    expect(planStream(packs, [C], [A])).toBeUndefined();
    expect(planStream(packs, [B], [A])?.packs).toEqual([shown]);
    // A ref moved (a restore) and the hidden pack is marked: the visible packs may lack what the
    // ref needs, so the engine builds the clone.
    expect(
      planClone([shown, { ...hidden, stray: ["unknown"] }]),
    ).toBeUndefined();
  });

  it("an incremental fetch up to MAX_STREAM_BYTES streams", () => {
    const packs = [pack("r/1", half, A, B), pack("r/2", half, B, C)];
    expect(planStream(packs, [C], [A])?.packs).toEqual(packs);
  });

  it("an incremental fetch past MAX_STREAM_BYTES goes to the engine", () => {
    const packs = [pack("r/1", half, A, B), pack("r/2", half + 1, B, C)];
    expect(planStream(packs, [C], [A])).toBeUndefined();
  });
});

describe("a repack's output cut", () => {
  const D = "d".repeat(40);
  const old = { ...pack("r/old.pack", 100, A, A), cut: null, duplicates: 7 };
  const one = pack("r/one.pack", 100, A, B);
  const two = pack("r/two.pack", 100, B, C);
  const merge = new Set([one.key, two.key]);

  it("is whole when an old pack full of duplicates, settled by a scan, is older than every merged one", () => {
    const cut = mergedCut([old, one, two], merge, new Set([old.key]));
    expect(cut).toEqual({ bottom: [A], heads: [B, C] });
    // And the output streams beside a cover that holds its bottom.
    const out: PacksSql.Val = {
      ...pack("r/out.pack", 200, A, C),
      cut,
      merged: [...merge],
    };
    expect(planStream([out], [C], [A])?.packs).toEqual([out]);
  });

  it("is none while that pack's duplicates aren't a scan's: its overlap may be with a merged one", () => {
    expect(mergedCut([old, one, two], merge, new Set())).toBeNull();
  });

  it("is none beside a newer kept pack with duplicates, but not a hidden one, which a merge isn't given", () => {
    const later = {
      ...pack("r/later.pack", 100, C, D),
      duplicates: 1,
      cut: null,
    };
    expect(
      mergedCut([one, later, two], merge, new Set([later.key])),
    ).toBeNull();
    expect(
      mergedCut([one, two, later], merge, new Set([later.key])),
    ).toBeNull();
    expect(
      mergedCut([one, { ...later, hidden: true }, two], merge, new Set()),
    ).toEqual({ bottom: [A], heads: [B, C] });
  });

  it("is none when a merged pack has duplicates or no cut", () => {
    expect(
      mergedCut([one, { ...two, duplicates: 1 }], merge, new Set()),
    ).toBeNull();
    expect(
      mergedCut([one, { ...two, cut: null }], merge, new Set()),
    ).toBeNull();
  });
});

describe("a cold clone of the packs as they're stored", () => {
  /** `n` packs pushed in steps, each on the last: a large repository pushed a piece at a time. */
  const steps = (n: number): PacksSql.Val[] =>
    Array.from({ length: n }, (_, i) =>
      pack(
        `r/${String(i)}.pack`,
        1000,
        String(i).padStart(40, "0"),
        String(i + 1).padStart(40, "0"),
      ),
    );

  it("streams as many packs as one concat reads, one get each, within the concat route's declared subrequests", () => {
    // The concat's route (engine routes.ts) declares MAX_CONCAT_GETS, one get a key: a clone of the
    // stored packs alone takes no cover parts, so it may read that many, and no more.
    expect(MAX_CLONE_PACKS).toBe(MAX_CONCAT_GETS);
    expect(MAX_CLONE_PACKS).toBeGreaterThan(MAX_STREAM_PACKS);
    const packs = steps(MAX_CLONE_PACKS);
    expect(planClone(packs)?.packs).toEqual(packs);
    expect(planClone(steps(30))?.packs).toHaveLength(30);
  });

  it("names the next reason past the cap, so a merge's worth shows", () => {
    const many = steps(MAX_CLONE_PACKS + 1);
    expect(cloneDeclined(many)).toBe(
      `${String(MAX_CLONE_PACKS + 1)} packs, more than ${String(MAX_CLONE_PACKS)}`,
    );
    const dup = many.map((p, i) => (i === 3 ? { ...p, duplicates: 2 } : p));
    expect(cloneDeclined(dup)).toBe(
      `${String(MAX_CLONE_PACKS + 1)} packs, more than ${String(MAX_CLONE_PACKS)}; and 1 packs hold duplicates (r/3.pack)`,
    );
    expect(
      planClone(
        steps(30).map((p, i) => (i === 3 ? { ...p, duplicates: 2 } : p)),
      ),
    ).toBeUndefined();
  });
});
