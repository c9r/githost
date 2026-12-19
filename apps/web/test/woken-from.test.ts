// What a session page says woke it (lib/account/woken-from.ts): the comment or review, linked, for a
// viewer who reads it; nothing of it for anyone else.
import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  wokenFromOf,
  wokenOn,
  wokenWhen,
} from "../src/lib/account/woken-from.ts";

const AGENT = 900;
const from = {
  by: 101,
  repoId: 7,
  number: 12,
  what: "comment",
  id: 34,
} as const;
const repo = { owner: "ada", name: "notes" };
const issue = { title: "Find the slow query", isPull: false };

void test("links what was written, by its kind, on its issue or pull request", async () => {
  const on = await wokenOn(from, AGENT, () => Promise.resolve(issue));
  assert.deepEqual(wokenFromOf(from, on, repo), {
    what: "comment",
    title: "Find the slow query",
    href: "/ada/notes/issues/12#issuecomment-34",
  });
  const pull = { ...issue, isPull: true };
  assert.equal(
    wokenFromOf({ ...from, what: "review" }, pull, repo)?.href,
    "/ada/notes/pull/12#pullrequestreview-34",
  );
  assert.deepEqual(
    wokenFromOf({ ...from, what: "review_comment" }, pull, repo),
    {
      what: "line comment",
      title: "Find the slow query",
      href: "/ada/notes/pull/12#discussion_r34",
    },
  );
});

void test("says no title or link to a viewer who can't read the repository, nor while it's away", async () => {
  for (const [status, type] of [
    [404, "not-found"],
    [403, "forbidden"],
    [503, "unavailable"],
  ] as const) {
    const on = await wokenOn(from, AGENT, () =>
      Promise.reject(new HttpError({ status, type, message: "no" })),
    );
    assert.equal(wokenFromOf(from, on, repo), null, String(status));
  }
  const down = await wokenOn(from, AGENT, () =>
    Promise.reject(new TypeError("Network connection lost.")),
  );
  assert.equal(wokenFromOf(from, down, repo), null);
});

void test("reads nothing when no one's writing woke it, or its own did", async () => {
  const read = () => Promise.reject(new Error("read"));
  assert.equal(await wokenOn(null, AGENT, read), null);
  let asked = 0;
  await wokenOn({ ...from, by: AGENT }, AGENT, () => {
    asked++;
    return Promise.resolve(issue);
  });
  assert.equal(asked, 0);
  assert.equal(wokenFromOf(from, issue, undefined), null);
});

void test("the woken line agrees with the state: waking until the wake is taken, then woken, then last woken", () => {
  const at = 1_000_000;
  assert.equal(wokenWhen({ state: "asleep", since: at, wokenAt: null }), null);
  assert.equal(
    wokenWhen({ state: "asleep", since: at - 5 * 3_600_000, wokenAt: at }),
    "waking",
  );
  assert.equal(
    wokenWhen({ state: "starting", since: at + 1_000, wokenAt: at }),
    "waking",
  );
  assert.equal(
    wokenWhen({ state: "running", since: at + 2_000, wokenAt: at }),
    "woken",
  );
  assert.equal(
    wokenWhen({ state: "asleep", since: at + 60_000, wokenAt: at }),
    "last",
  );
  assert.equal(
    wokenWhen({ state: "ended", since: at + 60_000, wokenAt: at }),
    "last",
  );
});
