// engine-client's reading of a receive answer (received), in the Workers runtime it runs in: where
// the engine is silent about what a push relied on or duplicated, it fails closed, as main's git.ts
// did (rev-engine's E-61/62): no cut kept on its word, and the stale check held to every pack.
import { describe, expect, it } from "vitest";
import { received } from "@githost/engine/client";

const LISTED = ["r1/a.pack", "r1/b.pack"];

describe("a receive answer the engine is silent in", () => {
  it("counts no `duplicates` as some, and no `used` as every pack the call listed", () => {
    const out = received({ error: null, stored: true, tips: [] }, [], LISTED);
    expect(out.duplicates).toBe(1);
    expect(out.used).toEqual(LISTED);
  });

  it("takes what it says when it says it", () => {
    const out = received(
      {
        error: null,
        stored: true,
        tips: [],
        duplicates: 0,
        used: ["r1/b.pack"],
      },
      [],
      LISTED,
    );
    expect(out.duplicates).toBe(0);
    expect(out.used).toEqual(["r1/b.pack"]);
  });
});
