import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { cursorOf } from "../src/page.ts";
import {
  BOUNDS,
  deleteMute,
  deleteRepoSubscription,
  listMutes,
  listWatches,
  setRepoSubscription,
} from "../src/watches.ts";
import {
  KIOSK,
  ORIGIN,
  REPO_MUTE,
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

void describe("a repository's subscription", () => {
  void it("ignored mutes a repository the caller reads, by id, labeled with its full name", async () => {
    const { deps, counts, inboxCalls } = world(mona);
    const s = await setRepoSubscription(deps, "Hubber", "WEB", true);
    assert.equal(s.subscribed, false);
    assert.equal(s.ignored, true);
    assert.equal(s.url, ORIGIN + "/api/v3/repos/hubber/web/subscription");
    assert.equal(s.repository_url, ORIGIN + "/api/v3/repos/hubber/web");
    assert.equal(
      inboxCalls[0]?.method + " " + inboxCalls[0]?.path,
      "PUT /mutes/repo/" + String(WEB),
    );
    assert.deepEqual(inboxCalls[0]?.body, { label: "hubber/web", until: null });
    within(counts, BOUNDS.setRepoSubscription, 3);
  });
  void it("not ignored, or deleted, unmutes it", async () => {
    const { deps, counts, inboxCalls } = world(mona);
    const s = await setRepoSubscription(deps, "hubber", "web", false);
    assert.equal(s.ignored, false);
    assert.equal(s.created_at, null);
    within(counts, BOUNDS.setRepoSubscription, 3);
    const del = world(mona);
    await deleteRepoSubscription(del.deps, "hubber", "web");
    for (const calls of [inboxCalls, del.inboxCalls])
      assert.equal(
        calls[0]?.method + " " + calls[0]?.path,
        "DELETE /mutes/repo/" + String(WEB),
      );
    within(del.counts, BOUNDS.deleteRepoSubscription, 3);
  });
  void it("passes the Repo's not-found through for one the caller can't read", async () => {
    const { deps, counts } = world(stranger);
    await assert.rejects(
      setRepoSubscription(deps, "hubber", "secret", true),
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
      setRepoSubscription(deps, "hubber", "web", true),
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
