import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  archivedRefs,
  keptSeq,
  restoreArchived,
} from "../src/archived.ts";
import { mona, within, world } from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

const NAME = "refs/archive/heads/topic/20261214T093005Z-41";

void describe("archived refs", () => {
  void it("lists a ref's kept tips, each named with its time and seq, who replaced it named", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const page = await archivedRefs(
      deps,
      "mona",
      "kiosk",
      { ref: "refs/heads/topic" },
      { limit: 1 },
    );
    assert.equal(collabCalls.at(0)?.path, "/refs/kept");
    assert.deepEqual(
      page.items.map((k) => [k.name, k.ref, k.reason, k.archived_by?.login]),
      [[NAME, "refs/heads/topic", "force_push", "mona"]],
    );
    assert.equal(page.items.at(0)?.archived_at, "2026-12-14T09:30:05.000Z");
    assert.notEqual(page.next, null);
    within(counts, BOUNDS.archivedRefs, 3);
    const deleted = await archivedRefs(
      deps,
      "mona",
      "kiosk",
      { deleted: true },
      {},
    );
    assert.equal(deleted.items.at(0)?.reason, "deletion");
    await assert.rejects(
      archivedRefs(deps, "mona", "kiosk", { ref: "main" }, {}),
      status(422),
    );
  });

  void it("restores a kept tip by its name, at its ref or a new one", async () => {
    const { deps, counts, collabCalls } = world(mona);
    assert.deepEqual(keptSeq(NAME), { seq: 41, ref: "refs/heads/topic" });
    assert.equal(
      keptSeq("refs/archive/heads/topic/20261214T093005Z"),
      undefined,
    );
    const back = await restoreArchived(deps, "mona", "kiosk", {
      archive: NAME,
    });
    assert.deepEqual(back, { ref: "refs/heads/topic", sha: "c".repeat(40) });
    assert.equal(collabCalls.at(-1)?.path, "/refs/kept/41/restore");
    within(counts, BOUNDS.restoreArchived, 2);
    const elsewhere = await restoreArchived(deps, "mona", "kiosk", {
      archive: NAME,
      ref: "refs/heads/topic-again",
    });
    assert.equal(elsewhere.ref, "refs/heads/topic-again");
    await assert.rejects(
      restoreArchived(deps, "mona", "kiosk", { archive: "refs/heads/x" }),
      status(404),
    );
    await assert.rejects(
      restoreArchived(deps, "mona", "kiosk", {}),
      status(422),
    );
  });
});
