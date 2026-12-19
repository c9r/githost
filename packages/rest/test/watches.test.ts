import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { cursorOf } from "../src/page.ts";
import {
  BOUNDS,
  deleteMute,
  deleteRepoSubscription,
  listMutes,
  deleteRepoWatch,
  listSubscribers,
  listUserSubscriptions,
  listWatches,
  putRepoOnce,
  putRepoWatch,
  readRepoWatch,
  repoWatches,
  setRepoSubscription,
} from "../src/watches.ts";
import {
  KIOSK,
  ORIGIN,
  REPO_MUTE,
  REPO_WATCH,
  SECRET_ERROR,
  WATCH,
  WEB,
  mona,
  stranger,
  within,
  world,
} from "./fakes.ts";

const status =
  (code: number, type: string) =>
  (e: unknown): boolean =>
    e instanceof HttpError && e.status === code && e.type === type;

const WATCH_IT = { subscribed: true, ignored: false };
const IGNORE = { subscribed: false, ignored: true };
const NEITHER = { subscribed: false, ignored: false };

void describe("a repository's subscription", () => {
  void it("subscribed watches it: it says so, unmutes it, and the Repo is told last", async () => {
    const { deps, counts, inboxCalls, collabCalls } = world(mona);
    const s = await setRepoSubscription(deps, "hubber", "web", WATCH_IT);
    assert.equal(s.subscribed, true);
    assert.equal(s.ignored, false);
    assert.notEqual(s.created_at, null);
    assert.deepEqual(
      inboxCalls.map((c) => c.method + " " + c.path),
      ["DELETE /mutes/repo/" + String(WEB)],
    );
    assert.equal(
      collabCalls.at(-1)?.method + " " + collabCalls.at(-1)?.path,
      "PUT /subscription",
    );
    within(counts, BOUNDS.setRepoSubscription, 4);
  });
  void it("ignoring wins over watching, and stops it", async () => {
    const { deps, collabCalls } = world(mona);
    const s = await setRepoSubscription(deps, "hubber", "web", {
      subscribed: true,
      ignored: true,
    });
    assert.equal(s.subscribed, false);
    assert.equal(s.ignored, true);
    assert.equal(
      collabCalls.at(-1)?.method + " " + collabCalls.at(-1)?.path,
      "DELETE /subscription",
    );
  });
  void it("lists a repository's watchers, and the repositories the caller watches", async () => {
    const { deps, counts } = world(mona);
    const watchers = await listSubscribers(deps, "hubber", "web", {});
    assert.deepEqual(
      watchers.items.map((a) => a.login),
      ["mona"],
    );
    within(counts, BOUNDS.listSubscribers, 3);
    const mine = world(mona);
    const repos = await listUserSubscriptions(mine.deps, {});
    assert.deepEqual(
      repos.items.map((r) => r.full_name),
      ["hubber/web"],
    );
    within(mine.counts, BOUNDS.listUserSubscriptions, 2);
  });
  void it("ignored mutes a repository the caller reads, by id, labeled with its full name", async () => {
    const { deps, counts, inboxCalls } = world(mona);
    const s = await setRepoSubscription(deps, "Hubber", "WEB", IGNORE);
    assert.equal(s.subscribed, false);
    assert.equal(s.ignored, true);
    assert.equal(s.url, ORIGIN + "/api/v3/repos/hubber/web/subscription");
    assert.equal(s.repository_url, ORIGIN + "/api/v3/repos/hubber/web");
    assert.equal(
      inboxCalls[0]?.method + " " + inboxCalls[0]?.path,
      "PUT /mutes/repo/" + String(WEB),
    );
    assert.deepEqual(inboxCalls[0]?.body, { label: "hubber/web", until: null });
    within(counts, BOUNDS.setRepoSubscription, 4);
  });
  void it("not ignored, or deleted, unmutes it", async () => {
    const { deps, counts, inboxCalls } = world(mona);
    const s = await setRepoSubscription(deps, "hubber", "web", NEITHER);
    assert.equal(s.ignored, false);
    assert.equal(s.created_at, null);
    within(counts, BOUNDS.setRepoSubscription, 4);
    const del = world(mona);
    await deleteRepoSubscription(del.deps, "hubber", "web");
    for (const calls of [inboxCalls, del.inboxCalls])
      assert.equal(
        calls[0]?.method + " " + calls[0]?.path,
        "DELETE /mutes/repo/" + String(WEB),
      );
    within(del.counts, BOUNDS.deleteRepoSubscription, 4);
  });
  void it("refuses, 403, where the token or grant leaves a public repository out: nothing reaches the Inbox", async () => {
    const { deps, inboxCalls } = world(mona);
    const as = {
      ...deps,
      repo: {
        get: async (ref: { readonly repoId: number }) => ({
          ...(await deps.repo.get(ref)),
          visitor: true as const,
        }),
      },
    };
    await assert.rejects(
      setRepoSubscription(as, "hubber", "web", IGNORE),
      status(403, "forbidden"),
    );
    await assert.rejects(
      deleteRepoSubscription(as, "hubber", "web"),
      status(403, "forbidden"),
    );
    assert.deepEqual(inboxCalls, []);
  });
  void it("passes the Repo's not-found through for one the caller can't read", async () => {
    const { deps, counts } = world(stranger);
    await assert.rejects(
      setRepoSubscription(deps, "hubber", "secret", IGNORE),
      (e) => {
        assert.equal(e, SECRET_ERROR);
        return true;
      },
    );
    within(counts, BOUNDS.setRepoSubscription, 2);
    const none = world(mona);
    await assert.rejects(
      deleteRepoSubscription(none.deps, "hubber", "nope"),
      status(404, "not-found"),
    );
    within(none.counts, BOUNDS.deleteRepoSubscription, 1);
  });
});

