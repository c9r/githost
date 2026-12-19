// Removing a commit for good, its first steps (packs/removal-ops.ts): an administrator's ask is
// recorded, its look starts as the repository's one pack job with only the roots that can be in
// the way, and the engine's answer says what's in the way, or why it can't go on. With nothing in
// the way, a count of what confirming lets go of follows, named by kind.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type {
  HoldsResult,
  JobRequest,
  PackJobReport,
} from "@githost/engine/contract";
import * as GitSql from "../src/git/git-sql.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import * as RemovalOps from "../src/packs/removal-ops.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { listPack } from "./fixtures/packs.ts";
import { noEngine, attest, rootsRead } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

const oid = (n: number): string => n.toString(16).padStart(40, "0");
const ADMIN: Repo.Actor = { accountId: 11, ownerId: null };

/** Each roots object the fake engine stored, by key. */
const stored = new Map<string, string[]>();

/** A constructed repository with a pack, a branch, a kept tip and a closed pull. */
async function repository(
  repoId: number,
  started: JobRequest[],
  engine: { down: boolean } = { down: false },
): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        async putRoots(_granted, key, roots, bytes) {
          const text = await new Response(roots).text();
          expect(text.length).toBe(bytes);
          stored.set(key, text === "" ? [] : text.trimEnd().split("\n"));
        },
        async startJob(req) {
          started.push(req);
          await attest(req);
          if (engine.down) throw new Error("engine unreachable");
          return { job_id: req.job_id, forgotten: [] };
        },
      },
    };
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name: "removal" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  await inRepo(repoId, (c) => {
    c.storage.transactionSync(() => {
      listPack(
        c.sql,
        {
          key: `r${String(repoId)}/1700000000000-p0.pack`,
          objects: 10,
          bytes: 1000,
          duplicates: 0,
          agent: "acme",
          cut: null,
          merged: null,
        },
        1,
      );
      c.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        oid(1),
      );
      c.sql.exec(
        "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (1, 'refs/heads/old', ?, NULL, 1)",
        oid(2),
      );
      // No open issue: closed, so it's what a removal may let go of, not what's in the way.
      c.sql.exec(
        "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act) VALUES (1, 'topic', ?, ?, 'main', ?, 0)",
        oid(3),
        repoId,
        oid(1),
      );
    });
  });
}

/**
 * The engine's report for the step `req` started, swapped as packs/swap does. A next step the swap
 * sent is taken off the queue in the same visit, as in ask. → how many were.
 */
async function answer(
  repoId: number,
  req: JobRequest | undefined,
  result: PackJobReport["result"],
): Promise<number> {
  if (req === undefined) throw new Error("no look started");
  return inRepo(repoId, async (c) => {
    expect(
      JobsOps.recordReport(c, req.job_id, {
        repo: "r" + String(repoId),
        job_id: req.job_id,
        kind: req.job.kind,
        ...rootsRead(req.job_id),
        result,
      }),
    ).toBe("reported");
    await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
    return unqueue(c);
  });
}

const holds = (commit: string, holding: string[]): HoldsResult => ({
  commit,
  kind: "commit",
  stored: true,
  roots: 1,
  holding,
  holding_total: holding.length,
  broken: [],
  broken_total: 0,
  files_total: 1,
  files_checked: 1,
  files_unread: 0,
  copies_total: 0,
  copies_unread: 0,
  copies: [],
});

/**
 * A removal asked for, its look taken off the queue: the object's own alarm would run it between
 * visits, so each step runs when the test calls it (look).
 */
const ask = (repoId: number, commit: string): Promise<number> =>
  inRepo(repoId, (c) => {
    const { id } = RemovalOps.ask(c, commit, ADMIN, Date.now());
    unqueue(c);
    return id;
  });

const unqueue = (c: Repo.Context): number =>
  c.sql
    .exec("DELETE FROM actor_queue WHERE type = 'packs/removal' RETURNING 1")
    .toArray().length;

/** Run the queued packs/removal for `id`. */
const look = (repoId: number, id: number): Promise<void> =>
  inRepo(repoId, (c) => RemovalOps.look(c, { type: "packs/removal", id }));

