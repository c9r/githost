import { deepStrictEqual, strictEqual, throws } from "node:assert/strict";
import { describe, it } from "node:test";
import * as ChainSince from "../src/chain-since.ts";

void describe("since when each account above an agent reads it", () => {
  void it("is always for an agent that never moved", () => {
    strictEqual(ChainSince.sinceOf(undefined, 1), 0);
  });

  void it("is the move for whoever is new, and unchanged for whoever stays", () => {
    const moved = ChainSince.movedTo(undefined, [5, 1], [6, 5, 1], 100);
    deepStrictEqual(
      [...moved],
      [
        [6, 100],
        [5, 0],
        [1, 0],
      ],
    );
    const again = ChainSince.movedTo(moved, [6, 5, 1], [7, 6, 1], 200);
    strictEqual(ChainSince.sinceOf(again, 7), 200);
    strictEqual(ChainSince.sinceOf(again, 6), 100);
    strictEqual(ChainSince.sinceOf(again, 1), 0);
  });

  void it("starts again for someone who left and came back", () => {
    const away = ChainSince.movedTo(undefined, [1], [2], 100);
    const back = ChainSince.movedTo(away, [2], [1], 200);
    strictEqual(ChainSince.sinceOf(back, 1), 200);
  });

  void it("is never for one above it with no time recorded", () => {
    const since = ChainSince.movedTo(undefined, [1], [2], 100);
    strictEqual(ChainSince.sinceOf(since, 3), ChainSince.NEVER);
  });

  void it("is kept as text, and refuses text that isn't a record", () => {
    const since = ChainSince.movedTo(undefined, [1], [2, 1], 100);
    deepStrictEqual(ChainSince.decode(ChainSince.encode(since)), since);
    deepStrictEqual(ChainSince.decode("[]"), new Map());
    for (const text of ["{}", "[1]", '[["1",2]]', "null"])
      throws(() => ChainSince.decode(text), /malformed/, text);
  });
});
