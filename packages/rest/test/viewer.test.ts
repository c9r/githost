// No rest function reads more of its viewer than the id (deps.ts Viewer): site administration is
// authority the Domains read from their rows, so a flag a front passed would be a stale copy.
// Every exported function runs with a viewer that throws on any other property.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Viewer } from "../src/deps.ts";
import {
  getOrg,
  orgMembers,
  orgRepos,
  orgTeams,
  userOrgs,
} from "../src/orgs.ts";
import {
  deleteThreadSubscription,
  getThread,
  listNotifications,
  markAllRead,
  markRepoRead,
  markThreadDone,
  markThreadRead,
  repoNotifications,
  setThreadSubscription,
} from "../src/notifications.ts";
import { getRepo } from "../src/repos.ts";
import { accountRepos, getUser, userRepos } from "../src/users.ts";
import {
  deleteMute,
  deleteRepoSubscription,
  listMutes,
  listWatches,
  setRepoSubscription,
} from "../src/watches.ts";
import { MONA, world } from "./fakes.ts";

class ReadPastId extends Error {
  override name = "ReadPastId";
}

/** A viewer whose only readable property is its id. */
function idOnly(accountId: number): Viewer {
  return new Proxy<Viewer>(
    { accountId },
    {
      get(target, key) {
        if (key === "accountId") return target.accountId;
        throw new ReadPastId("a rest function read viewer." + String(key));
      },
      has(_target, key) {
        throw new ReadPastId("a rest function asked for viewer." + String(key));
      },
    },
  );
}

void describe("the viewer", () => {
  void it("is read for its id alone, by every function", async () => {
    const calls: [string, (w: ReturnType<typeof world>) => Promise<unknown>][] =
      [
        ["getUser", (w) => getUser(w.deps, "mona")],
        ["getUser of an agent", (w) => getUser(w.deps, "mona/helper")],
        ["userRepos", (w) => userRepos(w.deps, "mona", {})],
        ["accountRepos", (w) => accountRepos(w.deps, {})],
        ["getOrg", (w) => getOrg(w.deps, "octo-org")],
        ["orgRepos", (w) => orgRepos(w.deps, "octo-org", {})],
        ["orgMembers", (w) => orgMembers(w.deps, "octo-org", {})],
        ["orgTeams", (w) => orgTeams(w.deps, "octo-org", {})],
        ["userOrgs", (w) => userOrgs(w.deps, {})],
        ["getRepo", (w) => getRepo(w.deps, "hubber", "web")],
        ["listNotifications", (w) => listNotifications(w.deps, {})],
        [
          "repoNotifications",
          (w) => repoNotifications(w.deps, "hubber", "web", {}),
        ],
        ["getThread", (w) => getThread(w.deps, 1)],
        ["markThreadRead", (w) => markThreadRead(w.deps, 1)],
        ["markThreadDone", (w) => markThreadDone(w.deps, 1)],
        ["markAllRead", (w) => markAllRead(w.deps, {})],
        ["markRepoRead", (w) => markRepoRead(w.deps, "hubber", "web", {})],
        [
          "setThreadSubscription",
          (w) => setThreadSubscription(w.deps, 1, true),
        ],
        [
          "deleteThreadSubscription",
          (w) => deleteThreadSubscription(w.deps, 1),
        ],
        [
          "setRepoSubscription",
          (w) =>
            setRepoSubscription(w.deps, "hubber", "web", {
              subscribed: true,
              ignored: false,
            }),
        ],
        [
          "deleteRepoSubscription",
          (w) => deleteRepoSubscription(w.deps, "hubber", "web"),
        ],
        ["listMutes", (w) => listMutes(w.deps, {})],
        ["deleteMute", (w) => deleteMute(w.deps, "repo", "1")],
        ["listWatches", (w) => listWatches(w.deps, {})],
      ];
    for (const [name, call] of calls) {
      try {
        await call(world(idOnly(MONA)));
      } catch (e) {
        // A Domain's refusal is the function's answer; only reading the viewer past its id fails.
        assert.equal(e instanceof ReadPastId, false, name + ": " + String(e));
      }
    }
  });
});