void describe("listMutes", () => {
  void it("answers the caller's mutes with their repositories' full names", async () => {
    const { deps, counts, inboxCalls } = world(mona);
    const page = await listMutes(deps, {});
    assert.deepEqual(page.items[0], {
      kind: "repo",
      target: String(KIOSK),
      repository: "mona/kiosk",
      label: REPO_MUTE.label,
      created_at: "1970-01-01T00:00:00Z",
    });
    // An account notice's subject has no repository; one that left the directory names none.
    assert.equal(page.items[1]?.repository, null);
    assert.equal(page.items[2]?.repository, null);
    assert.equal(page.next, null);
    assert.equal(inboxCalls[0]?.path, "/mutes?limit=100");
    within(counts, BOUNDS.listMutes, 2);
  });
  void it("pages by the Inbox's cursor", async () => {
    const { deps, counts } = world(mona);
    const page = await listMutes(deps, { limit: 1 });
    assert.equal(page.next, cursorOf("mutes", "3"));
    within(counts, BOUNDS.listMutes, 2);
    const next = world(mona);
    const cursor = page.next;
    const rest = await listMutes(next.deps, { cursor });
    assert.deepEqual(rest, { items: [], next: null });
    assert.equal(next.inboxCalls[0]?.path, "/mutes?cursor=3&limit=100");
    within(next.counts, BOUNDS.listMutes, 1);
  });
});

void describe("deleteMute", () => {
  void it("unmutes by a listed mute's kind and target", async () => {
    const { deps, counts, inboxCalls } = world(mona);
    await deleteMute(deps, "subject", "0|AccountNotice|plan");
    assert.equal(
      inboxCalls[0]?.method + " " + inboxCalls[0]?.path,
      "DELETE /mutes/subject/" + encodeURIComponent("0|AccountNotice|plan"),
    );
    within(counts, BOUNDS.deleteMute, 1);
  });
  void it("is 422 for a kind that isn't one, before any call", async () => {
    const { deps, counts } = world(mona);
    await assert.rejects(
      deleteMute(deps, "team", "1"),
      status(422, "validation"),
    );
    within(counts, BOUNDS.deleteMute, 0);
  });
});

void describe("listWatches", () => {
  void it("answers the caller's watches in their repositories, leaving out one that's gone", async () => {
    const { deps, counts, inboxCalls } = world(mona);
    const page = await listWatches(deps, {});
    assert.equal(page.items.length, 1);
    const [w] = page.items;
    assert.ok(w !== undefined);
    assert.equal(w.id, WATCH.watchId);
    assert.equal(
      w.url,
      ORIGIN + "/api/v3/repos/mona/kiosk/watches/" + WATCH.watchId,
    );
    assert.equal(w.repository.full_name, "mona/kiosk");
    assert.equal(w.branch, "main");
    assert.deepEqual(w.paths, WATCH.paths);
    assert.equal(page.next, null);
    assert.equal(inboxCalls[0]?.path, "/watches?limit=30");
    within(counts, BOUNDS.listWatches, 2);
  });
  void it("pages by the Inbox's cursor", async () => {
    const { deps, counts } = world(mona);
    const page = await listWatches(deps, { limit: 2 });
    assert.equal(page.next, cursorOf("watches", "w-2"));
    within(counts, BOUNDS.listWatches, 2);
  });
});

