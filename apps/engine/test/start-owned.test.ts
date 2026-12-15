// An upload's start and its owner (src/uploads.ts startOwned, which EngineEgress starts each
// multipart upload through): served, it's owned and open; if the owner can't take it, it's aborted
// and the start fails, so nothing is left open that no one would abort.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Abortable, startOwned } from "../src/uploads.ts";

/** R2's open uploads, as a bucket would keep them: started until aborted. */
function bucket(): { open: Set<string>; start: () => Promise<Abortable> } {
  const open = new Set<string>();
  let n = 0;
  return {
    open,
    start() {
      const uploadId = `u${String(++n)}`;
      open.add(uploadId);
      return Promise.resolve({
        uploadId,
        abort() {
          open.delete(uploadId);
          return Promise.resolve();
        },
      });
    },
  };
}

void describe("startOwned", () => {
  void it("owns what it starts, and leaves it open for its driver", async () => {
    const b = bucket();
    const owned: string[] = [];
    const up = await startOwned(b.start, (id) => {
      owned.push(id);
      return Promise.resolve();
    });
    assert.deepEqual(owned, [up.uploadId]);
    assert.equal(b.open.size, 1);
  });

  void it("aborts an upload its owner couldn't take, and fails the start", async () => {
    const b = bucket();
    await assert.rejects(
      startOwned(b.start, () => Promise.reject(new Error("owner unreachable"))),
      /owner unreachable/,
    );
    assert.equal(b.open.size, 0, "uploads left open");
  });

  void it("fails with the owner's error even when the abort fails too", async () => {
    await assert.rejects(
      startOwned(
        () =>
          Promise.resolve({
            uploadId: "u1",
            abort: () => Promise.reject(new Error("R2 down")),
          }),
        () => Promise.reject(new Error("owner unreachable")),
      ),
      /owner unreachable/,
    );
  });
});
