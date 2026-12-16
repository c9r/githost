// A fetch streamed from stored packs is one Worker request, whose CPU grows with its bytes: past
// MAX_STREAM_BYTES the plan answers undefined and the engine builds the pack instead.
import { describe, expect, it } from "vitest";
import { MAX_STREAM_BYTES } from "@githost/engine/contract";
import {
  MAX_STREAM_PACKS,
  REPACK_MAX_BYTES,
  planClone,
  planStream,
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

  it("an incremental fetch up to MAX_STREAM_BYTES streams", () => {
    const packs = [pack("r/1", half, A, B), pack("r/2", half, B, C)];
    expect(planStream(packs, [C], [A])?.packs).toEqual(packs);
  });

  it("an incremental fetch past MAX_STREAM_BYTES goes to the engine", () => {
    const packs = [pack("r/1", half, A, B), pack("r/2", half + 1, B, C)];
    expect(planStream(packs, [C], [A])).toBeUndefined();
  });
});
