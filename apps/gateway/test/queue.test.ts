// The merge queue, the Repo DO's side (src/pulls/queue.ts): entries, groups, checks, landing,
// failure and rebuilds, with the engine's results given by the test (the consumer's job). The
// whole path, through the API, the engine and the collab consumer, is tests/api/queue.ts.
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { type Repo, SYSTEM } from "../src/repo";
import { queueOwns, type RepoPolicy } from "../src/auth/can";
import { parseQueue } from "../src/pulls/protection";

const Z = "0".repeat(40);
const sha = (c: string) => c.repeat(40);
const BASE = sha("b");
const MQ = {
  check_response_timeout_minutes: 60,
  grouping_strategy: "ALLGREEN",
  max_entries_to_build: 5,
  max_entries_to_merge: 5,
  min_entries_to_merge: 1,
  min_entries_to_merge_wait_minutes: 0,
  merge_method: "MERGE",
};

let k = 0;
type Stub = ReturnType<typeof repoStub>;
const alice = (repo: string) => ({
  repo,
  name: "alice",
  kind: "user" as const,
  id: 11,
});
const bob = (repo: string) => ({
  repo,
  name: "bob",
  kind: "agent" as const,
  id: 12,
});

/** A repository with main at BASE, a rule requiring `ci` and a merge queue, and `pulls` open pull requests (heads 1…n, `ci` green). */
async function seed(
  pulls: number,
  queue: Record<string, unknown> | null = MQ,
): Promise<{ stub: Stub; repo: string }> {
  const name = `q${++k}-${Date.now()}`;
  const repo = `acme/${name}`;
  const stub = repoStub(env, repo);
  await stub.initRepo(
    {
      id: 9000 + k,
      owner: "acme",
      ownerType: "Organization",
      name,
      visibility: "private",
      protected: [],
      createdAt: Date.now(),
    },
    repo,
    [],
    SYSTEM,
  );
  await runInDurableObject(stub, async (r: Repo, s) => {
    const sql = s.storage.sql;
    sql.exec(
      "INSERT OR REPLACE INTO refs VALUES ('refs/heads/main', ?, NULL)",
      BASE,
    );
    sql.exec(
      "INSERT OR REPLACE INTO meta (k, v) VALUES ('head', 'refs/heads/main'), ('key', ?)",
      `r${9000 + k}`,
    );
    const rule = {
      reviews: null,
      checks: { strict: false, contexts: ["ci"] },
      enforceAdmins: false,
      linearHistory: false,
      forcePushes: false,
      deletions: false,
      lock: false,
      conversationResolution: false,
      bypass: [],
      bypassTeams: [],
      mergeQueue: queue !== null ? parseQueue(queue) : null,
    };
    const out = await r.setProtectionRule(alice(repo), "main", rule);
    if ("error" in out) throw new Error(out.error);
    const now = Date.now();
    for (let n = 1; n <= pulls; n++) {
      sql.exec(
        "INSERT INTO reviews (id, title, target, author, author_kind, author_id, state, head, revision, created_at, updated_at, head_ref) VALUES (?, ?, 'refs/heads/main', 'bob', 'agent', 12, 'open', ?, 1, ?, ?, ?)",
        n,
        `change ${n}`,
        sha(String(n)),
        now,
        now,
        `refs/heads/f${n}`,
      );
      sql.exec(
        "INSERT INTO issues (number, pull, title, author, author_kind, created_at, updated_at) VALUES (?, 1, ?, 'bob', 'agent', ?, ?)",
        n,
        `change ${n}`,
        now,
        now,
      );
    }
  });
  for (let n = 1; n <= pulls; n++)
    await status(stub, repo, sha(String(n)), "success");
  return { stub, repo };
}

const status = (stub: Stub, repo: string, at: string, state: string) =>
  stub.ci("createStatus", {
    repo,
    sha: at,
    status: { state, context: "ci", target_url: null, description: null },
    actor: { login: "ci-bot", id: 50, type: "Bot" },
  });

const q = <T>(stub: Stub, f: (sql: SqlStorage, r: Repo) => T) =>
  runInDurableObject(stub, (r: Repo, s) => f(s.storage.sql, r));
const entries = (stub: Stub) =>
  q(stub, (sql) =>
    sql
      .exec<{
        pull: number;
        state: string;
        gen: number;
        group_base: string | null;
        group_head: string | null;
        group_ref: string | null;
      }>(
        "SELECT pull, state, gen, group_base, group_head, group_ref FROM queue_entries ORDER BY seq",
      )
      .toArray(),
  );