void describe("an anonymous caller", () => {
  void it("is 401 everywhere here, before any call", async () => {
    const { deps, counts } = world();
    const unauthenticated = status(401, "unauthenticated");
    await assert.rejects(
      setRepoSubscription(deps, "hubber", "web", IGNORE),
      unauthenticated,
    );
    await assert.rejects(
      deleteRepoSubscription(deps, "hubber", "web"),
      unauthenticated,
    );
    await assert.rejects(listMutes(deps, {}), unauthenticated);
    await assert.rejects(deleteMute(deps, "repo", "1"), unauthenticated);
    await assert.rejects(listWatches(deps, {}), unauthenticated);
    within(counts, 0, 0);
  });
});

void describe("a repository's watches (the Repo object's)", () => {
  void it("lists, reads, makes and removes the caller's watches there, in two calls each", async () => {
    const list = world(mona);
    const ws = await repoWatches(list.deps, "hubber", "web");
    assert.equal(ws.length, 1);
    assert.equal(ws[0]?.id, "agents");
    assert.equal(ws[0].url, ORIGIN + "/api/v3/repos/hubber/web/watches/agents");
    assert.equal(ws[0].repository.full_name, "hubber/web");
    assert.deepEqual(ws[0].paths, REPO_WATCH.paths);
    assert.equal(ws[0].branch, null);
    assert.equal("last_rang_at" in ws[0], false);
    assert.equal(
      list.collabCalls[0]?.method + " " + list.collabCalls[0]?.path,
      "GET /watches",
    );
    within(list.counts, BOUNDS.repoWatches, 2);

    const read = world(mona);
    assert.equal(
      (await readRepoWatch(read.deps, "hubber", "web", "agents")).id,
      "agents",
    );
    within(read.counts, BOUNDS.readRepoWatch, 2);

    const put = world(mona);
    const made = await putRepoWatch(put.deps, "hubber", "web", "docs", {
      ref: "refs/heads/dev",
      paths: ["docs/**"],
    });
    assert.equal(made.created, true);
    assert.equal(made.watch.branch, "dev");
    assert.deepEqual(put.collabCalls[0]?.body, {
      ref: "refs/heads/dev",
      paths: ["docs/**"],
    });
    within(put.counts, BOUNDS.putRepoWatch, 2);

    const del = world(mona);
    await deleteRepoWatch(del.deps, "hubber", "web", "agents");
    assert.equal(
      del.collabCalls[0]?.method + " " + del.collabCalls[0]?.path,
      "DELETE /watches/agents",
    );
    within(del.counts, BOUNDS.deleteRepoWatch, 2);
  });

  void it("waits for one thing, saying what for, or answers that it's done", async () => {
    const put = world(mona);
    const kept = await putRepoOnce(put.deps, "hubber", "web", "fix", {
      thing: "run/41",
      why: "then merge",
    });
    within(put.counts, BOUNDS.putRepoOnce, 2);
    assert.ok("waits_for" in kept);
    assert.equal(kept.waits_for, "build 41 to finish");
    assert.equal("run" in kept ? kept.run : undefined, 41);
    const done = await putRepoOnce(world(mona).deps, "hubber", "web", "fix", {
      thing: "issue/1",
      why: "then merge",
    });
    assert.deepEqual(done, {
      id: "fix",
      issue: 1,
      why: "then merge",
      done: "closed as completed",
    });
  });

  void it("refuses an anonymous caller before any call, and answers 404 for no such repository or watch", async () => {
    const anon = world();
    await assert.rejects(
      repoWatches(anon.deps, "hubber", "web"),
      status(401, "unauthenticated"),
    );
    assert.equal(anon.counts.d1 + anon.counts.repo, 0);
    await assert.rejects(
      repoWatches(world(mona).deps, "hubber", "nope"),
      status(404, "not-found"),
    );
    await assert.rejects(
      deleteRepoWatch(world(mona).deps, "hubber", "web", "none"),
      (e: unknown) => e instanceof HttpError && e.status === 404,
    );
  });
});