describe("removing a commit for good: the look", () => {
  it("looks only at what can be in the way, and shows it; one looks at a time", async () => {
    const started: JobRequest[] = [];
    await repository(9401, started);
    const commit = oid(9);
    const id = await ask(9401, commit);
    await inRepo(9401, (c) => {
      expect(() => RemovalOps.ask(c, oid(8), ADMIN, Date.now())).toThrow(
        /Another removal/,
      );
      expect(() => RemovalOps.ask(c, "main", ADMIN, Date.now())).toThrow(
        /40 hexadecimal/,
      );
    });
    await look(9401, id);
    const req = started[0];
    if (req?.job.kind !== "reaches") throw new Error("no look started");
    expect([req.job.commit, req.job.files]).toEqual([commit, true]);
    // The branch, and not the kept tip or the closed pull: those it may let go of.
    expect(stored.get(req.job.rootsKey)).toEqual([oid(1)]);
    expect(await inRepo(9401, (c) => RemovalOps.state(c.sql, id))).toEqual({
      id,
      state: "looking",
    });

    const look1 = holds(commit, [oid(1)]);
    await answer(9401, req, { ok: true, kind: "reaches", value: look1 });
    await inRepo(9401, (c) => {
      expect(RemovalOps.state(c.sql, id)).toEqual({
        id,
        state: "shown",
        commit,
        look: look1,
        // Named, so a person knows what to clear.
        inTheWay: [{ kind: "ref", ref: "refs/heads/main", oid: oid(1) }],
      });
      // Shown, so another can be asked.
      expect(RemovalOps.ask(c, oid(8), ADMIN, Date.now()).state).toBe(
        "looking",
      );
    });
  });

  it("waits for a pack job under way, and starts when it ends", async () => {
    const started: JobRequest[] = [];
    await repository(9402, started);
    await inRepo(9402, async (c) => {
      ReclaimOps.markReclaim(c.sql, Date.now());
      await ReclaimOps.reclaim(c);
    });
    expect(started.map((r) => r.job.kind)).toEqual(["scan"]);
    const id = await ask(9402, oid(9));
    await look(9402, id);
    expect(started.length, "the scan runs").toBe(1);
    const scan = started[0];
    if (scan === undefined) throw new Error("no scan");
    await inRepo(9402, async (c) => {
      JobsOps.recordReport(c, scan.job_id, {
        repo: "r9402",
        job_id: scan.job_id,
        kind: "scan",
        ...rootsRead(scan.job_id),
        result: {
          ok: true,
          kind: "scan",
          value: { packs: [], reachable: 1, missing: 0 },
        },
      });
      await JobsOps.swap(c, { type: "packs/swap", jobId: scan.job_id });
      expect(unqueue(c), "sent again by the scan's swap").toBe(1);
    });
    await look(9402, id);
    expect(started.map((r) => r.job.kind)).toEqual(["scan", "reaches"]);
  });

  it("refuses what isn't a commit stored here, and fails when the engine can't start", async () => {
    const started: JobRequest[] = [];
    const engine = { down: false };
    await repository(9403, started, engine);

    const tag = await ask(9403, oid(7));
    await look(9403, tag);
    await answer(9403, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: { commit: oid(7), kind: "tag", stored: true, names: oid(1) },
    });
    const never = await ask(9403, oid(6));
    await look(9403, never);
    // An id that never existed answers as one gone for good: neither can be removed.
    await answer(9403, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: { ...holds(oid(6), []), kind: null, stored: false },
    });
    engine.down = true;
    const down = await ask(9403, oid(5));
    await look(9403, down);
    await inRepo(9403, (c) => {
      expect(RemovalOps.state(c.sql, tag)).toEqual({
        id: tag,
        state: "refused",
        reason: "That id is a tag's, not a commit's",
      });
      expect(RemovalOps.state(c.sql, never)).toEqual({
        id: never,
        state: "refused",
        reason: "No commit with that id is stored in this repository",
      });
      expect(RemovalOps.state(c.sql, down)).toEqual({
        id: down,
        state: "failed",
        error: "not started: engine unreachable",
      });
      expect(PacksSql.selectJobRunning(c.sql)).toBe(false);
      expect(RemovalOps.state(c.sql, 999)).toBeUndefined();
    });
  });
});

