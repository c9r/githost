import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Shaping } from "../src/people.ts";
import {
  createPayload,
  deletePayload,
  pushPayload,
  statusCommitShape,
  type CommitFacts,
  type PushFacts,
} from "../src/push.ts";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const ZERO = "0".repeat(40);
const OLD = "a".repeat(40);
const MID = "b".repeat(40);
const NEW = "c".repeat(40);

const s: Shaping = {
  origin: "https://githost.test",
  repo: { id: 1001, owner: "rita", name: "web" },
  people: (id) =>
    id === 44
      ? { id, login: "rita/fixer", type: "Bot" }
      : { id, login: id === 11 ? "rita" : "ghost", type: "User" },
};

const commit = (oid: string, email: string): CommitFacts => ({
  oid,
  tree: "d".repeat(40),
  parents: [OLD],
  author: { name: "Someone", email, at: T0 },
  committer: { name: "Someone", email, at: T0 },
  message: "Change " + oid.slice(0, 1) + "\n",
});

const push: PushFacts = {
  ref: "refs/heads/main",
  before: OLD,
  after: NEW,
  forced: false,
  pusher: 44,
  commits: [
    commit(MID, "someone@example.com"),
    commit(NEW, "44+rita.fixer@noreply.githost.test"),
  ],
  head: commit(NEW, "44+rita.fixer@noreply.githost.test"),
  changes: [
    { path: "new.ts", oldPath: null, status: "added" },
    { path: "to.ts", oldPath: "from.ts", status: "renamed" },
    { path: "gone.ts", oldPath: null, status: "deleted" },
    { path: "README.md", oldPath: null, status: "modified" },
  ],
};

void describe("push", () => {
  void it("lists the commits, and what the push changed on the head commit", () => {
    const p = pushPayload(s, push);
    assert.equal(p.created, false);
    assert.equal(p.deleted, false);
    assert.equal(
      p.compare,
      "https://githost.test/rita/web/compare/aaaaaaaaaaaa...cccccccccccc",
    );
    assert.deepEqual(
      p.commits.map((c) => [c.id, c.modified]),
      [
        [MID, []],
        [NEW, ["README.md"]],
      ],
    );
    assert.deepEqual(p.head_commit, p.commits[1]);
    assert.equal(p.head_commit?.message, "Change c");
    assert.equal(p.head_commit.timestamp, "2026-12-14T12:00:00Z");
    assert.equal(
      p.head_commit.url,
      "https://githost.test/rita/web/commit/" + NEW,
    );
    // A rename is its old path removed and its new one added, as GitHub lists it.
    assert.deepEqual(p.head_commit.added, ["new.ts", "to.ts"]);
    assert.deepEqual(p.head_commit.removed, ["gone.ts", "from.ts"]);
    assert.deepEqual(p.pusher, {
      name: "rita/fixer",
      email: "44+rita.fixer@noreply.githost.test",
    });
  });

  void it("names an author's account only for the address githost gave that account", () => {
    const of = (email: string) =>
      pushPayload(s, { ...push, head: commit(NEW, email) }).head_commit?.author;
    assert.equal(
      of("44+rita.fixer@noreply.githost.test")?.username,
      "rita/fixer",
    );
    for (const email of [
      "someone@example.com",
      // Another login under a real id, and an id no account has.
      "44+mallory@noreply.githost.test",
      "99+rita@noreply.githost.test",
    ])
      assert.equal("username" in (of(email) ?? {}), false, email);
  });

  void it("says a ref was made or deleted", () => {
    const made = pushPayload(s, { ...push, before: ZERO, commits: [] });
    assert.equal(made.created, true);
    assert.equal(made.compare, "https://githost.test/rita/web/compare/main");
    const gone = pushPayload(s, {
      ...push,
      after: ZERO,
      commits: [],
      head: null,
      changes: [],
    });
    assert.equal(gone.deleted, true);
    assert.equal(gone.head_commit, null);
  });

  void it("shapes create and delete", () => {
    const repo = { defaultBranch: "main", description: null };
    assert.deepEqual(createPayload("refs/heads/a/b", repo), {
      ref: "a/b",
      ref_type: "branch",
      master_branch: "main",
      description: null,
      pusher_type: "user",
    });
    assert.deepEqual(deletePayload("refs/tags/v1"), {
      ref: "v1",
      ref_type: "tag",
      pusher_type: "user",
    });
  });

  void it("gives a status's commit its parents and its author's account", () => {
    const c = statusCommitShape(
      s,
      commit(NEW, "44+rita.fixer@noreply.githost.test"),
    );
    assert.equal(c.author?.login, "rita/fixer");
    assert.equal(c.parents[0]?.sha, OLD);
    assert.equal(c.commit.author.date, "2026-12-14T12:00:00Z");
  });
});
