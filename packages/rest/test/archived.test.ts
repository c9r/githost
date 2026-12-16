import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  archivedRefs,
  askRemoval,
  confirmRemoval,
  removalOf,
  archivedRemovals,
  keptSeq,
  removeArchived,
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

  void it("removes one by its name or every one, and never guesses which", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const remove = (which: { archive: string | undefined; all: boolean }) =>
      removeArchived(deps, "mona", "kiosk", which);
    assert.deepEqual(await remove({ archive: NAME, all: false }), {
      removed: 1,
    });
    const one = collabCalls.at(-1);
    assert.deepEqual(
      [one?.method, one?.path, new URLSearchParams(one?.search).get("name")],
      ["DELETE", "/refs/kept/41", NAME],
    );
    within(counts, BOUNDS.removeArchived, 2);
    assert.deepEqual(await remove({ archive: undefined, all: true }), {
      removed: 3,
    });
    assert.equal(collabCalls.at(-1)?.path, "/refs/kept");
    const asked = collabCalls.length;
    await assert.rejects(
      remove({ archive: undefined, all: false }),
      status(422),
    );
    await assert.rejects(remove({ archive: NAME, all: true }), status(422));
    await assert.rejects(
      remove({ archive: "refs/heads/x", all: false }),
      status(404),
    );
    assert.equal(collabCalls.length, asked, "refused before the Repo is asked");
  });

  void it("says who removed which ref's kept tip and when, never its SHA", async () => {
    const { deps, counts } = world(mona);
    const page = await archivedRemovals(deps, "mona", "kiosk", { limit: 2 });
    assert.deepEqual(
      page.items.map((r) => [
        r.ref,
        r.archived_at,
        r.removed,
        r.removed_at,
        r.removed_by?.login,
      ]),
      [
        [
          "refs/heads/topic",
          "1970-01-01T00:00:00.000Z",
          1,
          "1970-01-01T00:01:00.000Z",
          "mona",
        ],
        [null, null, 9, "1970-01-01T00:00:00.000Z", undefined],
      ],
    );
    assert.notEqual(page.next, null);
    assert.ok(!/[0-9a-f]{40}/.test(JSON.stringify(page)));
    within(counts, BOUNDS.archivedRemovals, 3);
  });

  void it("removes a commit for good: asked, shown with what it lets go of, and confirmed by whom", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const asked = await askRemoval(deps, "mona", "kiosk", {
      commit: "9".repeat(40),
    });
    assert.deepEqual(asked, { id: 4, state: "looking" });
    assert.equal(collabCalls.at(-1)?.path, "/refs/kept/removals");
    within(counts, BOUNDS.askRemoval, 2);
    await assert.rejects(askRemoval(deps, "mona", "kiosk", {}), status(422));

    const ready = await removalOf(deps, "mona", "kiosk", "4");
    assert.deepEqual(ready, {
      id: 4,
      state: "ready",
      commit: "9".repeat(40),
      look: {
        in_the_way: [],
        holding_total: 0,
        broken_total: 0,
        files_total: 1,
        files_checked: 1,
        files_unread: 0,
        copies_total: 1,
        copies_unread: 0,
        copies: [
          { sha: "b".repeat(40), path: "config/.env", held_at: "a".repeat(40) },
        ],
      },
      lets_go: {
        total: 2,
        named: [
          {
            kind: "archived-ref",
            archive: NAME,
            ref: "refs/heads/topic",
            replaced_at: "2026-12-14T09:30:05.000Z",
            sha: "c".repeat(40),
          },
          { kind: "pull", number: 7, sha: "d".repeat(40) },
        ],
      },
    });
    await assert.rejects(removalOf(deps, "mona", "kiosk", "x"), status(404));
    await assert.rejects(removalOf(deps, "mona", "kiosk", "5"), status(404));

    const confirmed = await confirmRemoval(deps, "mona", "kiosk", "4");
    assert.equal(confirmed.state, "confirmed");
    assert.equal(
      "confirmed_by" in confirmed ? confirmed.confirmed_by?.login : undefined,
      "mona",
    );
    assert.equal(collabCalls.at(-1)?.path, "/refs/kept/removals/4/confirm");
  });
});