describe("removing a commit for good: the count", () => {
  it("counts what confirming lets go of once nothing is in the way, and names it", async () => {
    const started: JobRequest[] = [];
    await repository(9404, started);
    await inRepo(9404, (c) => {
      c.sql.exec(
        "INSERT INTO made_objects (oid, kind, at, objects, bytes) VALUES (?, 'commit', 1, 1, 100)",
        oid(4),
      );
    });
    const commit = oid(9);
    const id = await ask(9404, commit);
    await look(9404, id);
    const clearLook = holds(commit, []);
    expect(
      await answer(9404, started[0], {
        ok: true,
        kind: "reaches",
        value: clearLook,
      }),
      "the count is sent by the look's swap",
    ).toBe(1);
    await inRepo(9404, (c) => {
      expect(RemovalOps.state(c.sql, id)).toEqual({
        id,
        state: "counting",
        commit,
        look: clearLook,
      });
      expect(() => RemovalOps.ask(c, oid(8), ADMIN, Date.now())).toThrow(
        /Another removal is under way/,
      );
    });
    await look(9404, id);
    const req = started[1];
    if (req?.job.kind !== "reaches") throw new Error("no count started");
    expect([req.job.commit, req.job.files]).toEqual([commit, false]);
    // The kept tip, the closed pull's head and base, and the made object: not the branch.
    expect(stored.get(req.job.rootsKey)?.sort()).toEqual(
      [oid(2), oid(3), oid(1), oid(4)].sort(),
    );
    const count = holds(commit, [oid(2), oid(3), oid(4), oid(5)]);
    await answer(9404, req, { ok: true, kind: "reaches", value: count });
    await inRepo(9404, (c) => {
      expect(RemovalOps.state(c.sql, id)).toEqual({
        id,
        state: "ready",
        commit,
        look: clearLook,
        count,
        // oid(5) held when counted and gone since: it names nothing.
        letsGo: [
          { kind: "kept", seq: 1, ref: "refs/heads/old", oid: oid(2), at: 1 },
          { kind: "pull", number: 1, oid: oid(3) },
          { kind: "made", object: "commit", oid: oid(4) },
        ],
      });
      expect(PacksSql.selectJobRunning(c.sql)).toBe(false);
      // Ready waits for a person, so another can be asked meanwhile.
      expect(RemovalOps.ask(c, oid(8), ADMIN, Date.now()).state).toBe(
        "looking",
      );
    });
  });

  it("shows a look it couldn't tell about, and fails a count that finds the commit gone", async () => {
    const started: JobRequest[] = [];
    await repository(9405, started);
    const broken = await ask(9405, oid(9));
    await look(9405, broken);
    const unsure = { ...holds(oid(9), []), broken: [oid(1)], broken_total: 1 };
    await answer(9405, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: unsure,
    });
    const gone = await ask(9405, oid(8));
    await look(9405, gone);
    await answer(9405, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: holds(oid(8), []),
    });
    await look(9405, gone);
    await answer(9405, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: { ...holds(oid(8), []), kind: null, stored: false },
    });
    await inRepo(9405, (c) => {
      expect(RemovalOps.state(c.sql, broken)).toEqual({
        id: broken,
        state: "shown",
        commit: oid(9),
        look: unsure,
        inTheWay: [],
      });
      expect(RemovalOps.state(c.sql, gone)).toEqual({
        id: gone,
        state: "failed",
        error:
          "the commit was gone by the count: No commit with that id is stored in this repository",
      });
    });
  });
});

