// A reclaim job's roots (src/roots-body.ts): the stored roots object with the job's delta applied,
// streamed into the engine's body. The Repo stores the visible roots first; the delta's visible ids
// must land among them, its kept ids after, and its removed ids nowhere.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rootsBody } from "../src/roots-body.ts";

const oid = (n: number): string => n.toString(16).padStart(40, "0");

/** `text` as a stream, cut into `chunk`-byte pieces, so lines span chunks. */
function stored(text: string, chunk = 7): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.length) {
        c.close();
        return;
      }
      c.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}

async function json(
  stream: ReadableStream<Uint8Array>,
): Promise<{ kind: string; roots: string[] }> {
  return JSON.parse(await new Response(stream).text()) as {
    kind: string;
    roots: string[];
  };
}

const lines = (ids: readonly string[]): string =>
  ids.map((id) => id + "\n").join("");

void describe("rootsBody", () => {
  void it("streams the stored roots as they are, without a delta", async () => {
    const ids = [oid(1), oid(2), oid(3)];
    assert.deepEqual(
      await json(rootsBody(stored(lines(ids)), { kind: "scan" }, "r1/x.roots")),
      { kind: "scan", roots: ids },
    );
  });

  void it("drops the removed, puts the visible after the base's visible part, and the kept last", async () => {
    // Stored: 2 visible (1, 2), then 2 kept (3, 4).
    const body = rootsBody(
      stored(lines([oid(1), oid(2), oid(3), oid(4)])),
      { kind: "rewrite" },
      "r1/x.roots",
      { base: 2, visible: [oid(9)], kept: [oid(8)], removed: [oid(2), oid(3)] },
    );
    assert.deepEqual((await json(body)).roots, [
      oid(1),
      oid(9),
      oid(4),
      oid(8),
    ]);
  });

  void it("puts the visible at the end when the base is all visible, and first when none is", async () => {
    const all = rootsBody(stored(lines([oid(1), oid(2)])), {}, "r1/x.roots", {
      base: 2,
      visible: [oid(9)],
      kept: [oid(8)],
      removed: [],
    });
    assert.deepEqual((await json(all)).roots, [oid(1), oid(2), oid(9), oid(8)]);
    const none = rootsBody(stored(lines([oid(1), oid(2)])), {}, "r1/x.roots", {
      base: 0,
      visible: [oid(9)],
      kept: [],
      removed: [oid(1)],
    });
    assert.deepEqual((await json(none)).roots, [oid(9), oid(2)]);
  });

  void it("starts from an empty object: the delta is every root", async () => {
    const body = rootsBody(stored(""), {}, "r1/x.roots", {
      base: 0,
      visible: [oid(1)],
      kept: [oid(2)],
      removed: [],
    });
    assert.deepEqual((await json(body)).roots, [oid(1), oid(2)]);
  });

  void it("fails an object shorter than its visible part, a line that isn't an id, or a cut line", async () => {
    const short = rootsBody(stored(lines([oid(1)])), {}, "r1/x.roots", {
      base: 2,
      visible: [],
      kept: [],
      removed: [],
    });
    await assert.rejects(json(short), /fewer than its 2 visible/);
    const bad = rootsBody(stored("nope\n"), {}, "r1/x.roots");
    await assert.rejects(json(bad), /Not an object id/);
    const cut = rootsBody(stored(oid(1)), {}, "r1/x.roots");
    await assert.rejects(json(cut), /ends inside a line/);
  });

  void it("checks the roots it gives against the count the job was sent", async () => {
    const delta = { base: 1, visible: [oid(3)], kept: [], removed: [oid(2)] };
    // Two stored, one added and one removed: two, as the Repo counted.
    const right = rootsBody(
      stored(lines([oid(1), oid(2)])),
      {},
      "r1/x.roots",
      delta,
      2,
    );
    assert.deepEqual((await json(right)).roots, [oid(1), oid(3)]);
    // The object read without its delta, or another object, gives other roots than were counted.
    const without = rootsBody(
      stored(lines([oid(1), oid(2), oid(4)])),
      {},
      "r1/x.roots",
      undefined,
      2,
    );
    await assert.rejects(json(without), /gives 3 roots, not the 2/);
    // One stored and nothing added: one, short of the two counted.
    const fewer = rootsBody(
      stored(lines([oid(1)])),
      {},
      "r1/x.roots",
      { ...delta, visible: [] },
      2,
    );
    await assert.rejects(json(fewer), /gives 1 roots, not the 2/);
  });
});