/** A stored event: its action column and the payload fields these tests read (each type carries its own subset). */
interface StoredEvent {
  action: string | null;
  op: string;
  number: number;
  reason: string;
  merge_group: { head_sha: string };
}
const events = (stub: Stub, type: string) =>
  q(stub, (sql) =>
    sql
      .exec<{ action: string | null; payload: string }>(
        "SELECT action, payload FROM repo_events WHERE type = ? ORDER BY seq",
        type,
      )
      .toArray()
      .map((e): StoredEvent => ({
        action: e.action,
        ...(JSON.parse(e.payload) as Omit<StoredEvent, "action">),
      })),
  );
const ref = (stub: Stub, name: string) =>
  q(
    stub,
    (sql) =>
      sql
        .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", name)
        .toArray()[0]?.oid ?? Z,
  );
const built = (stub: Stub, n: number, gen: number, oid: string) =>
  stub.queueBuilt(
    n,
    gen,
    { ok: true, oid, commit: { id: oid }, made: [oid] },
    null,
  );

describe("merge queue (Repo DO)", () => {
  it("builds groups in order, lands each by fast-forward as its enqueuer, and a duplicate build report does nothing", async () => {
    const { stub, repo } = await seed(2);
    expect(
      "ok" in
        (await stub.queueEnqueue(alice(repo), 1, { admin: false, id: 11 })),
    ).toBe(true);
    expect(
      "ok" in (await stub.queueEnqueue(bob(repo), 2, { admin: false, id: 12 })),
    ).toBe(true);
    let e = await entries(stub);
    expect(e.map((x) => [x.pull, x.state])).toEqual([
      [1, "building"],
      [2, "queued"],
    ]);
    expect(e[0]?.group_base).toBe(BASE);
    expect(
      (await events(stub, "collab.queue")).map((s) => [s.op, s.number]),
    ).toEqual([["build", 1]]);

    // Group 1: its ref is created from zero, checks are requested, and group 2 builds on it.
    expect(await built(stub, 1, 0, sha("c"))).toEqual({ ok: "built" });
    const g1 = "refs/heads/gh-readonly-queue/main/pr-1-" + sha("1");
    expect(await ref(stub, g1)).toBe(sha("c"));
    const mg = await events(stub, "merge_group");
    expect(mg[0], "no merge_group event").toMatchObject({
      action: "checks_requested",
      merge_group: {
        head_sha: sha("c"),
        head_ref: g1,
        base_sha: BASE,
        base_ref: "refs/heads/main",
      },
    });
    e = await entries(stub);
    expect(e.map((x) => [x.pull, x.state, x.group_base])).toEqual([
      [1, "awaiting_checks", BASE],
      [2, "building", sha("c")],
    ]);
    // A retried build step reports again: stale, and the ref isn't written twice.
    expect(await built(stub, 1, 0, sha("c"))).toEqual({ ok: "stale" });
    expect(
      await q(
        stub,
        (sql) =>
          sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM ref_log WHERE ref = ?",
              g1,
            )
            .one().n,
      ),
    ).toBe(1);
    expect(await built(stub, 2, 0, sha("d"))).toEqual({ ok: "built" });

    // Group 1's checks pass: it locks and a land step goes out; landing fast-forwards main.
    await status(stub, repo, sha("c"), "success");
    expect((await entries(stub))[0]?.state).toBe("locked");
    expect((await events(stub, "collab.queue")).at(-1)).toMatchObject({
      op: "land",
      number: 1,
      gen: 0,
    });
    expect(await stub.queueLand(1, 0, true)).toEqual({ ok: "merged" });
    expect(await ref(stub, "refs/heads/main")).toBe(sha("c"));
    expect(await ref(stub, g1)).toBe(Z);
    const pull1 = await q(stub, (sql) =>
      sql
        .exec<{ state: string; merged_oid: string; merged_by: string }>(
          "SELECT state, merged_oid, merged_by FROM reviews WHERE id = 1",
        )
        .one(),
    );
    expect(pull1).toEqual({
      state: "merged",
      merged_oid: sha("c"),
      merged_by: "alice",
    });
    // Group 2 was built on group 1: still valid after the move.
    expect((await entries(stub)).map((x) => [x.pull, x.state, x.gen])).toEqual([
      [2, "awaiting_checks", 0],
    ]);
    await status(stub, repo, sha("d"), "success");
    expect(await stub.queueLand(2, 0, true)).toEqual({ ok: "merged" });
    expect(await ref(stub, "refs/heads/main")).toBe(sha("d"));
    // The log: main moved base → group 1 → group 2, each by its enqueuer.
    const log = await q(stub, (sql) =>
      sql
        .exec<{ agent: string; old: string; new: string }>(
          "SELECT agent, old, new FROM ref_log WHERE ref = 'refs/heads/main' ORDER BY seq",
        )
        .toArray(),
    );
    expect(log).toEqual([
      { agent: "alice", old: BASE, new: sha("c") },
      { agent: "bob", old: sha("c"), new: sha("d") },
    ]);
    expect(
      (await events(stub, "merge_group"))
        .filter((x) => x.action === "destroyed")
        .map((x) => x.reason),
    ).toEqual(["merged", "merged"]);
    expect(await entries(stub)).toEqual([]);
  });

  it("a failing group leaves; the one behind it is rebuilt without it and lands", async () => {
    const { stub, repo } = await seed(3);
    for (const n of [1, 2, 3])
      await stub.queueEnqueue(alice(repo), n, { admin: false, id: 11 });
    await built(stub, 1, 0, sha("c"));
    await built(stub, 2, 0, sha("d"));
    await built(stub, 3, 0, sha("e"));
    await status(stub, repo, sha("d"), "failure");
    expect((await entries(stub)).map((x) => x.state)).toEqual([
      "awaiting_checks",
      "failed",
      "awaiting_checks",
    ]);
    expect((await events(stub, "collab.queue")).at(-1)).toMatchObject({
      op: "tick",
      base: "refs/heads/main",
    });
    await stub.queueTick("refs/heads/main");
    const e = await entries(stub);
    expect(e.map((x) => [x.pull, x.state, x.gen, x.group_base])).toEqual([
      [1, "awaiting_checks", 0, BASE],
      [3, "building", 1, sha("c")],
    ]);
    expect(
      await ref(stub, "refs/heads/gh-readonly-queue/main/pr-2-" + sha("2")),
    ).toBe(Z);
    expect(
      await ref(stub, "refs/heads/gh-readonly-queue/main/pr-3-" + sha("3")),
    ).toBe(Z);
    const destroyed = (await events(stub, "merge_group"))
      .filter((x) => x.action === "destroyed")
      .map((x) => [x.merge_group.head_sha, x.reason]);
    expect(destroyed).toEqual([
      [sha("d"), "dequeued"],
      [sha("e"), "invalidated"],
    ]);
    const dq = (await events(stub, "pull_request")).filter(
      (x) => x.action === "dequeued",
    );
    expect(dq.map((x) => [x.number, x.reason])).toEqual([[2, "CI_FAILURE"]]);
    // The old step for #3 (generation 0) is stale; the rebuild lands after #1.
    expect(await built(stub, 3, 0, sha("e"))).toEqual({ ok: "stale" });
    expect(await built(stub, 3, 1, sha("f"))).toEqual({ ok: "built" });
    await status(stub, repo, sha("c"), "success");
    expect(await stub.queueLand(1, 0, true)).toEqual({ ok: "merged" });
    await status(stub, repo, sha("f"), "success");
    expect(await stub.queueLand(3, 1, true)).toEqual({ ok: "merged" });
    expect(await ref(stub, "refs/heads/main")).toBe(sha("f"));
    expect(
      await q(
        stub,
        (sql) =>
          sql
            .exec<{ state: string }>("SELECT state FROM reviews WHERE id = 2")
            .one().state,
      ),
    ).toBe("open");
  });

  it("a conflict removes the entry; an engine error is retried, then removes it", async () => {
    const { stub, repo } = await seed(2);
    await stub.queueEnqueue(alice(repo), 1, { admin: false, id: 11 });
    await stub.queueEnqueue(alice(repo), 2, { admin: false, id: 11 });
    expect(
      await stub.queueBuilt(1, 0, { ok: false, conflicts: ["a.txt"] }, null),
    ).toEqual({ ok: "removed" });
    expect(
      (await entries(stub)).map((x) => [x.pull, x.state, x.group_base]),
    ).toEqual([[2, "building", BASE]]);
    expect(
      await stub.queueBuilt(2, 0, { ok: false, error: "boom" }, null),
    ).toEqual({ ok: "retry" });
    expect(
      await stub.queueBuilt(2, 0, { ok: false, error: "boom" }, null),
    ).toEqual({ ok: "retry" });
    expect(
      await stub.queueBuilt(2, 0, { ok: false, error: "boom" }, null),
    ).toEqual({ ok: "removed" });
    expect(await entries(stub)).toEqual([]);
  });

  it("refuses what isn't ready, direct merges, and leaves on a new head, close or dequeue", async () => {
    const { stub, repo } = await seed(3);
    await status(stub, repo, sha("3"), "failure");
    const r3 = await stub.queueEnqueue(alice(repo), 3, {
      admin: false,
      id: 11,
    });
    expect("error" in r3 && r3.error).toMatch(
      /not ready for the merge queue.*required checks failed/,
    );
    // The gate tells a direct merger to use the queue (not an admin's).
    const g = await q(stub, (_sql, r) =>
      r.gate(1, { name: "alice", admin: false }),
    );
    expect(g!.blockers.map((b) => b.rule)).toContain("merge_queue");
    expect(g!.mergeableState).not.toBe("blocked"); // unknown here: no mergeability check seeded
    expect(
      (await q(stub, (_sql, r) =>
        r.gate(1, { name: "alice", admin: true }),
      ))!.blockers.map((b) => b.rule),
    ).not.toContain("merge_queue");

    await stub.queueEnqueue(alice(repo), 1, { admin: false, id: 11 });
    await stub.queueEnqueue(alice(repo), 2, { admin: false, id: 11 });
    await built(stub, 1, 0, sha("c"));
    // #1 is closed: it leaves, and #2 (building on it) is rebuilt on main as generation 1.
    await stub.collab(bob(repo), {
      op: "updatePull",
      n: 1,
      patch: { state: "closed" },
      base: null,
    });
    expect(
      (await entries(stub)).map((x) => [x.pull, x.state, x.gen, x.group_base]),
    ).toEqual([[2, "building", 1, BASE]]);
    expect(await built(stub, 2, 0, sha("d"))).toEqual({ ok: "stale" });
    const del = await stub.queueDequeue(alice(repo), 2);
    expect(del).toEqual({ ok: true });
    expect(await entries(stub)).toEqual([]);
  });

  it("a base moved outside the queue rebuilds every group on its new tip", async () => {
    const { stub, repo } = await seed(1);
    await stub.queueEnqueue(alice(repo), 1, { admin: false, id: 11 });
    await built(stub, 1, 0, sha("c"));
    const out = await stub.update(
      alice(repo),
      [{ ref: "refs/heads/main", old: BASE, new: sha("9") }],
      false,
    );
    expect(out[0]?.error).toBeNull();
    const e = await entries(stub);
    expect(e.map((x) => [x.state, x.gen, x.group_base])).toEqual([
      ["building", 1, sha("9")],
    ]);
  });

  it("a repository without a queue: pushes and the log are as before", async () => {
    const { stub, repo } = await seed(0, null);
    const out = await stub.update(
      alice(repo),
      [{ ref: "refs/heads/main", old: BASE, new: sha("9") }],
      false,
    );
    expect(out[0]?.error).toBeNull();
    expect(await stub.log()).toEqual([
      { agent: "alice", ref: "refs/heads/main", old: BASE, new: sha("9") },
    ]);
    expect(await events(stub, "collab.queue")).toEqual([]);
  });
});