describe("removing a commit for good: confirming", () => {
  const ADMIN2: Repo.Actor = { accountId: 12, ownerId: null };

  /** A removal of `commit` taken to ready, with the count `holding`. → its id. */
  async function ready(
    repoId: number,
    started: JobRequest[],
    commit: string,
    holding: string[],
  ): Promise<number> {
    const id = await ask(repoId, commit);
    await look(repoId, id);
    await answer(repoId, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: holds(commit, []),
    });
    await look(repoId, id);
    await answer(repoId, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: holds(commit, holding),
    });
    return id;
  }

  it("lets go of what holds it, round by round, and then removes it with the kept tips", async () => {
    const started: JobRequest[] = [];
    await repository(9406, started);
    await inRepo(9406, (c) => {
      c.sql.exec(
        "INSERT INTO made_objects (oid, kind, at, objects, bytes) VALUES (?, 'commit', 1, 1, 100)",
        oid(4),
      );
      c.sql.exec(
        "INSERT INTO review_comments (comment_id, number, author_id, author_relation, body, path, side, commit_oid, original_commit_oid, original_line, diff_hunk, created_at) VALUES (1, 1, 11, 'OWNER', 'look', 'a.txt', 'RIGHT', ?, ?, 1, '@@ -1 +1 @@\n+secret', 1)",
        oid(3),
        oid(3),
      );
      c.sql.exec(
        "INSERT INTO pending_reviews (review_id, number, author_id, commit_oid, created_at, updated_at) VALUES (5, 1, 11, ?, 1, 1)",
        oid(3),
      );
      c.sql.exec(
        "INSERT INTO pending_comments (comment_id, review_id, body, path, line, side, commit_oid, diff_hunk, created_at, updated_at) VALUES (1, 5, 'hm', 'a.txt', 1, 'RIGHT', ?, '+secret', 1, 1)",
        oid(3),
      );
      c.sql.exec(
        "INSERT INTO review_comments (comment_id, number, author_id, author_relation, body, path, side, commit_oid, original_commit_oid, original_line, diff_hunk, created_at) VALUES (2, 2, 11, 'OWNER', 'here', 'a.txt', 'RIGHT', ?, ?, 1, '+secret again', 1)",
        oid(6),
        oid(5),
      );
      c.sql.exec(
        "INSERT INTO review_comments (comment_id, number, author_id, author_relation, body, path, side, commit_oid, original_commit_oid, original_line, diff_hunk, created_at) VALUES (3, 2, 11, 'OWNER', 'fine', 'b.txt', 'RIGHT', ?, ?, 1, '+fine', 1)",
        oid(7),
        oid(7),
      );
      c.sql.exec(
        "INSERT INTO pulls_versions (thing_id, version, prior, bytes, actor, reason, at, kept_until) VALUES ('pending/6', 1, ?, 40, 11, 'discard', 1, ?)",
        JSON.stringify({ number: 1, comments: [{ diffHunk: "+secret" }] }),
        Date.now() + 86_400_000,
      );
    });
    const commit = oid(9);
    const id = await ready(9406, started, commit, [oid(2), oid(3), oid(4)]);
    await inRepo(9406, (c) => {
      expect(() => RemovalOps.confirm(c, 999, ADMIN2, Date.now())).toThrow(
        /No such removal/,
      );
      expect(RemovalOps.confirm(c, id, ADMIN2, Date.now())).toEqual({
        id,
        state: "confirmed",
        commit,
        confirmedBy: ADMIN2,
        rounds: 0,
        letGo: 0,
      });
      expect(unqueue(c), "the first round is sent").toBe(1);
      expect(() => RemovalOps.confirm(c, id, ADMIN2, Date.now())).toThrow(
        /confirmed, not ready/,
      );
    });

    await look(9406, id);
    const first = started.at(-1);
    if (first?.job.kind !== "reaches") throw new Error("no round started");
    expect(first.job.files).toBe(false);
    // Everything that stays: the branch too, which the count left out.
    expect(stored.get(first.job.rootsKey)).toEqual(
      expect.arrayContaining([oid(1), oid(2), oid(3), oid(4)]),
    );
    expect(
      await answer(9406, first, {
        ok: true,
        kind: "reaches",
        value: holds(commit, [oid(2), oid(3), oid(4)]),
      }),
      "the next round is sent",
    ).toBe(1);
    await inRepo(9406, (c) => {
      expect(RemovalOps.state(c.sql, id)).toMatchObject({
        state: "confirmed",
        rounds: 1,
        letGo: 3,
      });
      const one = (q: string): unknown[] => c.sql.exec(q).toArray();
      expect(one("SELECT seq FROM kept_tips")).toEqual([]);
      expect(
        PacksSql.isRoot(c.sql, ReclaimOps.ROOT_QUERIES, commit),
        "the commit a root, held for the removal",
      ).toBe(true);
      expect(
        one("SELECT ref, tips, account_id FROM kept_removals"),
        "recorded as an administrator's removal of the tip",
      ).toEqual([{ ref: "refs/heads/old", tips: 1, account_id: 12 }]);
      expect(one("SELECT oid FROM made_objects")).toEqual([]);
      expect(
        one("SELECT let_go_at IS NOT NULL AS gone FROM pulls WHERE number = 1"),
      ).toEqual([{ gone: 1 }]);
      expect(
        GitSql.selectAdvertised(c.sql, c.entity.repoId, undefined, false).map(
          (r) => r.name,
        ),
        "its head is no ref a client is told of: a push would think it's here",
      ).not.toContain("refs/pull/1/head");
      expect(
        one("SELECT comment_id, diff_hunk FROM review_comments ORDER BY 1"),
        "the let-go pull's only",
      ).toEqual([
        { comment_id: 1, diff_hunk: "" },
        { comment_id: 2, diff_hunk: "+secret again" },
        { comment_id: 3, diff_hunk: "+fine" },
      ]);
      expect(one("SELECT diff_hunk FROM pending_comments")).toEqual([
        { diff_hunk: "" },
      ]);
      expect(one("SELECT thing_id FROM pulls_versions")).toEqual([]);
    });

    await look(9406, id);
    const second = started.at(-1);
    if (second?.job.kind !== "reaches" || second === first)
      throw new Error("no second round");
    const roots = stored.get(second.job.rootsKey) ?? [];
    expect(roots).toContain(oid(1));
    for (const gone of [oid(2), oid(3), oid(4)])
      expect(roots, "what was let go of is no root").not.toContain(gone);
    await answer(9406, second, {
      ok: true,
      kind: "reaches",
      value: holds(commit, []),
    });
    // Comments on commits that descend from it: clearing, over every comment's commit with a hunk.
    await inRepo(9406, (c) => {
      expect(RemovalOps.state(c.sql, id)).toMatchObject({ state: "clearing" });
    });
    await look(9406, id);
    const comments = started.at(-1);
    if (comments?.job.kind !== "reaches" || comments === second)
      throw new Error("no clearing step");
    expect(stored.get(comments.job.rootsKey)?.sort()).toEqual(
      [oid(5), oid(6), oid(7)].sort(),
    );
    // More commits reach it than one answer names: another step, which cleared hunks drop out of.
    await answer(9406, comments, {
      ok: true,
      kind: "reaches",
      value: { ...holds(commit, [oid(5)]), holding_total: 3 },
    });
    await inRepo(9406, (c) => {
      expect(RemovalOps.state(c.sql, id)).toMatchObject({
        state: "clearing",
        commentsCleared: 1,
        commentsUnchecked: 0,
      });
      // The let-go rounds don't use up the clearing steps, and they don't use up the rounds: at
      // the last step, what one answer can't name is counted, never passed over (rev-git).
      c.sql.exec(
        "UPDATE commit_removals SET clears = 199, rounds = 20 WHERE id = ?",
        id,
      );
    });
    await look(9406, id);
    const last = started.at(-1);
    if (last?.job.kind !== "reaches" || last === comments)
      throw new Error("no second clearing step");
    await answer(9406, last, {
      ok: true,
      kind: "reaches",
      value: { ...holds(commit, []), holding_total: 2 },
    });
    await inRepo(9406, (c) => {
      expect(RemovalOps.state(c.sql, id)).toEqual({
        id,
        state: "removing",
        commit,
        letGo: 3,
        commentsCleared: 1,
        commentsUnchecked: 2,
      });
      expect(
        c.sql
          .exec("SELECT comment_id, diff_hunk FROM review_comments ORDER BY 1")
          .toArray(),
        "a comment made on a commit that reaches it",
      ).toEqual([
        { comment_id: 1, diff_hunk: "" },
        { comment_id: 2, diff_hunk: "" },
        { comment_id: 3, diff_hunk: "+fine" },
      ]);
      expect(
        PacksSql.isRoot(c.sql, ReclaimOps.ROOT_QUERIES, commit),
        "no root any more",
      ).toBe(false);
    });

    // The check at the end waits for reclaim to settle.
    const before = started.length;
    await look(9406, id);
    expect(started.length, "not before reclaim has settled").toBe(before);
    await inRepo(9406, (c) => {
      c.storage.transactionSync(() => {
        RemovalOps.afterJob(c.sql, Date.now());
      });
      expect(unqueue(c), "not while reclaim is asked for").toBe(0);
      c.sql.exec("DELETE FROM actor_queue WHERE type = 'packs/reclaim'");
      c.storage.transactionSync(() => {
        PacksSql.clearWork(c.sql, "reclaim-asked");
        RemovalOps.afterJob(c.sql, Date.now());
      });
      expect(unqueue(c), "once reclaim has settled").toBe(1);
    });
    await look(9406, id);
    const end = started.at(-1);
    if (end?.job.kind !== "reaches" || end === second)
      throw new Error("no check at the end");
    expect([stored.get(end.job.rootsKey), end.job.files]).toEqual([[], false]);
    await answer(9406, end, {
      ok: true,
      kind: "reaches",
      value: { ...holds(commit, []), kind: null, stored: false },
    });
    await inRepo(9406, (c) => {
      expect(RemovalOps.state(c.sql, id)).toEqual({
        id,
        state: "gone",
        commit,
        letGo: 3,
        commentsCleared: 1,
        commentsUnchecked: 2,
      });
      // Over: another can be asked.
      expect(RemovalOps.ask(c, oid(8), ADMIN, Date.now()).state).toBe(
        "looking",
      );
    });
  });

  it("looks again when a root appeared during the round, and stops a count that can't tell", async () => {
    const started: JobRequest[] = [];
    await repository(9409, started);
    const commit = oid(9);
    const id = await ready(9409, started, commit, []);
    await inRepo(9409, (c) => {
      RemovalOps.confirm(c, id, ADMIN2, Date.now());
      unqueue(c);
    });
    await look(9409, id);
    // A branch pushed while the round ran: its answer can't say the branch doesn't hold it.
    await inRepo(9409, (c) => {
      c.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/new', ?, NULL)",
        oid(7),
      );
    });
    expect(
      await answer(9409, started.at(-1), {
        ok: true,
        kind: "reaches",
        value: holds(commit, []),
      }),
      "another round",
    ).toBe(1);
    await inRepo(9409, (c) => {
      expect(RemovalOps.state(c.sql, id)).toMatchObject({
        state: "confirmed",
        rounds: 1,
      });
      expect(
        PacksSql.isRoot(c.sql, ReclaimOps.ROOT_QUERIES, commit),
        "still held for the removal",
      ).toBe(true);
    });

    const unsure = await (async () => {
      const started2: JobRequest[] = [];
      await repository(9410, started2);
      const other = await ask(9410, commit);
      await look(9410, other);
      await answer(9410, started2.at(-1), {
        ok: true,
        kind: "reaches",
        value: holds(commit, []),
      });
      await look(9410, other);
      await answer(9410, started2.at(-1), {
        ok: true,
        kind: "reaches",
        value: { ...holds(commit, []), broken: [oid(2)], broken_total: 1 },
      });
      return inRepo(9410, (c) => RemovalOps.state(c.sql, other));
    })();
    expect(unsure).toMatchObject({ state: "stopped", letGo: 0 });
    if (unsure?.state !== "stopped") throw new Error("not stopped");
    expect(unsure.reason).toContain(oid(2));
  });

  it("stops at what's in the way since the look, keeping what it let go of", async () => {
    const started: JobRequest[] = [];
    await repository(9407, started);
    const commit = oid(9);
    const id = await ready(9407, started, commit, [oid(2)]);
    await inRepo(9407, (c) => {
      RemovalOps.confirm(c, id, ADMIN2, Date.now());
      unqueue(c);
    });
    await look(9407, id);
    // The branch at oid(1) now reaches it: pushed since the look.
    await answer(9407, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: holds(commit, [oid(2), oid(1)]),
    });
    await inRepo(9407, (c) => {
      const now = RemovalOps.state(c.sql, id);
      expect(now).toMatchObject({ state: "stopped", letGo: 0 });
      if (now?.state !== "stopped") throw new Error("not stopped");
      expect(now.reason).toBe(
        "In the way since the look: refs/heads/main. Clear it and ask again.",
      );
      expect(
        c.sql.exec("SELECT seq FROM kept_tips").toArray(),
        "nothing is let go of in a round that stops",
      ).toEqual([{ seq: 1 }]);
      expect(
        PacksSql.isRoot(c.sql, ReclaimOps.ROOT_QUERIES, commit),
        "and the commit is no root of its own any more",
      ).toBe(false);
      // Stopped is over: another can be asked.
      expect(RemovalOps.ask(c, oid(8), ADMIN, Date.now()).state).toBe(
        "looking",
      );
    });
  });
});

