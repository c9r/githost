import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { BOUNDS, listActivity } from "../src/activity.ts";
import { cursorOf } from "../src/page.ts";
import { mona, within, world } from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("activity", () => {
  void it("reads the ref log oldest first as GitHub's activities, an agent named owner/name, with why each moved", async () => {
    const { deps, counts, collabCalls } = world(mona);
    const page = await listActivity(
      deps,
      "mona",
      "kiosk",
      { direction: "asc" },
      { limit: 2 },
    );
    assert.deepEqual(
      [collabCalls.at(0)?.path, collabCalls.at(0)?.search],
      ["/log", "?after=0&limit=2"],
    );
    assert.deepEqual(
      page.items.map((a) => [
        a.id,
        a.ref,
        a.activity_type,
        a.actor?.login,
        a.before?.slice(0, 1),
        a.after?.slice(0, 1),
        a.reason,
      ]),
      [
        [
          6,
          "refs/heads/topic",
          "branch_creation",
          "mona/helper",
          "0",
          "a",
          "push",
        ],
        [7, "refs/heads/main", "pr_merge", "mona", "b", "c", "merge"],
      ],
    );
    assert.equal(page.items.at(0)?.timestamp, "2026-12-14T09:00:00.000Z");
    assert.equal(page.next, cursorOf("id", 7));
    within(counts, BOUNDS.listActivity, 3);
  });

  void it("pages on from the cursor, newest first by default, one branch's by its short name", async () => {
    const { deps, collabCalls } = world(mona);
    const page = await listActivity(
      deps,
      "mona",
      "kiosk",
      { ref: "main" },
      { cursor: cursorOf("id", 7) },
    );
    assert.equal(
      collabCalls.at(0)?.search,
      "?before=7&limit=30&ref=refs%2Fheads%2Fmain",
    );
    assert.equal(page.next, null);
  });

  void it("refuses a direction it doesn't know, and a ref filter oldest first, asking nothing", async () => {
    const { deps, counts } = world(mona);
    await assert.rejects(
      listActivity(deps, "mona", "kiosk", { direction: "up" }, {}),
      status(422),
    );
    await assert.rejects(
      listActivity(
        deps,
        "mona",
        "kiosk",
        { direction: "asc", ref: "main" },
        {},
      ),
      status(422),
    );
    within(counts, 0, 0);
    await assert.rejects(
      listActivity(deps, "mona", "nothing", {}, {}),
      status(404),
    );
  });
});