describe("merge queue rule and refs", () => {
  it("parses GitHub's seven parameters and refuses bad ones", () => {
    expect(parseQueue(MQ)).toEqual({
      timeout: 60,
      grouping: "ALLGREEN",
      maxBuild: 5,
      maxMerge: 5,
      minMerge: 1,
      minWait: 0,
      method: "MERGE",
    });
    expect(() =>
      parseQueue({ ...MQ, check_response_timeout_minutes: 0 }),
    ).toThrow(/1 to 360/);
    expect(() => parseQueue({ ...MQ, merge_method: "FAST" })).toThrow(
      /MERGE, SQUASH, REBASE/,
    );
    // Refused plainly, not run as ALLGREEN.
    expect(() => parseQueue({ ...MQ, grouping_strategy: "HEADGREEN" })).toThrow(
      /HEADGREEN isn't supported/,
    );
    expect(parseQueue(null)).toBeNull();
  });

  it("gh-readonly-queue refs belong to the queue only where the base has one", () => {
    const pol = (queue: boolean): RepoPolicy => ({
      id: 1,
      owner: "acme",
      ownerType: "Organization",
      name: "r",
      visibility: "private",
      baseRole: null,
      collaborators: new Map(),
      teams: {},
      protected: ["main", "release/*"],
      protection: [
        {
          pattern: "release/*",
          pr: true,
          bypass: [],
          enforceAdmins: false,
          lock: false,
          deletions: false,
          forcePushes: false,
          linearHistory: false,
          queue,
        },
      ],
    });
    expect(
      queueOwns(pol(true), "refs/heads/gh-readonly-queue/release/1.0/pr-3-abc"),
    ).toBe(true);
    expect(
      queueOwns(pol(true), "refs/heads/gh-readonly-queue/main/pr-3-abc"),
    ).toBe(false);
    expect(
      queueOwns(
        pol(false),
        "refs/heads/gh-readonly-queue/release/1.0/pr-3-abc",
      ),
    ).toBe(false);
    expect(queueOwns(pol(true), "refs/heads/release/1.0")).toBe(false);
  });
});