describe("removing a commit for good: the Repo's routes", () => {
  /** Account `id` signed in; 11 owns every repository `repository` makes. */
  async function signedIn(id: number): Promise<Record<string, string>> {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "user",
        id,
        login: "u" + String(id),
        owner: null,
        chain: [],
        token: null,
        grantVersion: null,
        credential: { kind: "signed-in" },
        session: null,
      },
    });
    return {
      authorization: "Bearer " + seal,
      "content-type": "application/json",
    };
  }

  it("asks, reads and confirms for the repository's administrator only", async () => {
    const started: JobRequest[] = [];
    await repository(9408, started);
    const admin = await signedIn(11);
    const other = await signedIn(12);
    const at = (path: string, init: RequestInit = {}): Promise<Response> =>
      stub(9408).fetch("https://repo/refs/kept/removals" + path, init);
    const post = (
      path: string,
      headers: Record<string, string>,
      body?: unknown,
    ): Promise<Response> =>
      at(path, {
        method: "POST",
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const commit = oid(9);

    expect((await post("", {}, { commit })).status).toBe(401);
    expect((await post("", other, { commit })).status).toBe(404);
    expect((await post("", admin, { commit: "main" })).status).toBe(400);
    expect((await post("", admin, {})).status).toBe(400);
    const asked = await post("", admin, { commit });
    const { id } = await asked.json<{ id: number }>();
    expect(asked.status).toBe(202);
    await inRepo(9408, (c) => unqueue(c));
    expect(
      await (await at("/" + String(id), { headers: admin })).json(),
    ).toEqual({ id, state: "looking" });
    expect((await at("/" + String(id), { headers: other })).status).toBe(404);
    expect((await at("/999", { headers: admin })).status).toBe(404);
    expect((await at("/x1", { headers: admin })).status).toBe(404);
    const early = await post(`/${String(id)}/confirm`, admin);
    expect([early.status, await early.text()]).toEqual([
      409,
      expect.stringContaining("looking, not ready"),
    ]);

    await look(9408, id);
    await answer(9408, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: holds(commit, []),
    });
    await look(9408, id);
    await answer(9408, started.at(-1), {
      ok: true,
      kind: "reaches",
      value: holds(commit, [oid(2)]),
    });
    expect((await post(`/${String(id)}/confirm`, other)).status).toBe(404);
    const confirmed = await post(`/${String(id)}/confirm`, admin);
    expect([confirmed.status, await confirmed.json()]).toEqual([
      202,
      {
        id,
        state: "confirmed",
        commit,
        confirmedBy: { accountId: 11, ownerId: null },
        rounds: 0,
        letGo: 0,
      },
    ]);
    expect((await at("", { headers: admin })).status, "no list").toBe(405);
    // A service's own seal isn't taken here at all (the route accepts principals and collab seals);
    // one acting for no one would be refused by actorOf, having nobody to record.
    const service = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "construct", anonymous: true },
    });
    expect(
      (
        await post(
          "",
          {
            authorization: "Bearer " + service,
            "content-type": "application/json",
          },
          { commit: oid(8) },
        )
      ).status,
    ).toBe(401);
  });
});
