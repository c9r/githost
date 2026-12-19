// Reclaim in the Workers runtime (packs/reclaim-ops.ts): the scan and the rewrite started as
// Container jobs on a fake engine, reported to RepoDomain's POST /packs/jobs/:job_id, and swapped by
// packs/swap. Every aspect's roots reach the job, and a root that moved during a rewrite collects it
// again under the same key rather than swapping without it.
import { actOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub, SqlStorage } from "@cloudflare/workers-types";
import type { Claims } from "@githost/lib/claims";
import { describe, expect, it, vi } from "vitest";
import {
  type Job,
  type JobRequest,
  type PackJobReport,
  type RootsRead,
  rootsDigest,
} from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import updateGuard from "../migrations/packs/0022-update-guard.sql";
import * as CollectOps from "../src/packs/collect-ops.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as GuardSql from "../src/packs/guard-sql.ts";
import {
  JOB_DEADLINE_MS,
  type ReclaimMessage,
  type RepackMessage,
  type SwapMessage,
} from "../src/packs/jobs.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import { reclaimPick } from "../src/packs/plan.ts";
import * as Holders from "../src/packs/holders.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import * as ReadableOps from "../src/packs/readable-ops.ts";
import * as RefsActor from "../src/refs/refs-actor.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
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

/** Each job's roots object as the fake engine stored it, by key. */
const stored = new Map<string, string[]>();

/**
 * A job's roots as the engine is given them: its roots object, as stored before the start, with
 * its delta applied as EngineDomain's withRoots does (the visible first).
 */
function linesOf(job: Job): string[] {
  if (job.kind === "repack" || job.kind === "index" || job.kind === "mirror")
    throw new Error(`a ${job.kind} has no roots`);
  const key =
    job.kind === "scan" || job.kind === "rewrite" || job.kind === "check"
      ? job.roots.key
      : job.rootsKey;
  const roots = stored.get(key);
  if (roots === undefined) throw new Error(`${key} not stored`);
  const delta =
    job.kind === "scan" || job.kind === "rewrite" || job.kind === "check"
      ? job.roots.delta
      : undefined;
  if (delta === undefined) return roots;
  const removed = new Set(delta.removed);
  return [
    ...roots.slice(0, delta.base).filter((o) => !removed.has(o)),
    ...delta.visible,
    ...roots.slice(delta.base).filter((o) => !removed.has(o)),
    ...delta.kept,
  ];
}

/** The roots a job was started with, as a set. */
function rootsOf(job: Job): string[] {
  return [...linesOf(job)].sort();
}

/** An object id from a small number: distinct, and sorted as the number is. */
const oid = (n: number): string => n.toString(16).padStart(40, "0");

const fail = (): never => {
  throw new Error("not there");
};

/**
 * A constructed repository with `n` packs and a branch, its engine's startJob recorded; while
 * `engine.down`, a start fails after it's recorded (the call lost). Its /revive lifts every
 * tombstone it's asked to.
 */
/** Repositories whose engine is one from before /revive: it answers, and lifts no tombstone. */
const liftsNothing = new Set<number>();

async function repository(
  repoId: number,
  n: number,
  started: JobRequest[],
  engine: { down: boolean } = { down: false },
): Promise<string[]> {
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
        revive(req) {
          return Promise.resolve({
            revived: liftsNothing.has(repoId) ? [] : req.revive,
            forgotten: [],
          });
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
      name: "reclaim" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  const keys = Array.from(
    { length: n },
    (_, i) =>
      `r${String(repoId)}/${String(1700000000000 + i)}-p${String(i)}.pack`,
  );
  await inRepo(repoId, (context) => {
    context.storage.transactionSync(() => {
      for (const key of keys)
        listPack(
          context.sql,
          {
            key,
            objects: 10,
            bytes: 1000,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
          },
          1,
        );
      context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        oid(1),
      );
    });
  });
  return keys;
}

async function post(
  repoId: number,
  jobId: string,
  body: PackJobReport,
): Promise<Response> {
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
  });
  return stub(repoId).fetch(`https://repo/packs/jobs/${jobId}`, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** Report `result` for the job `req` started, and swap it. */
async function reportAndSwap(
  repoId: number,
  req: JobRequest,
  result: PackJobReport["result"],
): Promise<void> {
  const report: PackJobReport = {
    repo: "r" + String(repoId),
    job_id: req.job_id,
    kind: req.job.kind,
    ...rootsRead(req.job_id),
    result,
  };
  expect((await post(repoId, req.job_id, report)).status).toBe(200);
  await inRepo(repoId, async (c) => {
    await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
  });
}

/** The rewrite `req` started. */
function rewriteOf(
  req: JobRequest | undefined,
): Extract<Job, { kind: "rewrite" }> {
  if (req === undefined || req.job.kind !== "rewrite")
    throw new Error("no rewrite started");
  return req.job;
}

const queued = (sql: SqlStorage, type: string): number =>
  sql.exec("SELECT 1 FROM actor_queue WHERE type = ?", type).toArray().length;

/**
 * The garbage packs, without the jobs' roots objects and the scans' reachable sets (each job's own,
 * checked apart).
 */
const garbage = (sql: SqlStorage): string[] =>
  sql
    .exec<{ key: string }>(
      "SELECT key FROM pack_garbage WHERE key NOT LIKE '%.roots' AND key NOT LIKE '%.reach' ORDER BY key",
    )
    .toArray()
    .map((r) => r.key);

/**
 * A rewrite a moved root refused is collected again a minute on (RECLAIM_COLLECT_MS), not at once:
 * nothing starts before then. The minute passes here.
 */
async function collectDue(
  c: Repo.Context,
  started: JobRequest[],
): Promise<void> {
  const due = PacksSql.selectWork(c.sql, "reclaim");
  expect(due).toBeGreaterThan(Date.now() + ReclaimOps.RECLAIM_COLLECT_MS / 2);
  const before = started.length;
  await ReclaimOps.reclaim(c);
  expect(started.length).toBe(before);
  PacksSql.setWork(c.sql, "reclaim", Date.now());
}

/** Mark reclaim due now and run its message. */
/** The packs/revive a put-back enqueued, run now. */
async function revived(repoId: number, failures = 0): Promise<void> {
  await inRepo(repoId, (c) =>
    ReclaimOps.revive(c, { type: "packs/revive", failures }),
  );
}

async function step(repoId: number): Promise<void> {
  await inRepo(repoId, async (c) => {
    c.storage.transactionSync(() => {
      ReclaimOps.markReclaim(c.sql, Date.now());
    });
    await ReclaimOps.reclaim(c);
  });
}

describe("reclaim and repack", () => {
  it("lets a repack due go between reclaim's jobs, and goes on once it has", async () => {
    const started: JobRequest[] = [];
    await repository(9266, 2, started);
    const ended = (sql: SqlStorage, id: string, kind: string, at: number) =>
      sql.exec(
        "INSERT INTO pack_jobs (job_id, kind, state, inputs, output_key, started_at, deadline) VALUES (?, ?, 'swapped', '[]', NULL, ?, ?)",
        id,
        kind,
        at,
        at + 1,
      );
    // A repack marked with no message behind it holds nothing up.
    await inRepo(9266, (c) => {
      ended(c.sql, "s-1", "scan", 1);
      PacksSql.markWork(c.sql, "repack", Date.now());
    });
    await step(9266);
    expect(started.map((r) => r.job.kind)).toEqual(["scan"]);
    started.length = 0;
    // The last job was a reclaim step, and a repack is due and queued: reclaim waits its turn.
    await inRepo(9266, (c) => {
      c.sql.exec("DELETE FROM pack_jobs");
      ended(c.sql, "s-1", "scan", 1);
      QueueSql.enqueue(
        c.sql,
        { type: "packs/repack" },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    });
    await step(9266);
    expect(started).toEqual([]);
    // The repack went (here, as one that ended): reclaim goes now.
    await inRepo(9266, (c) => {
      ended(c.sql, "r-1", "repack", 2);
    });
    await step(9266);
    expect(started.map((r) => r.job.kind)).toEqual(["scan"]);
  });

  it("wakes the reclaim step that let it go first when a repack finds nothing to merge", async () => {
    await repository(9267, 2, []);
    await inRepo(9267, async (c) => {
      c.storage.transactionSync(() => {
        ReclaimOps.markReclaim(c.sql, Date.now());
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'packs/reclaim'");
      });
      await JobsOps.repack(c);
      expect(queued(c.sql, "packs/reclaim")).toBe(1);
    });
  });

  it("marks the visible packs after a hidden one as holding duplicates when a rewrite makes it visible", async () => {
    const [p0, p1] = await repository(9268, 2, []);
    if (p0 === undefined || p1 === undefined) throw new Error("two packs");
    await inRepo(9268, (c) => {
      const hidden = "r9268/1700000000005-h.pack";
      const later = "r9268/1700000000006-later.pack";
      const cut = { bottom: [], heads: ["a".repeat(40)] };
      c.storage.transactionSync(() => {
        listPack(
          c.sql,
          {
            key: hidden,
            objects: 4,
            bytes: 400,
            duplicates: 0,
            agent: "x",
            cut: null,
            merged: null,
            hidden: true,
          },
          1,
        );
        // Counted without the hidden pack, as insertPack and a scan count it.
        listPack(
          c.sql,
          {
            key: later,
            objects: 4,
            bytes: 400,
            duplicates: 0,
            agent: "x",
            cut,
            merged: null,
          },
          2,
        );
        PacksSql.replaceInPlace(c.sql, hidden, {
          key: "r9268/1700000000007-out.pack",
          objects: 3,
          bytes: 300,
          deduplicated: 0,
        });
      });
      const byKey = new Map(PacksSql.select(c.sql).map((p) => [p.key, p]));
      // Older than the hidden pack: counted against it as against any.
      expect(byKey.get(p0)?.duplicates).toBe(0);
      expect(byKey.get(later)).toMatchObject({ duplicates: 1, cut });
      expect(byKey.get("r9268/1700000000007-out.pack")).toMatchObject({
        duplicates: 0,
        hidden: false,
      });
      // A visible pack's rewrite marks nothing.
      c.sql.exec("UPDATE packs SET duplicates = 0 WHERE key = ?", later);
      PacksSql.replaceInPlace(c.sql, p1, {
        key: "r9268/1700000000008-p1.pack",
        objects: 9,
        bytes: 900,
        deduplicated: 0,
      });
      expect(
        PacksSql.select(c.sql).find((p) => p.key === later)?.duplicates,
      ).toBe(0);
    });
  });
});

describe("reclaim", () => {
  it("merges unmarked hidden packs among themselves into a hidden pack, given every pack", async () => {
    const started: JobRequest[] = [];
    const visible = await repository(9270, 2, started);
    const hidden = Array.from(
      { length: 70 },
      (_, i) => `r9270/${String(1700000000100 + i)}-h${String(i)}.pack`,
    );
    const marked = "r9270/1700000000200-marked.pack";
    await inRepo(9270, (c) => {
      c.storage.transactionSync(() => {
        for (const key of [...hidden, marked])
          listPack(
            c.sql,
            {
              key,
              objects: 2,
              bytes: 200,
              duplicates: 0,
              agent: "githost",
              cut: null,
              merged: null,
              hidden: true,
              ...(key === marked ? { stray: [PacksSql.UNKNOWN_TIP] } : {}),
            },
            1,
          );
      });
    });
    await inRepo(9270, (c) => JobsOps.repack(c));
    const req = started.at(-1);
    const job = req?.job;
    if (req === undefined || job?.kind !== "repack")
      throw new Error("no repack started");
    const merge = job.merge;
    // The visible two aren't due; the hidden ones are, the oldest 64 at most, the marked one left out.
    expect(merge).toEqual(hidden.slice(0, 64));
    expect(merge.every((k) => hidden.includes(k))).toBe(true);
    expect(merge).not.toContain(marked);
    // Given every pack, so what it leaves out stays listed.
    expect(req.scope.keys).toEqual(
      expect.arrayContaining([...visible, ...hidden, marked]),
    );
    await reportAndSwap(9270, req, {
      ok: true,
      kind: "repack",
      value: { key: job.key, objects: 2 * merge.length, bytes: 300 },
    });
    await inRepo(9270, (c) => {
      const listed = PacksSql.select(c.sql);
      const out = listed.find((p) => p.key === job.key);
      expect(out).toMatchObject({ hidden: true, cut: null });
      expect(out?.stray ?? []).toEqual([]);
      expect(listed.some((p) => merge.includes(p.key))).toBe(false);
      expect(listed.find((p) => p.key === marked)?.hidden).toBe(true);
      // The packs a clone is given are as they were.
      expect(listed.filter((p) => !p.hidden).map((p) => p.key)).toEqual(
        visible,
      );
    });
  });

  it("logs each swap's outcome with the list it leaves", async () => {
    const started: JobRequest[] = [];
    const keys = await repository(9269, 2, started);
    const [, pick] = keys;
    if (pick === undefined) throw new Error("two packs");
    await inRepo(9269, (c) => {
      PacksSql.replaceLive(
        c.sql,
        [
          {
            key: pick,
            bytes: 1000,
            live: 500,
            unreachable: 500,
            duplicates: 0,
          },
        ],
        1,
      );
    });
    await step(9269);
    const req = started.at(-1);
    if (req === undefined) throw new Error("no job");
    const job = rewriteOf(req);
    await inRepo(9269, (c) =>
      c.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/moved', ?, NULL)",
        oid(41),
      ),
    );
    const info = vi.spyOn(console, "info");
    try {
      await reportAndSwap(9269, req, {
        ok: true,
        kind: "rewrite",
        value: {
          key: job.key,
          objects: 4,
          bytes: 400,
          deduplicated: 0,
          kept: null,
          extras: [],
        },
      });
      expect(info.mock.calls.map((c) => String(c[0]))).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `^packs: r9269 swap rewrite ${req.job_id} refused: a root moved[^,]*, [0-9]+ s after its start; 2 listed \\(0 hidden, 0 marked, 2 held by a rewrite\\)$`,
          ),
        ),
      );
    } finally {
      info.mockRestore();
    }
  });

  it("puts a scan's reachable set in force at its swap, beside the packs listed since that may be read whole", async () => {
    const started: JobRequest[] = [];
    const [p0, p1] = await repository(9250, 2, started);
    if (p0 === undefined || p1 === undefined) throw new Error("two packs");
    const garbageAll = (sql: SqlStorage): string[] =>
      sql
        .exec<{ key: string }>("SELECT key FROM pack_garbage ORDER BY key")
        .toArray()
        .map((r) => r.key);
    await inRepo(9250, (c) => {
      // Before any scan: every pack but one holding a tip no ref reached.
      expect(PacksSql.selectReadable(c.sql)).toEqual({
        reach: null,
        fresh: [p0, p1],
      });
      c.sql.exec("UPDATE packs SET stray = 'unknown' WHERE key = ?", p1);
      expect(PacksSql.selectReadable(c.sql)).toEqual({
        reach: null,
        fresh: [p0],
      });
    });
    await step(9250);
    const scan = started[0];
    if (scan?.job.kind !== "scan") throw new Error("no scan started");
    const reach = scan.job.reach;
    if (reach === undefined) throw new Error("no set asked for");
    expect(reach).toMatch(/^r9250\/[0-9]+-[0-9a-f-]+\.reach$/);
    // A push lands while it runs: after its roots were copied, so it's no part of the set.
    const p2 = "r9250/1700000000009-p2.pack";
    await inRepo(9250, (c) => {
      expect(garbageAll(c.sql)).toContain(reach);
      c.storage.transactionSync(() => {
        listPack(
          c.sql,
          {
            key: p2,
            objects: 1,
            bytes: 100,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
          },
          1,
        );
      });
    });
    const live = (key: string, unreachable: number) => ({
      key,
      bytes: 1000,
      live: 1000 - unreachable,
      unreachable,
      duplicates: 0,
    });
    await reportAndSwap(9250, scan, {
      ok: true,
      kind: "scan",
      value: {
        packs: [live(p0, 0), live(p1, 400)],
        reachable: 25,
        missing: 0,
        reach,
      },
    });
    await inRepo(9250, (c) => {
      expect(PacksSql.selectReach(c.sql)?.key).toBe(reach);
      expect(garbageAll(c.sql)).not.toContain(reach);
      // The set judges p0 and p1; p2 was listed since, and may be read whole.
      expect(PacksSql.selectReadable(c.sql)).toEqual({ reach, fresh: [p2] });
      // A merge of p2 with p0, which held nothing unreachable, may be too. With p1, which did, only
      // the set vouches for it, and what it took from p2 waits for the next scan.
      expect(PacksSql.selectMergeJudged(c.sql, [p0, p2])).toEqual({
        judged: false,
        fresh: true,
      });
      expect(PacksSql.selectMergeJudged(c.sql, [p1, p2])).toEqual({
        judged: true,
        fresh: true,
      });
      expect(PacksSql.selectMergeJudged(c.sql, [p0, p1])).toEqual({
        judged: true,
        fresh: false,
      });
    });
    // A scan whose engine stored another key (or none): the set in force stays, and its own goes.
    // (Without p1, which the next step would rewrite rather than scan.)
    await inRepo(9250, (c) => {
      c.storage.transactionSync(() => {
        PacksSql.deletePack(c.sql, p1);
      });
    });
    await step(9250);
    const again = started[1];
    if (again?.job.kind !== "scan" || again.job.reach === undefined)
      throw new Error("no second scan");
    const second = again.job.reach;
    await reportAndSwap(9250, again, {
      ok: true,
      kind: "scan",
      value: {
        packs: [live(p0, 0), live(p2, 0)],
        reachable: 26,
        missing: 0,
      },
    });
    await inRepo(9250, (c) => {
      expect(PacksSql.selectReach(c.sql)?.key).toBe(reach);
      expect(garbageAll(c.sql)).toContain(second);
    });
  });

  it("still gives a read by id what was saved since the scan after a merge, which never takes it in with what only the set vouches for", async () => {
    // A wiki save writes its page's blob B in a pack listed since the scan; a merge then due (that
    // pack overlaps older ones) once took it in with an older pack holding what the scan found
    // unreachable. Only the set vouched for the output, and B wasn't in the set: the next save's
    // read of B by id as its base was refused, and the save answered 409 until the next scan ended.
    const started: JobRequest[] = [];
    const [p0, p1] = await repository(9272, 2, started);
    if (p0 === undefined || p1 === undefined) throw new Error("two packs");
    await step(9272);
    const scan = started[0];
    if (scan?.job.kind !== "scan" || scan.job.reach === undefined)
      throw new Error("no scan started");
    const reach = scan.job.reach;
    const live = (key: string, unreachable: number) => ({
      key,
      bytes: 1000,
      live: 1000 - unreachable,
      unreachable,
      duplicates: 0,
    });
    await reportAndSwap(9272, scan, {
      ok: true,
      kind: "scan",
      value: {
        packs: [live(p0, 0), live(p1, 400)],
        reachable: 25,
        missing: 0,
        reach,
      },
    });
    const blob = oid(9);
    const p2 = "r9272/1700000000009-p2.pack";
    await inRepo(9272, (c) => {
      c.storage.transactionSync(() => {
        listPack(
          c.sql,
          {
            key: p2,
            objects: 10,
            bytes: 1000,
            duplicates: 1,
            agent: "acme",
            cut: null,
            merged: null,
          },
          1,
        );
      });
      expect(ReadableOps.readableFor(c, [blob])).toEqual({
        reach,
        fresh: [p2],
        ids: [blob],
      });
    });
    // The merge due takes every pack, by size, but never p1 (judged) with p2 (fresh): the newer side
    // goes, with p0, which the set found wholly reachable.
    started.length = 0;
    await inRepo(9272, (c) => JobsOps.repack(c));
    const req = started[0];
    if (req?.job.kind !== "repack") throw new Error("no merge started");
    expect(req.job.merge).toEqual([p0, p2]);
    const merged = req.job.key;
    await reportAndSwap(9272, req, {
      ok: true,
      kind: "repack",
      value: { key: merged, objects: 20, bytes: 2000 },
    });
    await inRepo(9272, (c) => {
      expect(PacksSql.select(c.sql).map((p) => p.key)).toEqual([p1, merged]);
      // The next save reads B by id: the merge that holds it now is listed as p2 was.
      expect(ReadableOps.readableFor(c, [blob])).toEqual({
        reach,
        fresh: [merged],
        ids: [blob],
      });
    });
    // A merge of both sides, had one been planned, is refused at its swap, its inputs left listed.
    const mixed = `r9272/${String(Date.now())}-mixed.pack`;
    await inRepo(9272, (c) => {
      c.storage.transactionSync(() => {
        PacksSql.insertJob(c.sql, {
          jobId: "mixed",
          kind: "repack",
          inputs: [p1, merged],
          outputKey: mixed,
          startedAt: Date.now(),
          deadline: Date.now() + JOB_DEADLINE_MS,
        });
      });
    });
    const report: PackJobReport = {
      repo: "r9272",
      job_id: "mixed",
      kind: "repack",
      result: {
        ok: true,
        kind: "repack",
        value: { key: mixed, objects: 30, bytes: 3000 },
      },
    };
    expect((await post(9272, "mixed", report)).status).toBe(200);
    await inRepo(9272, async (c) => {
      await JobsOps.swap(c, { type: "packs/swap", jobId: "mixed" });
      expect(PacksSql.selectJob(c.sql, "mixed")?.state).toBe("refused");
      expect(PacksSql.select(c.sql).map((p) => p.key)).toEqual([p1, merged]);
      expect(ReadableOps.readableFor(c, [blob])).toEqual({
        reach,
        fresh: [merged],
        ids: [blob],
      });
    });
  });

  it("still gives a read by id what was pushed since the scan after a branch is deleted, but not once an administrator expires kept tips", async () => {
    // githost.ai, 2026-12-16: every land.ts merge on main since the last scan answered "not our ref"
    // to a fetch by its id once main had moved on and some proposal branch was deleted or
    // force-pushed (the deletion marked every pack stray), so CI's checkout of a pending run failed.
    const started: JobRequest[] = [];
    const [p0] = await repository(9262, 1, started);
    if (p0 === undefined) throw new Error("one pack");
    await step(9262);
    const scan = started[0];
    if (scan?.job.kind !== "scan" || scan.job.reach === undefined)
      throw new Error("no scan started");
    const reach = scan.job.reach;
    await reportAndSwap(9262, scan, {
      ok: true,
      kind: "scan",
      value: {
        packs: [
          { key: p0, bytes: 1000, live: 1000, unreachable: 0, duplicates: 0 },
        ],
        reachable: 10,
        missing: 0,
        reach,
      },
    });
    // A merge lands on main and a branch is pushed beside it, in a pack listed since the scan; then
    // main moves on, so the merge is no ref's tip.
    const merge = oid(2);
    const p1 = "r9262/1700000000001-p1.pack";
    const write = {
      act: actOf(11),
      reason: "push",
      session: null,
    } as const;
    const move = (
      c: Repo.Context,
      name: string,
      old: string,
      next: string,
      forced: boolean,
    ): void => {
      c.storage.transactionSync(() => {
        const [r] = RefsOps.apply(
          { context: c, claims: undefined, iss: undefined },
          [{ name, old, new: next, forced }],
          write,
          Date.now(),
          true,
        );
        expect(r?.ok).toBe(true);
      });
    };
    await inRepo(9262, (c) => {
      c.storage.transactionSync(() => {
        listPack(
          c.sql,
          {
            key: p1,
            objects: 3,
            bytes: 300,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
          },
          1,
        );
      });
      move(c, "refs/heads/main", oid(1), merge, false);
      move(c, "refs/heads/topic", "0".repeat(40), oid(3), false);
      move(c, "refs/heads/main", merge, oid(4), false);
      expect(ReadableOps.readableFor(c, [merge])).toEqual({
        reach,
        fresh: [p1],
        ids: [merge],
      });
      // The branch is deleted: its old tip is kept, and no clone may be streamed the packs now.
      move(c, "refs/heads/topic", oid(3), "0".repeat(40), true);
      const listed = PacksSql.select(c.sql);
      expect(listed.map((p) => p.stray)).toEqual([["moved"], ["moved"]]);
      // A read by id still may be given the merge, which main reaches.
      expect(ReadableOps.readableFor(c, [merge])).toEqual({
        reach,
        fresh: [p1],
        ids: [merge],
      });
    });
    // An administrator expires the kept tips, to be rid of what only they reached: no pack listed
    // since the scan vouches for a read by id until the next scan.
    const expired = await stub(9262).fetch("https://repo/refs/kept/expire", {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "api",
            key: TEST_KEYS.apiPrivate,
            sub: { kind: "service", purpose: "kept-expire", anonymous: true },
          })),
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(expired.status).toBe(202);
    await inRepo(9262, (c) => {
      expect(PacksSql.select(c.sql).map((p) => p.stray)).toEqual([
        ["moved", "unknown"],
        ["moved", "unknown"],
      ]);
      expect(ReadableOps.readableFor(c, [merge])).toEqual({
        reach,
        fresh: [],
        ids: [merge],
      });
    });
  });

  it("no pack listed since the scan vouches for a read by id once an administrator removes a kept tip", async () => {
    const started: JobRequest[] = [];
    const [p0] = await repository(9263, 1, started);
    if (p0 === undefined) throw new Error("one pack");
    const owner: Claims = {
      kind: "user",
      id: 11,
      login: "acme",
      owner: null,
      chain: [],
      token: null,
      grantVersion: null,
      credential: { kind: "signed-in" },
      session: null,
    };
    const tip = oid(5);
    await inRepo(9263, async (c) => {
      const access = { context: c, claims: owner, iss: undefined };
      c.storage.transactionSync(() => {
        RefsOps.apply(
          access,
          [{ name: "refs/heads/topic", old: "0".repeat(40), new: tip }],
          {
            act: actOf(11),
            reason: "push",
            session: null,
          },
          Date.now(),
          true,
        );
        RefsOps.apply(
          access,
          [{ name: "refs/heads/topic", old: tip, new: "0".repeat(40) }],
          {
            act: actOf(11),
            reason: "push",
            session: null,
          },
          Date.now(),
          true,
        );
      });
      // Before any scan, a deletion's mark leaves the pack readable by id.
      expect(PacksSql.select(c.sql).map((p) => p.stray)).toEqual([["moved"]]);
      expect(PacksSql.selectReadable(c.sql).fresh).toEqual([p0]);
      const [kept] = c.sql
        .exec<{ seq: number }>("SELECT seq FROM kept_tips")
        .toArray();
      if (kept === undefined) throw new Error("no kept tip");
      await RefsOps.removeKept(access, kept.seq, undefined, Date.now());
      expect(PacksSql.selectReadable(c.sql).fresh).toEqual([]);
    });
  });

  it("scans between a rewrite's refused swaps once the reachable set is stale, so a busy repository's set stays current", async () => {
    // githost#28: on githost/githost a ref moves every minute or two, every rewrite's swap found a
    // root moved and collected again, and the scan waited behind it for good.
    const started: JobRequest[] = [];
    const [p0, p1] = await repository(9264, 2, started);
    if (p0 === undefined || p1 === undefined) throw new Error("two packs");
    await step(9264);
    const scan = started[0];
    if (scan?.job.kind !== "scan" || scan.job.reach === undefined)
      throw new Error("no scan started");
    const live = (key: string, unreachable: number) => ({
      key,
      bytes: 1000,
      live: 1000 - unreachable,
      unreachable,
      duplicates: 0,
    });
    await reportAndSwap(9264, scan, {
      ok: true,
      kind: "scan",
      value: {
        packs: [live(p0, 0), live(p1, 400)],
        reachable: 25,
        missing: 0,
        reach: scan.job.reach,
      },
    });
    await inRepo(9264, (c) => ReclaimOps.reclaim(c));
    const rewrite = rewriteOf(started[1]);
    expect(rewrite.pack).toBe(p1);
    // A push lands while it runs: a new pack, and a ref at a root the rewrite wasn't given.
    const p2 = "r9264/1700000000009-p2.pack";
    await inRepo(9264, (c) => {
      c.storage.transactionSync(() => {
        listPack(
          c.sql,
          {
            key: p2,
            objects: 1,
            bytes: 100,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
          },
          1,
        );
        c.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/topic', ?, NULL)",
          oid(9),
        );
      });
    });
    const req = started[1];
    if (req === undefined) throw new Error("no rewrite");
    await reportAndSwap(9264, req, {
      ok: true,
      kind: "rewrite",
      value: {
        key: rewrite.key,
        objects: 6,
        bytes: 600,
        deduplicated: 0,
        kept: null,
        extras: [],
      },
    });
    await inRepo(9264, async (c) => {
      expect(PacksSql.selectJob(c.sql, req.job_id)?.state).toBe("refused");
      // Scanned a minute ago: the rewrite collects again, a minute on.
      PacksSql.setScannedAt(c.sql, Date.now() - 60_000);
      await collectDue(c, started);
      await ReclaimOps.reclaim(c);
    });
    expect(started[2]?.job.kind).toBe("rewrite");
    const again = started[2];
    if (again === undefined) throw new Error("no collect");
    // It's refused too (the root moved again); by now the set is RECLAIM_STRAY_MS old, with a pack
    // listed since it: the next step scans, though there's still a pick.
    await inRepo(9264, async (c) => {
      c.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/topic'",
        oid(10),
      );
    });
    await reportAndSwap(9264, again, {
      ok: true,
      kind: "rewrite",
      value: {
        key: rewrite.key,
        objects: 6,
        bytes: 600,
        deduplicated: 0,
        kept: null,
        extras: [],
      },
    });
    await inRepo(9264, async (c) => {
      expect(PacksSql.selectJob(c.sql, again.job_id)?.state).toBe("refused");
      PacksSql.setScannedAt(c.sql, Date.now() - 11 * 60_000);
      await collectDue(c, started);
      await ReclaimOps.reclaim(c);
    });
    const second = started[3];
    if (second?.job.kind !== "scan" || second.job.reach === undefined)
      throw new Error("no scan between the rewrites");
    const secondReach = second.job.reach;
    expect(rootsOf(second.job)).toContain(oid(10));
    await reportAndSwap(9264, second, {
      ok: true,
      kind: "scan",
      value: {
        packs: [live(p0, 0), live(p1, 400), live(p2, 0)],
        reachable: 27,
        missing: 0,
        reach: secondReach,
      },
    });
    await inRepo(9264, async (c) => {
      expect(PacksSql.selectReach(c.sql)?.key).toBe(secondReach);
      expect(PacksSql.selectReadable(c.sql).fresh).toEqual([]);
      // Then the rewrite has its turn again, collecting what it stored.
      await ReclaimOps.reclaim(c);
    });
    const third = rewriteOf(started[4]);
    expect(third.pack).toBe(p1);
    expect(third.key).toBe(rewrite.key);
  });

  it("scans, then rewrites the pick in place, lists its extras, and forgets the old pack", async () => {
    const started: JobRequest[] = [];
    const keys = await repository(9201, 3, started);
    const [p0, p1, p2] = keys;
    if (p0 === undefined || p1 === undefined || p2 === undefined)
      throw new Error("three packs");

    // A kept tip expiring marks the scan due, once.
    await inRepo(9201, (c) => {
      c.storage.transactionSync(() => {
        ReclaimOps.noteReclaim(c.sql, Date.now());
        ReclaimOps.noteReclaim(c.sql, Date.now());
      });
      expect(queued(c.sql, "packs/reclaim")).toBe(1);
    });
    await inRepo(9201, (c) => ReclaimOps.reclaim(c));
    const scan = started[0];
    if (scan?.job.kind !== "scan") throw new Error("no scan started");
    expect(rootsOf(scan.job)).toEqual([oid(1)]);
    expect(scan.scope.keys).toEqual(keys);

    // p1 holds unreachable bytes: the rewrite's pick, and due at once.
    const live = (key: string, unreachable: number) => ({
      key,
      bytes: 1000,
      live: 1000 - unreachable,
      unreachable,
      duplicates: 0,
    });
    // Both hold a refused ref's commits, as far as anyone knew: p2's are reached after all.
    await inRepo(9201, (c) => {
      c.sql.exec(
        "UPDATE packs SET stray = 'unknown' WHERE key IN (?, ?)",
        p1,
        p2,
      );
    });
    await reportAndSwap(9201, scan, {
      ok: true,
      kind: "scan",
      value: {
        packs: [live(p0, 0), live(p1, 400), live(p2, 0)],
        reachable: 25,
        missing: 0,
      },
    });
    await inRepo(9201, async (c) => {
      expect(PacksSql.selectJob(c.sql, scan.job_id)?.state).toBe("swapped");
      expect(PacksSql.selectLive(c.sql).map((p) => p.unreachable)).toEqual([
        0, 400, 0,
      ]);
      expect(PacksSql.select(c.sql).map((p) => p.stray)).toEqual([
        undefined,
        ["unknown"],
        undefined,
      ]);
      await ReclaimOps.reclaim(c);
    });
    const rewrite = rewriteOf(started[1]);
    expect(rewrite.pack).toBe(p1);
    expect(rootsOf(rewrite)).toEqual([oid(1)]);
    expect(rewrite.key.startsWith("r9201/")).toBe(true);

    const req = started[1];
    if (req === undefined) throw new Error("no rewrite");
    await reportAndSwap(9201, req, {
      ok: true,
      kind: "rewrite",
      value: {
        key: rewrite.key,
        objects: 6,
        bytes: 600,
        deduplicated: 0,
        kept: null,
        extras: [{ key: rewrite.extra, objects: 1, bytes: 20 }],
      },
    });
    await inRepo(9201, (c) => {
      const list = PacksSql.select(c.sql);
      // In place, the extra after the rest: it holds what only the old pack held.
      expect(list.map((p) => p.key)).toEqual([
        p0,
        rewrite.key,
        p2,
        rewrite.extra,
      ]);
      expect(list[1]).toMatchObject({
        objects: 6,
        bytes: 600,
        duplicates: 0,
        merged: [p1],
      });
      expect(list[3]).toMatchObject({ duplicates: 0, merged: [p1] });
      // The extra holds what roots that moved meanwhile reach, a kept tip's perhaps: no clone is
      // given it until a scan looks.
      expect(
        list.filter((p) => p.stray !== undefined).map((p) => p.key),
      ).toEqual([rewrite.extra]);
      expect(garbage(c.sql)).toEqual([p1]);
      expect(PacksSql.selectForget(c.sql)).toEqual([p1]);
      expect(PacksSql.selectCacheEpoch(c.sql)).toBe(1);
      expect(PacksSql.selectCollect(c.sql)).toBe(undefined);
      expect(PacksSql.selectJob(c.sql, req.job_id)?.state).toBe("swapped");
      // Both jobs walk from the one roots object in force (the base), which isn't garbage while it is.
      for (const j of [scan, req]) {
        if (j.job.kind !== "scan" && j.job.kind !== "rewrite")
          throw new Error("not a reclaim job");
        expect(j.job.roots.key).toBe(PacksSql.selectRootsBase(c.sql)?.key);
        expect(
          c.sql
            .exec("SELECT 1 FROM pack_garbage WHERE key = ?", j.job.roots.key)
            .toArray(),
        ).toEqual([]);
      }
    });
    // The next grant names the old pack in `forget`, so no engine serves it again.
    await step(9201);
    const next = started[2];
    expect(next?.scope.forget).toEqual([p1]);
    expect(next?.job.kind).toBe("scan");
  });

  it("collects a rewrite again under the same key when any aspect's root moved", async () => {
    const started: JobRequest[] = [];
    const keys = await repository(9202, 2, started);
    const [, pick] = keys;
    if (pick === undefined) throw new Error("two packs");
    // A root of every aspect that owns one.
    await inRepo(9202, (c) => {
      c.storage.transactionSync(() => {
        c.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/tags/v1', ?, ?)",
          oid(2),
          oid(3),
        );
        c.sql.exec(
          "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (1, 'refs/heads/old', ?, ?, 1)",
          oid(4),
          oid(5),
        );
        c.sql.exec(
          "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, merged_oid, act) VALUES (1, 'topic', ?, 9202, 'main', ?, ?, 0)",
          oid(6),
          oid(7),
          oid(8),
        );
        // A proposal (refs/for): its head is in no ref, only the pull, and stays reachable by it.
        c.sql.exec(
          "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, topic, act) VALUES (2, '', ?, 9202, 'main', ?, '', 0)",
          oid(14),
          oid(7),
        );
        c.sql.exec(
          "INSERT INTO merge_queue_entries (number, base, seq, head, state, enqueuer_id, enqueued_at, group_base, group_head, act) VALUES (1, 'main', 1, ?, 'building', 11, 1, ?, ?, 0)",
          oid(9),
          oid(10),
          oid(11),
        );
        c.sql.exec(
          "INSERT INTO decisions (kind, subject, state, asked_by_id, asked_of_id, holder_id, head, created_at, updated_at) VALUES ('merge', 1, 'open', 11, 11, 11, ?, 1, 1)",
          oid(12),
        );
        // Decided: no longer a root.
        c.sql.exec(
          "INSERT INTO decisions (kind, subject, state, asked_by_id, asked_of_id, holder_id, head, created_at, updated_at) VALUES ('merge', 2, 'approved', 11, 11, 11, ?, 1, 1)",
          oid(99),
        );
        // A draft release at a commit pins it; a published one (its tag is a ref) and a draft at a
        // branch name (the branch is) don't.
        const release = (tag: string, target: string, draft: number): void => {
          c.sql.exec(
            "INSERT INTO releases (repo_id, tag, target, draft, author_id, created_at) VALUES (9202, ?, ?, ?, 11, 1)",
            tag,
            target,
            draft,
          );
        };
        release("v2", oid(13), 1);
        release("v3", oid(98), 0);
        release("v4", "main", 1);
        PacksSql.replaceLive(
          c.sql,
          [
            {
              key: pick,
              bytes: 1000,
              live: 500,
              unreachable: 500,
              duplicates: 0,
            },
          ],
          1,
        );
      });
    });
    // For removing a commit, the same roots in two: what's in the way, and what may be let go.
    await inRepo(9202, (c) => {
      const among = (queries: readonly string[]): string[] => [
        ...new Set(
          queries.flatMap((q) =>
            c.sql
              .exec<{ oid: string }>(`SELECT oid FROM (${q})`)
              .toArray()
              .map((r) => r.oid),
          ),
        ),
      ];
      const rows = (queries: readonly string[]): number =>
        queries.reduce(
          (n, q) => n + c.sql.exec(`SELECT oid FROM (${q})`).toArray().length,
          0,
        );
      const pull = [6, 7, 8, 14].map(oid);
      // Made through the API and not yet reached: a removal may let go of it.
      c.sql.exec(
        "INSERT INTO made_objects (oid, kind, at, objects, bytes) VALUES (?, 'commit', 1, 1, 1)",
        oid(15),
      );
      // No issue says they're open, so these count as done.
      expect(among(Holders.LETS_GO).sort()).toEqual(
        [oid(4), oid(5), oid(15), ...pull].sort(),
      );
      expect(among(Holders.IN_THE_WAY)).not.toContain(oid(6));
      c.sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (1, 'pull', 1), (2, 'pull', 1)",
      );
      for (const state of ["open", "closed"]) {
        c.sql.exec(
          "INSERT OR REPLACE INTO issues (number, title, state, author_id, author_relation, created_at, updated_at) VALUES (1, 't', ?, 11, 'OWNER', 1, 1), (2, 't', ?, 11, 'OWNER', 1, 1)",
          state,
          state,
        );
        const side = state === "open" ? Holders.IN_THE_WAY : Holders.LETS_GO;
        const other = state === "open" ? Holders.LETS_GO : Holders.IN_THE_WAY;
        expect(among(side), state).toEqual(expect.arrayContaining(pull));
        expect(among(other), state).not.toContain(oid(6));
        expect(
          rows(side) + rows(other),
          "every root on one side, and only one",
        ).toBe(rows(ReclaimOps.STAYING_QUERIES));
        expect([...new Set([...among(side), ...among(other)])].sort()).toEqual(
          among(ReclaimOps.STAYING_QUERIES).sort(),
        );
      }
      c.sql.exec("DELETE FROM issues");
      c.sql.exec("DELETE FROM issue_numbers");
      c.sql.exec("DELETE FROM made_objects");
    });
    await step(9202);
    const first = rewriteOf(started[0]);
    expect(first.pack).toBe(pick);
    expect(rootsOf(first)).toEqual(
      Array.from({ length: 14 }, (_, i) => oid(i + 1)),
    );

    // Each aspect's root moves in turn while a rewrite runs: no swap, the same key started again
    // with the roots now, and the extras so far kept for it.
    const moves: [string, string][] = [
      ["UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'", oid(21)],
      ["UPDATE refs SET peeled = ? WHERE name = 'refs/tags/v1'", oid(22)],
      ["UPDATE kept_tips SET oid = ? WHERE seq = 1", oid(23)],
      ["UPDATE kept_tips SET peeled = ? WHERE seq = 1", oid(24)],
      ["UPDATE pulls SET head_oid = ? WHERE number = 1", oid(25)],
      ["UPDATE pulls SET base_oid = ? WHERE number = 1", oid(26)],
      ["UPDATE pulls SET merged_oid = ? WHERE number = 1", oid(27)],
      ["UPDATE merge_queue_entries SET head = ? WHERE number = 1", oid(28)],
      [
        "UPDATE merge_queue_entries SET group_base = ? WHERE number = 1",
        oid(29),
      ],
      [
        "UPDATE merge_queue_entries SET group_head = ? WHERE number = 1",
        oid(30),
      ],
      ["UPDATE decisions SET head = ? WHERE subject = 1", oid(31)],
      ["UPDATE releases SET target = ? WHERE tag = 'v2'", oid(32)],
    ];
    for (const [i, [update, moved]] of moves.entries()) {
      const req = started.at(-1);
      if (req === undefined) throw new Error("no job");
      const job = rewriteOf(req);
      await inRepo(9202, (c) => c.sql.exec(update, moved));
      await reportAndSwap(9202, req, {
        ok: true,
        kind: "rewrite",
        value: {
          key: job.key,
          objects: 4,
          bytes: 400,
          deduplicated: 0,
          kept: null,
          extras: [
            { key: `r9202/extra-${String(i)}.pack`, objects: 1, bytes: 9 },
          ],
        },
      });
      await inRepo(9202, async (c) => {
        const ended = PacksSql.selectJob(c.sql, req.job_id);
        expect(ended?.lastError, update).toMatch(/a root moved/);
        expect(PacksSql.select(c.sql).map((p) => p.key)).toEqual(keys);
        expect(garbage(c.sql)).toEqual([]);
        expect(PacksSql.selectCollect(c.sql)).toEqual({
          pick,
          key: first.key,
          extras: [`r9202/extra-${String(i)}.pack`],
          older: keys.slice(0, keys.indexOf(pick)),
          kept: first.kept,
        });
        expect(queued(c.sql, "packs/reclaim")).toBeGreaterThan(0);
        await collectDue(c, started);
        await ReclaimOps.reclaim(c);
      });
      const again = rewriteOf(started.at(-1));
      expect(again.key, update).toBe(first.key);
      expect(rootsOf(again), update).toContain(moved);
    }

    // Nothing moved this time: the swap goes ahead.
    const last = started.at(-1);
    if (last === undefined) throw new Error("no job");
    await reportAndSwap(9202, last, {
      ok: true,
      kind: "rewrite",
      value: {
        key: first.key,
        objects: 4,
        bytes: 400,
        deduplicated: 0,
        kept:
          first.kept === undefined
            ? null
            : { key: first.kept, objects: 2, bytes: 50 },
        extras: [],
      },
    });
    await inRepo(9202, (c) => {
      const list = PacksSql.select(c.sql);
      expect(list.map((p) => p.key)).toEqual([
        keys[0],
        first.key,
        ...(first.kept === undefined ? [] : [first.kept]),
      ]);
      expect(garbage(c.sql)).toEqual([pick]);
      // What was set apart is marked until a scan finds no visible root reaches into it: a ref
      // that came to while the rewrite ran (a kept tip restored, a branch at its parent) would.
      if (first.kept === undefined)
        throw new Error("a rewrite that keeps apart");
      expect(list.at(-1)).toMatchObject({ hidden: true, stray: ["unknown"] });
    });
  });

  it("keeps a job's roots for the next: its copy writes only what changed, drops what's gone, and moves the visible flag", async () => {
    // githost/githost: every job cleared the roots and copied them whole, about 18,000 rows written
    // a job, a job every 20 s. Thousands of kept tips here, as a busy repository has.
    const started: JobRequest[] = [];
    await repository(9271, 2, started);
    const KEPT = 2_000;
    await inRepo(9271, (c) => {
      c.storage.transactionSync(() => {
        c.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/topic', ?, NULL)",
          oid(2),
        );
        c.sql.exec(
          "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act) VALUES (1, 'feature', ?, 9271, 'main', ?, 0)",
          oid(4),
          oid(1),
        );
        for (let i = 0; i < KEPT; i++)
          c.sql.exec(
            "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (?, 'refs/heads/old', ?, NULL, 1)",
            i + 1,
            oid(10_000 + i),
          );
      });
    });
    const parts = (req: JobRequest | undefined): [string[], string[]] => {
      if (req?.job.kind !== "scan") throw new Error("no scan started");
      const lines = linesOf(req.job);
      const shown = req.job.visible ?? 0;
      return [lines.slice(0, shown).sort(), lines.slice(shown)];
    };
    // The first sync of this many roots takes more than one step.
    while (started.length === 0) await step(9271);
    const [shown, rest] = parts(started[0]);
    expect(shown).toEqual([oid(1), oid(2), oid(4)]);
    expect(rest).toHaveLength(KEPT);
    await inRepo(9271, (c) => {
      PacksSql.endJob(c.sql, started[0]?.job_id ?? "", "swapped", null);
    });

    // The topic branch is deleted (a kept tip now: no longer visible), main moves on (its old tip
    // only the pull's base: no longer visible either), and a kept tip expires (no longer a root).
    await inRepo(9271, async (c) => {
      c.storage.transactionSync(() => {
        c.sql.exec("DELETE FROM refs WHERE name = 'refs/heads/topic'");
        c.sql.exec(
          "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (?, 'refs/heads/topic', ?, NULL, 2)",
          KEPT + 1,
          oid(2),
        );
        c.sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
          oid(3),
        );
        c.sql.exec("DELETE FROM kept_tips WHERE seq = 1");
      });
      // The copy for the next job: every root read, only the changes written.
      const cursors: { readonly rowsWritten: number }[] = [];
      const counted = new Proxy(c.sql, {
        get(target, key, receiver) {
          if (key !== "exec")
            return Reflect.get(target, key, receiver) as unknown;
          return (query: string, ...bindings: unknown[]) => {
            const cursor = target.exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          };
        },
      });
      await ReclaimOps.copyRoots({ ...c, sql: counted });
      const written = cursors.reduce((n, x) => n + x.rowsWritten, 0);
      // One root gone, one new, two flags moved, with their index entries: never the 2,000.
      expect(written).toBeGreaterThan(0);
      expect(written).toBeLessThan(20);
    });
    await step(9271);
    const [shownNow, restNow] = parts(started[1]);
    expect(shownNow).toEqual([oid(3), oid(4)]);
    expect(restNow).toContain(oid(1));
    expect(restNow).toContain(oid(2));
    expect(restNow).not.toContain(oid(10_000));
    expect(restNow).toHaveLength(KEPT + 1);
  });

  it("marks a hidden pack a visible root reaches into at a scan, and clears it only once none does", async () => {
    const keys = await repository(9290, 2, []);
    const [p0, p1] = keys;
    if (p0 === undefined || p1 === undefined) throw new Error("two packs");
    const row = (live: number, hidden: number) => ({
      key: p1,
      bytes: 1000,
      live,
      hidden,
      unreachable: 0,
      duplicates: 0,
    });
    const visible = { ...row(1000, 0), key: p0 };
    await inRepo(9290, (c) => {
      c.sql.exec("UPDATE packs SET hidden = 1 WHERE key = ?", p1);
      const stray = () => PacksSql.select(c.sql).map((p) => p.stray ?? null);
      // Listed unmarked, yet a visible root reaches 400 bytes of it: marked, even by a scan that
      // may clear marks, so a fetch's grant lists the hidden packs again.
      PacksSql.replaceLive(c.sql, [visible, row(1000, 600)], 1, true);
      expect(stray()).toEqual([null, ["unknown"]]);
      // Still reached: it stays.
      PacksSql.replaceLive(c.sql, [visible, row(1000, 600)], 2, true);
      expect(stray()).toEqual([null, ["unknown"]]);
      // Only kept roots reach it now: the mark clears.
      PacksSql.replaceLive(c.sql, [visible, row(1000, 1000)], 3, true);
      expect(stray()).toEqual([null, null]);
    });
  });

  it("drops a rewrite whose pack left the list, and keeps its key through a lost start", async () => {
    const started: JobRequest[] = [];
    const engine = { down: false };
    const keys = await repository(9203, 2, started, engine);
    const [, pick] = keys;
    if (pick === undefined) throw new Error("two packs");
    await inRepo(9203, (c) => {
      c.storage.transactionSync(() => {
        PacksSql.replaceLive(
          c.sql,
          [
            {
              key: pick,
              bytes: 1000,
              live: 0,
              unreachable: 1000,
              duplicates: 0,
            },
          ],
          1,
        );
      });
    });
    // A start that fails: refused, the key kept for the next start, which is retried later.
    engine.down = true;
    await step(9203);
    const lost = rewriteOf(started[0]);
    await inRepo(9203, (c) => {
      const job = PacksSql.selectJob(c.sql, started[0]?.job_id ?? "");
      expect(job, JSON.stringify(job)).toMatchObject({
        state: "refused",
        lastError: "not started: engine unreachable",
      });
      expect(garbage(c.sql)).toEqual([]);
      expect(PacksSql.selectWork(c.sql, "reclaim")).toBeGreaterThan(
        Date.now() + ReclaimOps.RECLAIM_RETRY_MS / 2,
      );
    });
    engine.down = false;
    await step(9203);
    const retried = rewriteOf(started[1]);
    expect(retried.key).toBe(lost.key);

    // A repack merged the pack meanwhile: the rewrite's output and extras are garbage.
    await inRepo(9203, (c) => PacksSql.deletePack(c.sql, pick));
    const req = started[1];
    if (req === undefined) throw new Error("no rewrite");
    await reportAndSwap(9203, req, {
      ok: true,
      kind: "rewrite",
      value: {
        key: retried.key,
        objects: 0,
        bytes: 0,
        deduplicated: 0,
        kept: null,
        extras: [{ key: "r9203/x.pack", objects: 1, bytes: 9 }],
      },
    });
    await inRepo(9203, (c) => {
      expect(garbage(c.sql)).toEqual([retried.key, "r9203/x.pack"].sort());
      expect(PacksSql.selectCollect(c.sql)).toBe(undefined);
      expect(PacksSql.select(c.sql).map((p) => p.key)).toEqual([keys[0]]);
    });
  });

  // rev-engine's E1: a rewrite leaves to an older pack what it holds; a repack that merged that
  // older pack while the pick was still listed left out what the pick held. Both swapped, the
  // object was in no pack. Two ways in: a rewrite kept to collect again (a lost start, a moved root)
  // while a repack ran, and a job reported but not yet swapped, which counted as not running.
  it("never swaps a rewrite in over a pack older than its pick that left the list", async () => {
    const started: JobRequest[] = [];
    const engine = { down: false };
    const keys = await repository(9217, 3, started, engine);
    const [older, pick] = keys;
    if (older === undefined || pick === undefined) throw new Error("packs");
    const pickIt = (c: Repo.Context) =>
      c.storage.transactionSync(() => {
        PacksSql.replaceLive(
          c.sql,
          [
            {
              key: pick,
              bytes: 1000,
              live: 0,
              unreachable: 1000,
              duplicates: 0,
            },
          ],
          1,
        );
      });
    /** A repack's swap, as packs/swap makes it: `older` merged into a pack appended last. */
    const repackOlder = (c: Repo.Context, out: string) =>
      c.storage.transactionSync(() => {
        PacksSql.deletePack(c.sql, older);
        PacksSql.insertGarbage(c.sql, older, PacksSql.REPACKED, Date.now());
        listPack(
          c.sql,
          {
            key: out,
            objects: 10,
            bytes: 1000,
            duplicates: 0,
            agent: "githost",
            cut: null,
            merged: [older],
          },
          Date.now(),
        );
      });
    await inRepo(9217, pickIt);

    // (a) A start that fails keeps the rewrite's key to collect again; a repack of the older pack
    // lands meanwhile. The next start drops the kept output and plans afresh.
    engine.down = true;
    await step(9217);
    const lost = rewriteOf(started[0]);
    expect(lost.pack).toBe(pick);
    await inRepo(9217, (c) => {
      expect(PacksSql.selectCollect(c.sql)?.older).toEqual([older]);
      repackOlder(c, "r9217/merged-1.pack");
    });
    engine.down = false;
    await step(9217);
    const fresh = rewriteOf(started[1]);
    expect(fresh.key, "a new output, never the stale one").not.toBe(lost.key);
    await inRepo(9217, (c) => {
      expect(garbage(c.sql)).toContain(lost.key);
      expect(PacksSql.selectCollect(c.sql)?.older).toEqual([]);
    });

    // (b) The same at the swap: a pack older than the pick leaves while the job runs (here a
    // second repository state, set by hand); the report is refused and its output is garbage.
    const keys2 = await repository(9218, 3, started, engine);
    const [older2, pick2] = keys2;
    if (older2 === undefined || pick2 === undefined) throw new Error("packs");
    await inRepo(9218, (c) =>
      c.storage.transactionSync(() => {
        PacksSql.replaceLive(
          c.sql,
          [
            {
              key: pick2,
              bytes: 1000,
              live: 0,
              unreachable: 1000,
              duplicates: 0,
            },
          ],
          1,
        );
      }),
    );
    await step(9218);
    const req = started.at(-1);
    if (req === undefined) throw new Error("no rewrite");
    const job = rewriteOf(req);
    await inRepo(9218, (c) => {
      c.storage.transactionSync(() => PacksSql.deletePack(c.sql, older2));
    });
    await reportAndSwap(9218, req, {
      ok: true,
      kind: "rewrite",
      value: {
        key: job.key,
        objects: 5,
        bytes: 500,
        deduplicated: 3,
        kept: null,
        extras: [{ key: "r9218/x.pack", objects: 1, bytes: 9 }],
      },
    });
    await inRepo(9218, (c) => {
      expect(PacksSql.selectJob(c.sql, req.job_id)).toMatchObject({
        state: "refused",
        lastError: "a pack older than it left the list",
      });
      expect(PacksSql.select(c.sql).map((p) => p.key)).toContain(pick2);
      expect(garbage(c.sql)).toEqual(
        expect.arrayContaining([job.key, "r9218/x.pack"]),
      );
      expect(garbage(c.sql)).not.toContain(pick2);
    });
  });

  it("counts a job reported but not yet swapped as running: nothing else starts against the old list", async () => {
    const started: JobRequest[] = [];
    const keys = await repository(9219, 9, started);
    const pick = keys[1];
    if (pick === undefined) throw new Error("packs");
    await inRepo(9219, (c) =>
      c.storage.transactionSync(() => {
        PacksSql.replaceLive(
          c.sql,
          [
            {
              key: pick,
              bytes: 1000,
              live: 0,
              unreachable: 1000,
              duplicates: 0,
            },
          ],
          1,
        );
      }),
    );
    await step(9219);
    const req = started[0];
    if (req === undefined) throw new Error("no rewrite");
    const job = rewriteOf(req);
    // Its report arrives; its packs/swap hasn't run yet.
    const report: PackJobReport = {
      repo: "r9219",
      job_id: req.job_id,
      kind: "rewrite",
      ...rootsRead(req.job_id),
      result: {
        ok: true,
        kind: "rewrite",
        value: {
          key: job.key,
          objects: 5,
          bytes: 500,
          deduplicated: 3,
          kept: null,
          extras: [],
        },
      },
    };
    await inRepo(9219, async (c) => {
      // Recorded as POST /packs/jobs/:job_id does, and its swap taken off the queue with no await
      // between: the object's own alarm may be draining now, and would run a swap due at once.
      expect(JobsOps.recordReport(c, req.job_id, report)).toBe("reported");
      c.sql.exec("DELETE FROM actor_queue WHERE type = 'packs/swap'");
      expect(PacksSql.selectJob(c.sql, req.job_id)?.state).toBe("reported");
      expect(PacksSql.selectJobRunning(c.sql)).toBe(true);
      // Nine packs: a repack is due. It, and another reclaim step, wait for the swap.
      PacksSql.markWork(c.sql, "repack", 1);
      await JobsOps.repack(c);
      c.storage.transactionSync(() =>
        ReclaimOps.markReclaim(c.sql, Date.now()),
      );
      await ReclaimOps.reclaim(c);
      expect(started).toHaveLength(1);
      await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
      expect(PacksSql.selectJob(c.sql, req.job_id)?.state).toBe("swapped");
      expect(PacksSql.selectJobRunning(c.sql)).toBe(false);
    });
  });

  it("marks the scan due on its cadence when a pack lands overlapping an older one", async () => {
    await repository(9210, 1, []);
    const pack = (key: string, duplicates: number) => ({
      key,
      objects: 3,
      bytes: 300,
      duplicates,
      agent: "x",
      cut: null,
      merged: null,
    });
    await inRepo(9210, (c) => {
      c.storage.transactionSync(() => {
        PacksSql.clearWork(c.sql, "reclaim");
        listPack(c.sql, pack("r9210/2-clean.pack", 0), 2);
        JobsOps.noteInsert(c.sql, 2);
      });
      expect(PacksSql.selectWork(c.sql, "reclaim")).toBe(undefined);
      c.storage.transactionSync(() => {
        listPack(c.sql, pack("r9210/3-overlap.pack", 1), 3);
        JobsOps.noteInsert(c.sql, 3);
      });
      // Never scanned: due a day after the epoch, so at once; after a scan, a day after it.
      expect(PacksSql.selectWork(c.sql, "reclaim")).toBe(
        ReclaimOps.RECLAIM_EVERY_MS,
      );
      // One holding a refused ref's commits: sooner, since every clone waits on the engine till then.
      c.storage.transactionSync(() => {
        listPack(
          c.sql,
          { ...pack("r9210/4-refused.pack", 0), stray: [oid(7)] },
          4,
        );
        JobsOps.noteInsert(c.sql, 4);
      });
      expect(PacksSql.selectWork(c.sql, "reclaim")).toBe(
        ReclaimOps.RECLAIM_STRAY_MS,
      );
    });
  });

  it("scans again a minute after a scan that couldn't clear the marks made while it ran", async () => {
    const started: JobRequest[] = [];
    const [p0] = await repository(9212, 1, started);
    if (p0 === undefined) throw new Error("a pack");
    const clean: PackJobReport["result"] = {
      ok: true,
      kind: "scan",
      value: {
        packs: [
          { key: p0, bytes: 1000, live: 1000, unreachable: 0, duplicates: 0 },
        ],
        reachable: 1,
        missing: 0,
      },
    };
    // A scan that settles: the stray cadence now runs from it.
    await step(9212);
    const first = started[0];
    if (first?.job.kind !== "scan") throw new Error("no scan started");
    await reportAndSwap(9212, first, clean);
    // A force push marks the packs (a scan due RECLAIM_STRAY_MS after the last), and one starts.
    await inRepo(9212, (c) => {
      c.storage.transactionSync(() => {
        ReclaimOps.noteHidden(c.sql, { kept: true, moved: false }, Date.now());
      });
    });
    await step(9212);
    const second = started[1];
    if (second?.job.kind !== "scan") throw new Error("no second scan started");
    // A deletion while it runs marks them again: its roots don't vouch for that.
    await inRepo(9212, (c) => {
      c.storage.transactionSync(() => {
        ReclaimOps.noteHidden(c.sql, { kept: true, moved: false }, Date.now());
      });
    });
    const swapped = Date.now();
    await reportAndSwap(9212, second, clean);
    await inRepo(9212, (c) => {
      // Still marked, and the next scan a minute on: not at once (back to back), nor on the stray
      // cadence ten minutes after the scan that just ended, while every clone is the engine's to build.
      const due = PacksSql.selectWork(c.sql, "reclaim");
      expect(due).toBeGreaterThanOrEqual(
        swapped + ReclaimOps.RECLAIM_COLLECT_MS,
      );
      expect(due).toBeLessThan(
        swapped + ReclaimOps.RECLAIM_COLLECT_MS + 10_000,
      );
    });
  });

  it("stores the roots anew after a job fails: the object it read may be gone", async () => {
    const started: JobRequest[] = [];
    await repository(9291, 1, started);
    /** The scan `req` started, and the key of the roots it was given. */
    const scanOf = (req: JobRequest | undefined) => {
      if (req?.job.kind !== "scan") throw new Error("no scan");
      return { req, job: req.job, key: req.job.roots.key };
    };
    await step(9291);
    const first = scanOf(started[0]);
    await reportAndSwap(9291, first.req, {
      ok: false,
      error: `The job's roots aren't stored (${first.key})`,
    });
    await step(9291);
    const again = scanOf(started[1]);
    expect(again.key).not.toBe(first.key);
    expect(again.job.roots.delta).toBe(undefined);
    expect(rootsOf(again.job)).toEqual(rootsOf(first.job));
    await inRepo(9291, (c) => {
      const keys = c.sql
        .exec<{ key: string }>(
          "SELECT key FROM pack_garbage WHERE key LIKE '%.roots'",
        )
        .toArray()
        .map((r) => r.key);
      expect(keys).toEqual([first.key]);
    });
  });

  it("keeps the old pack when a root was left off the list, and puts itself right", async () => {
    const started: JobRequest[] = [];
    const [pick] = await repository(9292, 1, started);
    if (pick === undefined) throw new Error("one pack");
    const lost = oid(2);
    await inRepo(9292, (c) => {
      c.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/topic', ?, NULL)",
        lost,
      );
    });
    await step(9292);
    const [scan] = started;
    if (scan?.job.kind !== "scan") throw new Error("no scan");
    expect(rootsOf(scan.job)).toEqual([oid(1), lost]);
    // On purpose: the list loses a root that's still a branch's, with nothing in the log.
    await inRepo(9292, (c) => {
      c.sql.exec("DELETE FROM pack_roots WHERE oid = ?", lost);
      c.sql.exec("UPDATE pack_roots_base SET key = NULL");
    });
    await reportAndSwap(9292, scan, {
      ok: true,
      kind: "scan",
      value: {
        packs: [
          {
            key: pick,
            bytes: 1000,
            live: 400,
            unreachable: 600,
            duplicates: 0,
          },
        ],
        reachable: 1,
        missing: 0,
      },
    });
    const done = (req: JobRequest | undefined) => {
      const job = rewriteOf(req);
      if (req === undefined) throw new Error("no rewrite");
      return reportAndSwap(9292, req, {
        ok: true,
        kind: "rewrite",
        value: {
          key: job.key,
          objects: 4,
          bytes: 400,
          deduplicated: 0,
          kept: null,
          extras: [],
        },
      });
    };
    const listed = (): Promise<string[]> =>
      inRepo(9292, (c) => PacksSql.select(c.sql).map((p) => p.key));
    await step(9292);
    expect(rootsOf(rewriteOf(started[1]))).toEqual([oid(1)]);
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await done(started[1]);
      expect(said.mock.calls.flat().join(" ")).toContain(lost);
    } finally {
      said.mockRestore();
    }
    // The old pack is still the one listed, and nothing is going to delete it.
    expect(await listed()).toEqual([pick]);
    await inRepo(9292, (c) => {
      expect(
        c.sql.exec("SELECT 1 FROM pack_garbage WHERE key = ?", pick).toArray(),
      ).toEqual([]);
      // What runs the rewrite again is queued already.
      expect(PacksSql.selectWork(c.sql, "reclaim")).toBeDefined();
      expect(queued(c.sql, "packs/reclaim")).toBeGreaterThan(0);
    });
    await step(9292);
    // The same rewrite, from a list that has the root again.
    expect(rewriteOf(started[2]).pack).toBe(pick);
    expect(rewriteOf(started[2]).key).toBe(rewriteOf(started[1]).key);
    expect(rootsOf(rewriteOf(started[2]))).toEqual([oid(1), lost]);
    await done(started[2]);
    expect(await listed()).toEqual([rewriteOf(started[2]).key]);
  });

  it("swaps nothing from a job whose roots weren't recorded as sent (the Repo stopped before it kept them)", async () => {
    const started: JobRequest[] = [];
    const [pick] = await repository(9295, 1, started);
    if (pick === undefined) throw new Error("one pack");
    await step(9295);
    const [scan] = started;
    if (scan?.job.kind !== "scan") throw new Error("no scan");
    // As if the object stopped between the job's insert and noteRootsSent: the engine ran it.
    await inRepo(9295, (c) => {
      c.sql.exec(
        "UPDATE pack_jobs SET roots_hash = NULL WHERE job_id = ?",
        scan.job_id,
      );
    });
    const warned = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    try {
      await reportAndSwap(9295, scan, {
        ok: true,
        kind: "scan",
        value: {
          packs: [
            {
              key: pick,
              bytes: 1000,
              live: 0,
              unreachable: 1000,
              duplicates: 0,
            },
          ],
          reachable: 1,
          missing: 0,
        },
      });
    } finally {
      warned.mockRestore();
    }
    await inRepo(9295, (c) => {
      const job = PacksSql.selectJob(c.sql, scan.job_id);
      expect(job?.state).toBe("refused");
      expect(job?.result).toContain("weren't recorded as sent");
      // Nothing it found was taken: the pack isn't judged unreachable.
      expect(PacksSql.selectScannedAt(c.sql)).toBe(0);
    });
  });

  it("swaps no rewrite whose engine can't say it was given the roots sent, delta and all", async () => {
    const started: JobRequest[] = [];
    const [pick] = await repository(9294, 1, started);
    if (pick === undefined) throw new Error("one pack");
    await step(9294);
    const [scan] = started;
    if (scan?.job.kind !== "scan") throw new Error("no scan");
    await reportAndSwap(9294, scan, {
      ok: true,
      kind: "scan",
      value: {
        packs: [
          {
            key: pick,
            bytes: 1000,
            live: 400,
            unreachable: 600,
            duplicates: 0,
          },
        ],
        reachable: 1,
        missing: 0,
      },
    });
    // A push between the list stored for the scan and the rewrite: the rewrite has it only in its
    // delta, which an engine from before the delta, or one reading the stored list alone, leaves out.
    const pushed = oid(3);
    await inRepo(9294, (c) => {
      c.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/late', ?, NULL)",
        pushed,
      );
    });
    /** Report `roots` for the rewrite `req` started, and swap it. → whether it was swapped. */
    const answer = async (
      req: JobRequest | undefined,
      roots: (
        job: Extract<Job, { kind: "rewrite" }>,
      ) => Promise<RootsRead | undefined>,
    ): Promise<boolean> => {
      const job = rewriteOf(req);
      if (req === undefined) throw new Error("no rewrite");
      const read = await roots(job);
      const report: PackJobReport = {
        repo: "r9294",
        job_id: req.job_id,
        kind: "rewrite",
        ...(read === undefined ? {} : { roots: read }),
        result: {
          ok: true,
          kind: "rewrite",
          value: {
            key: job.key,
            objects: 4,
            bytes: 400,
            deduplicated: 0,
            kept: null,
            extras: [],
          },
        },
      };
      expect((await post(9294, req.job_id, report)).status).toBe(200);
      return inRepo(9294, async (c) => {
        await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
        return PacksSql.selectJob(c.sql, req.job_id)?.state === "swapped";
      });
    };
    const listed = (): Promise<string[]> =>
      inRepo(9294, (c) => PacksSql.select(c.sql).map((p) => p.key));
    const kept = async (): Promise<void> => {
      expect(await listed()).toEqual([pick]);
      await inRepo(9294, (c) => {
        expect(
          c.sql
            .exec("SELECT 1 FROM pack_garbage WHERE key = ?", pick)
            .toArray(),
        ).toEqual([]);
      });
    };
    /** The next rewrite started, its delta holding the push. */
    const next = async (): Promise<JobRequest> => {
      const before = started.length;
      await step(9294);
      const req = started.at(-1);
      expect(started.length).toBe(before + 1);
      const job = rewriteOf(req);
      expect(job.pack).toBe(pick);
      expect(rootsOf(job)).toContain(pushed);
      if (req === undefined) throw new Error("no rewrite");
      return req;
    };
    const warned = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    try {
      const first = await next();
      expect(rewriteOf(first).roots.delta?.visible).toEqual([pushed]);
      // An engine from before it says nothing of its roots.
      expect(await answer(first, () => Promise.resolve(undefined))).toBe(false);
      await kept();
      await inRepo(9294, (c) => {
        expect(PacksSql.selectJob(c.sql, first.job_id)?.result).toContain(
          "didn't say which roots",
        );
      });
      // One that read the stored list and not its delta: the same object, other roots.
      const second = await next();
      expect(
        await answer(second, async (job) => ({
          key: job.roots.key,
          count: job.roots.count ?? null,
          digest: await rootsDigest({ key: job.roots.key }),
        })),
      ).toBe(false);
      await kept();
      // As many roots, one added and one gone: the count can't tell, the digest can.
      const third = await next();
      expect(
        await answer(third, async (job) => {
          const delta = job.roots.delta ?? {
            base: 0,
            visible: [],
            kept: [],
            removed: [],
          };
          const swapped = {
            ...job.roots,
            delta: { ...delta, visible: [oid(4)] },
          };
          return {
            key: job.roots.key,
            count: job.roots.count ?? null,
            digest: await rootsDigest(swapped),
          };
        }),
      ).toBe(false);
      await kept();
      // Another job's roots object.
      const fourth = await next();
      expect(
        await answer(fourth, async (job) => ({
          ...(rootsRead(first.job_id).roots ?? fail()),
          count: job.roots.count ?? null,
        })),
      ).toBe(false);
      await kept();
      // The engine given what was sent: swapped.
      const fifth = await next();
      expect(
        await answer(fifth, () =>
          Promise.resolve(rootsRead(fifth.job_id).roots),
        ),
      ).toBe(true);
      expect(await listed()).toEqual([rewriteOf(fifth).key]);
    } finally {
      warned.mockRestore();
    }
  });

  it("waits for a running job, and in a fork network rewrites only its own packs", async () => {
    const started: JobRequest[] = [];
    await repository(9204, 9, started);
    // Nine packs: a repack is due, and runs.
    await inRepo(9204, (c) => {
      c.storage.transactionSync(() => {
        JobsOps.noteInsert(c.sql, 1);
        // Run by hand below: left queued, the object's own alarm took it once this one had failed,
        // and its repack went ahead of the scan.
        c.sql.exec("DELETE FROM actor_queue WHERE type = 'packs/repack'");
      });
      return JobsOps.repack(c);
    });
    expect(started.map((r) => r.job.kind)).toEqual(["repack"]);
    await step(9204);
    expect(started).toHaveLength(1);
    // Its end sends the reclaim that waited.
    const repack = started[0];
    if (repack?.job.kind !== "repack") throw new Error("no repack");
    await reportAndSwap(9204, repack, {
      ok: false,
      error: "disk full",
    });
    await inRepo(9204, (c) => ReclaimOps.reclaim(c));
    expect(started.map((r) => r.job.kind)).toEqual(["repack", "scan"]);

    // A fork: its parent's pack borrowed, listed first, holding the most unreachable bytes. The
    // rewrite takes the fork's own pack: the borrowed one is its owner's to rewrite.
    const forked: JobRequest[] = [];
    const [own] = await repository(9205, 1, forked);
    if (own === undefined) throw new Error("one pack");
    const borrowed = "r9105/1700000000000-parent.pack";
    await inRepo(9205, (c) => {
      c.storage.transactionSync(() => {
        ForksSql.setNetwork(c.sql, 7);
        c.sql.exec("UPDATE packs SET seq = seq + 1");
        c.sql.exec(
          "INSERT INTO packs (seq, key, objects, bytes, duplicates, agent, at) VALUES (1, ?, 10, 1000, 0, 'acme', 1)",
          borrowed,
        );
        PacksSql.replaceLive(
          c.sql,
          [
            {
              key: borrowed,
              bytes: 1000,
              live: 0,
              unreachable: 1000,
              duplicates: 0,
            },
            {
              key: own,
              bytes: 1000,
              live: 900,
              unreachable: 100,
              duplicates: 0,
            },
          ],
          1,
        );
      });
    });
    await step(9205);
    expect(rewriteOf(forked[0]).pack).toBe(own);
    expect(forked[0]?.scope.keys).toEqual([borrowed, own]);

    // Only the borrowed pack holds unreachable bytes: a scan, never its rewrite.
    const alone: JobRequest[] = [];
    const [mine] = await repository(9207, 1, alone);
    if (mine === undefined) throw new Error("one pack");
    await inRepo(9207, (c) => {
      c.storage.transactionSync(() => {
        ForksSql.setNetwork(c.sql, 8);
        c.sql.exec(
          "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES ('r9105/old.pack', 10, 1000, 0, 'acme', 1)",
        );
        PacksSql.replaceLive(
          c.sql,
          [
            {
              key: "r9105/old.pack",
              bytes: 1000,
              live: 0,
              unreachable: 1000,
              duplicates: 0,
            },
            {
              key: mine,
              bytes: 1000,
              live: 1000,
              unreachable: 0,
              duplicates: 0,
            },
          ],
          1,
        );
      });
    });
    await step(9207);
    expect(alone.map((r) => r.job.kind)).toEqual(["scan"]);
  });

  it("scans once kept tips expire", async () => {
    const started: JobRequest[] = [];
    await repository(9206, 1, started);
    await runInDurableObject(stub(9206), async (instance: RepoDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      const { sql } = context;
      sql.exec(
        "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (1, 'refs/heads/gone', ?, NULL, 1)",
        oid(40),
      );
      sql.exec("INSERT OR REPLACE INTO kept_expiry (id, due) VALUES (1, 1)");
      QueueSql.enqueue(
        sql,
        { type: "refs/expire-kept" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: 0 },
      );
      await instance.alarm();
      expect(sql.exec("SELECT 1 FROM kept_tips").toArray()).toEqual([]);
      // The scan the expiry marked ran in the same drain, or waits for the next.
      sql.exec("UPDATE actor_queue SET scheduled = 0, heldUntil = NULL");
      await instance.alarm();
    });
    expect(started.map((r) => r.job.kind)).toEqual(["scan"]);
  });

  it("an administrator's expiry takes kept tips now, and a scan out meanwhile doesn't hold the next a day", async () => {
    // main's /89: a scan in flight when the administrator asked set the scan's time on finishing,
    // and the expiry's scan then waited RECLAIM_EVERY_MS. Here the mark is reclaim's own.
    const started: JobRequest[] = [];
    const [p0] = await repository(9221, 1, started);
    if (p0 === undefined) throw new Error("one pack");
    const kept = oid(77);
    await inRepo(9221, (c) => {
      // Kept a minute ago: inside the restore window, its own pass 90 days off.
      c.sql.exec(
        "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (1, 'refs/heads/gone', ?, NULL, ?)",
        kept,
        Date.now() - 60_000,
      );
      c.sql.exec(
        "INSERT OR REPLACE INTO kept_expiry (id, due) VALUES (1, ?)",
        Date.now() + 90 * 86_400_000,
      ); // Scanned an hour ago: the daily cadence would hold the next scan a day.
      PacksSql.setScannedAt(c.sql, Date.now() - 3_600_000);
    });
    await step(9221);
    const scan = started[0];
    if (scan?.job.kind !== "scan") throw new Error("no scan started");
    expect(rootsOf(scan.job), "the scan out walks with the kept tip").toContain(
      kept,
    );

    const expire = async (purpose: string, body = "{}"): Promise<Response> =>
      stub(9221).fetch("https://repo/refs/kept/expire", {
        method: "POST",
        headers: {
          authorization:
            "Bearer " +
            (await testSeal({
              iss: "api",
              key: TEST_KEYS.apiPrivate,
              sub: { kind: "service", purpose, anonymous: true },
            })),
          "content-type": "application/json",
        },
        body,
      });
    expect(
      (await expire("kept-expire", "{")).status,
      "unreadable isn't read as now: here a default expires everything",
    ).toBe(400);
    expect(
      (await expire("acceptance")).status,
      "only api's kept-expire seal",
    ).toBe(401);
    const asked = await expire("kept-expire");
    expect(asked.status).toBe(202);
    expect(await asked.json()).toMatchObject({ kept: 1 });

    await runInDurableObject(stub(9221), async (instance: RepoDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      await instance.alarm();
      expect(context.sql.exec("SELECT 1 FROM kept_tips").toArray()).toEqual([]);
    });
    expect(started.length, "one job at a time: the scan out runs on").toBe(1);

    await reportAndSwap(9221, scan, {
      ok: true,
      kind: "scan",
      value: {
        packs: [
          { key: p0, bytes: 1000, live: 1000, unreachable: 0, duplicates: 0 },
        ],
        reachable: 10,
        missing: 0,
      },
    });
    await runInDurableObject(stub(9221), async (instance: RepoDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      context.sql.exec(
        "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL",
      );
      await instance.alarm();
    });
    const next = started[1];
    if (next?.job.kind !== "scan") throw new Error("no second scan, at once");
    expect(rootsOf(next.job)).not.toContain(kept);
  });

  it("a removal someone asked for goes ahead of a flood of background work, every step of it, and then ranks with it again", async () => {
    const started: JobRequest[] = [];
    const [p0] = await repository(9230, 1, started);
    if (p0 === undefined) throw new Error("one pack");
    const FLOOD = 2000;
    // One visit to the object, so its own alarm takes nothing in between: this test is the queue's
    // consumer, and the alarm is the only other (a claim is in memory, so two would both run one).
    await inRepo(9230, async (c) => {
      await c.storage.deleteAlarm();
      c.sql.exec("DELETE FROM actor_queue");
      c.sql.exec(
        "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (1, 'refs/heads/gone', ?, NULL, ?)",
        oid(88),
        Date.now() - 60_000,
      );
      // Due long before the removal: first in line among equals.
      c.sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) " +
          "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled) " +
          "SELECT 'packs/repack', '{\"type\":\"packs/repack\",\"n\":' || i || '}', i, ?, 1 FROM n",
        FLOOD,
        Queue.PRIORITY_BACKGROUND,
      );
      // Reclaim is due already, its message behind them all.
      ReclaimOps.markReclaim(c.sql, Date.now());

      /** Run what the queue gives until the flood is next: the types, each once. */
      const ahead = async (): Promise<string[]> => {
        const types = new Set<string>();
        for (;;) {
          const type = await take();
          if (type === "packs/repack") return [...types];
          types.add(type);
        }
      };
      const take = async (): Promise<string> => {
        const head = QueueSql.claim<
          RefsActor.Message | ReclaimMessage | SwapMessage | RepackMessage
        >(c.sql, Date.now()).claimed;
        if (head === undefined) return "nothing";
        const { payload } = head;
        if (payload.type === "packs/repack") {
          QueueSql.unclaim(c.sql);
          return payload.type;
        }
        if (payload.type === "refs/expire-kept")
          await RefsActor.receive({ context: c }, payload);
        else if (payload.type === "packs/reclaim") await ReclaimOps.reclaim(c);
        else await JobsOps.swap(c, payload);
        QueueSql.ack(c.sql, head);
        return payload.type;
      };
      const report = (
        req: JobRequest | undefined,
        result: PackJobReport["result"],
      ): void => {
        if (req === undefined) throw new Error("no job started");
        expect(
          JobsOps.recordReport(c, req.job_id, {
            repo: "r9230",
            job_id: req.job_id,
            kind: req.job.kind,
            ...rootsRead(req.job_id),
            result,
          }),
        ).toBe("reported");
      };

      RefsSql.askExpireKept(c.sql, Date.now(), null, Date.now());
      expect(await ahead()).toEqual(["refs/expire-kept", "packs/reclaim"]);
      expect(started.map((r) => r.job.kind)).toEqual(["scan"]);
      report(started[0], {
        ok: true,
        kind: "scan",
        value: {
          packs: [
            {
              key: p0,
              bytes: 1000,
              live: 900,
              unreachable: 100,
              duplicates: 0,
            },
          ],
          reachable: 9,
          missing: 0,
        },
      });
      expect(await ahead()).toEqual(["packs/swap", "packs/reclaim"]);
      const { key } = rewriteOf(started[1]);
      report(started[1], {
        ok: true,
        kind: "rewrite",
        value: { key, objects: 9, bytes: 900, deduplicated: 0, extras: [] },
      });
      expect((await ahead())[0]).toBe("packs/swap");
      expect(PacksSql.select(c.sql).map((p) => p.key)).toEqual([key]);
      expect(queued(c.sql, "packs/repack"), "none of it ran").toBe(FLOOD);
      expect(
        ReclaimOps.stepPriority(c.sql),
        "settled: the next reclaim is background work",
      ).toBe(Queue.PRIORITY_BACKGROUND);
    });
  });

  /** Report `result` for the last job started, swap it, and take reclaim's next step. */
  const finish = async (
    c: Repo.Context,
    started: readonly JobRequest[],
    result: PackJobReport["result"],
  ): Promise<void> => {
    const req = started.at(-1);
    if (req === undefined) throw new Error("no job started");
    expect(
      JobsOps.recordReport(c, req.job_id, {
        repo: "r" + String(c.entity.repoId),
        job_id: req.job_id,
        kind: req.job.kind,
        ...rootsRead(req.job_id),
        result,
      }),
    ).toBe("reported");
    await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
    await ReclaimOps.reclaim(c);
  };

  /** A scan's result: each pack's unreachable bytes, of 1000. */
  const scanned = (
    unreachable: Readonly<Record<string, number>>,
  ): PackJobReport["result"] => ({
    ok: true,
    kind: "scan",
    value: {
      packs: Object.entries(unreachable).map(([key, n]) => ({
        key,
        bytes: 1000,
        live: 1000 - n,
        unreachable: n,
        duplicates: 0,
      })),
      reachable: 9,
      missing: 0,
    },
  });

  const rewritten = (
    started: readonly JobRequest[],
  ): PackJobReport["result"] => ({
    ok: true,
    kind: "rewrite",
    value: {
      key: rewriteOf(started.at(-1)).key,
      objects: 9,
      bytes: 900,
      deduplicated: 0,
      kept: null,
      extras: [],
    },
  });

  const waiting = (c: Repo.Context): boolean =>
    ReclaimOps.stepPriority(c.sql) === Queue.PRIORITY_FOREGROUND;

  it("what someone asked for isn't settled by rewriting the pack an older scan left waiting: a scan since they asked finds it", async () => {
    const started: JobRequest[] = [];
    const [p0, p1] = await repository(9233, 2, started);
    if (p0 === undefined || p1 === undefined) throw new Error("two packs");
    await inRepo(9233, async (c) => {
      // Yesterday's scan: p0 waits for its rewrite, and p1 was clean, the commit still kept.
      PacksSql.replaceLive(
        c.sql,
        [
          { key: p0, bytes: 1000, live: 900, unreachable: 100, duplicates: 0 },
          { key: p1, bytes: 1000, live: 1000, unreachable: 0, duplicates: 0 },
        ],
        Date.now() - 60_000,
      );
      PacksSql.setScannedAt(c.sql, Date.now() - 60_000);
      ReclaimOps.askReclaim(c.sql, Date.now());
      await ReclaimOps.reclaim(c);
      expect(rewriteOf(started[0]).pack).toBe(p0);

      await finish(c, started, rewritten(started));
      expect(started.map((r) => r.job.kind)).toEqual(["rewrite", "scan"]);
      expect(waiting(c), "still asked for").toBe(true);

      // What was removed is in p1, and only this scan says so.
      const { key } = rewriteOf(started[0]);
      await finish(c, started, scanned({ [key]: 0, [p1]: 100 }));
      expect(rewriteOf(started[2]).pack).toBe(p1);
      expect(waiting(c)).toBe(true);

      await finish(c, started, rewritten(started));
      expect(started.length, "settled").toBe(3);
      expect(waiting(c)).toBe(false);
      expect(PacksSql.selectWork(c.sql, "reclaim")).toBeUndefined();
    });
  });

  it("a scan under way when someone asks, or whose roots were being copied, doesn't answer them", async () => {
    const started: JobRequest[] = [];
    const [p0] = await repository(9234, 1, started);
    if (p0 === undefined) throw new Error("one pack");
    await inRepo(9234, async (c) => {
      ReclaimOps.markReclaim(c.sql, Date.now());
      await ReclaimOps.reclaim(c);
      ReclaimOps.askReclaim(c.sql, Date.now());
      // The next scan's roots are being copied (reclaim waits between pages) as another ask comes.
      const req = started[0];
      if (req === undefined) throw new Error("no scan");
      JobsOps.recordReport(c, req.job_id, {
        repo: "r9234",
        job_id: req.job_id,
        kind: "scan",
        ...rootsRead(req.job_id),
        result: scanned({ [p0]: 0 }),
      });
      await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
      expect(waiting(c), "the first scan began before").toBe(true);
      const copying = ReclaimOps.reclaim(c);
      ReclaimOps.askReclaim(c.sql, Date.now());
      await copying;
      expect(started.map((r) => r.job.kind)).toEqual(["scan", "scan"]);

      await finish(c, started, scanned({ [p0]: 0 }));
      expect(started.length, "the second's copy began before").toBe(3);
      expect(waiting(c)).toBe(true);

      await finish(c, started, scanned({ [p0]: 0 }));
      expect(started.length, "the third answers both").toBe(3);
      expect(waiting(c)).toBe(false);
    });
  });

  it("a merge since the scan leaves a pack nobody has scanned: the ask waits for another", async () => {
    const started: JobRequest[] = [];
    const [p0, p1] = await repository(9235, 2, started);
    if (p0 === undefined || p1 === undefined) throw new Error("two packs");
    await inRepo(9235, async (c) => {
      ReclaimOps.askReclaim(c.sql, Date.now());
      await ReclaimOps.reclaim(c);
      await finish(c, started, scanned({ [p0]: 100, [p1]: 50 }));
      expect(rewriteOf(started[1]).pack).toBe(p0);
      // As swapRepack says of a merge that took p1 in.
      ReclaimOps.noteMerged(c.sql);
      PacksSql.replaceLive(
        c.sql,
        [{ key: p0, bytes: 1000, live: 900, unreachable: 100, duplicates: 0 }],
        Date.now(),
      );
      await finish(c, started, rewritten(started));
      expect(started.map((r) => r.job.kind)).toEqual([
        "scan",
        "rewrite",
        "scan",
      ]);
      expect(waiting(c)).toBe(true);
    });
  });
});

// The gateway's cases (repack.test.ts): the pick is the same function.
describe("reclaim's state (GET /packs/reclaim)", () => {
  it("answers an administrator, through api's reclaim-state seal alone, what reclaim does next and why", async () => {
    const started: JobRequest[] = [];
    const [p0, p1] = await repository(9231, 2, started);
    if (p0 === undefined || p1 === undefined) throw new Error("two packs");
    const read = async (purpose: string, method = "GET"): Promise<Response> =>
      stub(9231).fetch("https://repo/packs/reclaim", {
        method,
        headers: {
          authorization:
            "Bearer " +
            (await testSeal({
              iss: "api",
              key: TEST_KEYS.apiPrivate,
              sub: { kind: "service", purpose, anonymous: true },
            })),
        },
      });
    expect((await read("kept-expire")).status, "only its own seal").toBe(403);
    expect(
      (await read("reclaim-state", "POST")).status,
      "a POST takes reclaim-due's seal",
    ).toBe(403);
    expect((await read("reclaim-state", "PUT")).status).toBe(405);

    // Never scanned: nothing to go on.
    const before = await read("reclaim-state");
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({
      packs: [
        { key: p0, live: null, unreachable: null },
        { key: p1, live: null, unreachable: null },
      ],
      packs_total: 2,
      live_total: null,
      scanned_at: null,
      job: null,
      collect: null,
      error: null,
      why: "nothing scanned",
    });

    // Scanned, with bytes nothing reaches in one pack: it's the next rewrite.
    const at = Date.parse("2026-12-15T00:00:00Z");
    await inRepo(9231, (c) => {
      PacksSql.replaceLive(
        c.sql,
        [
          { key: p0, bytes: 1000, live: 1000, unreachable: 0, duplicates: 0 },
          { key: p1, bytes: 1000, live: 600, unreachable: 400, duplicates: 0 },
        ],
        at,
      );
      PacksSql.setScannedAt(c.sql, at);
    });
    const after = await read("reclaim-state");
    expect(await after.json()).toMatchObject({
      packs: [
        { key: p0, live: 1000, unreachable: 0 },
        { key: p1, live: 600, unreachable: 400 },
      ],
      live_total: 1600,
      scanned_at: "2026-12-15T00:00:00.000Z",
      why: `next rewrites ${p1}: it holds unreachable bytes`,
    });
  });

  it("makes reclaim due now for an administrator, through api's reclaim-due seal alone, and changes nothing else", async () => {
    const started: JobRequest[] = [];
    const [p0, p1] = await repository(9232, 2, started);
    if (p0 === undefined || p1 === undefined) throw new Error("two packs");
    const ask = async (purpose: string): Promise<Response> =>
      stub(9232).fetch("https://repo/packs/reclaim", {
        method: "POST",
        headers: {
          authorization:
            "Bearer " +
            (await testSeal({
              iss: "api",
              key: TEST_KEYS.apiPrivate,
              sub: { kind: "service", purpose, anonymous: true },
            })),
        },
      });
    await inRepo(9232, (c) => {
      PacksSql.clearWork(c.sql, "reclaim");
    });
    expect((await ask("kept-expire")).status, "only its own seal").toBe(403);
    const before = Date.now();
    const r = await ask("reclaim-due");
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ packs_total: 2 });
    await inRepo(9232, (c) => {
      const due = PacksSql.selectWork(c.sql, "reclaim");
      expect(due).toBeDefined();
      expect(due ?? Infinity).toBeLessThanOrEqual(Date.now());
      expect(due ?? 0).toBeGreaterThanOrEqual(before - 1);
      expect(PacksSql.select(c.sql).map((p) => p.key)).toEqual([p0, p1]);
    });
  });
});

describe("reclaimPick (the rewrite's trigger)", () => {
  const GiB = 2 ** 30;
  const MiB = 2 ** 20;
  /** A scanned pack: bytes, live, unreachable (the rest duplicated), duplicated entries. */
  const l = (
    key: string,
    bytes: number,
    live: number,
    unreachable = 0,
    duplicates = bytes - live - unreachable > 0 ? 1 : 0,
    hidden = 0,
    apart = false,
  ) => ({ key, bytes, live, unreachable, duplicates, hidden, apart });
  const pick = (ps: Parameters<typeof reclaimPick>[0], rMax = 4 * GiB) =>
    reclaimPick(ps, rMax).key;
  it("takes nothing from clean packs or small duplication in unfrozen ones, and says why", () => {
    const small = [l("a", GiB, 0.9 * GiB), l("b", 100, 50)];
    expect(pick(small)).toBe(undefined);
    expect(reclaimPick(small, 4 * GiB).why).toMatch(/^under threshold: /);
    expect(reclaimPick([], 4 * GiB)).toEqual({
      key: undefined,
      why: "nothing scanned",
    });
  });
  it("takes any pack holding unreachable bytes, however few, the most first", () => {
    expect(pick([l("a", 4 * GiB, 4 * GiB - 1, 1)])).toBe("a");
    const packs = [
      l("a", 100, 10, 90),
      l("b", 3 * GiB, 3 * GiB - 1000, 1000),
      l("c", 3 * GiB, GiB),
    ];
    expect(pick(packs)).toBe("b");
  });
  it("then a pack holding what only kept roots reach, or a hidden pack holding what a ref reaches, the most first", () => {
    // A deleted branch's commits: 10 MiB of the first pack's live bytes only a kept tip reaches.
    const kept = l("a", GiB, 0.9 * GiB, 0, 0, 10 * MiB);
    expect(pick([kept, l("b", 100, 100)])).toBe("a");
    expect(reclaimPick([kept], 4 * GiB).why).toMatch(/mayn't/);
    // Unreachable bytes still come first.
    expect(pick([kept, l("b", 100, 50, 1)])).toBe("b");
    // A hidden pack: all it holds only kept roots reach, so nothing to do; then a restore makes
    // 1 MiB of it a ref's.
    const settled = l("h", 10 * MiB, 10 * MiB, 0, 0, 10 * MiB, true);
    expect(pick([l("a", GiB, 0.9 * GiB), settled])).toBe(undefined);
    expect(
      pick([
        l("a", GiB, 0.9 * GiB),
        l("h", 10 * MiB, 10 * MiB, 0, 0, 9 * MiB, true),
      ]),
    ).toBe("h");
  });

  it("then a frozen pack with any duplicates, however few", () => {
    const packs = [
      l("a", 3 * GiB, 3 * GiB),
      l("b", 3 * GiB, 3 * GiB - 10),
      l("c", GiB, 0.4 * GiB),
    ];
    expect(pick(packs)).toBe("b");
    // A duplicate of nothing but a few bytes still counts: the exact count says it overlaps.
    expect(pick([l("a", 3 * GiB, 3 * GiB, 0, 1)])).toBe("a");
    // Frozen and clean: nothing.
    expect(pick([l("a", 3 * GiB, 3 * GiB)])).toBe(undefined);
  });
  it("then a duplicated pack under half live, the most duplicated first", () => {
    const packs = [l("a", 100, 10), l("b", 3 * GiB, GiB), l("c", GiB, GiB)];
    expect(pick(packs)).toBe("b");
  });
  it("then the most duplicated pack once duplication passes an eighth of the live bytes", () => {
    const packs = [
      l("a", 2 * GiB, 1.5 * GiB),
      l("b", 2 * GiB, 1.4 * GiB),
      l("c", 2 * GiB, 2 * GiB),
    ];
    // 1.1 GiB duplicated of 4.9 GiB live: over 4.9 / 8, whatever the merge cap.
    expect(pick(packs, 2 * GiB)).toBe("b");
    expect(pick(packs, 64 * GiB)).toBe("b");
    // Under an eighth: kept, until more comes.
    expect(pick([l("a", 2 * GiB, 1.8 * GiB), l("c", 2 * GiB, 2 * GiB)])).toBe(
      undefined,
    );
  });
  it("keeps up to the floor's duplication in a small repository, and no more", () => {
    expect(
      pick([l("a", 100 * MiB, 100 * MiB), l("b", 60 * MiB, 40 * MiB)]),
    ).toBe(undefined);
    expect(
      pick([l("a", 100 * MiB, 100 * MiB), l("b", 200 * MiB, 120 * MiB)]),
    ).toBe("b");
  });
  it("in r1's shape (an old 1.2 GB pack, newer packs over half live that repeat part of it), converges to 9/8 of the content", () => {
    // r1 on the dogfood: 2.46 GB stored. Under the old trigger (rMax / 2 = 2 GiB of duplication)
    // none of this was taken; under max(live / 8, 64 MiB) the newer packs are, the most duplicated
    // first, until what's left is under the threshold.
    const G = 1e9;
    let packs = [
      l("old", 1.2 * G, 1.2 * G),
      ...Array.from({ length: 6 }, (_, i) =>
        l(`new${String(i)}`, 0.21 * G, (0.11 + i * 0.001) * G),
      ),
    ];
    expect(packs.reduce((a, p) => a + p.bytes, 0)).toBeCloseTo(2.46 * G);
    const content = packs.reduce((a, p) => a + p.live, 0);
    let rewrites = 0;
    for (;;) {
      const k = pick(packs);
      if (k === undefined) break;
      rewrites++;
      packs = packs.map((p) => (p.key === k ? l(k, p.live, p.live) : p));
    }
    const stored = packs.reduce((a, p) => a + p.bytes, 0);
    expect(rewrites).toBeGreaterThan(0);
    expect(stored).toBeLessThanOrEqual(content * (9 / 8));
    expect(reclaimPick(packs, 4 * GiB).why).toMatch(/^under threshold: /);
  });
});

describe("the roots log's update guard (guard-sql.ts)", () => {
  const DAY = ReclaimOps.GUARD_FIRST_MS;
  const WEEK = ReclaimOps.GUARD_KEEP_MS;
  const MiB = 1024 * 1024;

  /**
   * A repository as it stood at the roots log's update: `n` packs, the last scan before it having
   * found `unreachable` of each one's `bytes` unneeded, and the migration's own statements run
   * (0022-update-guard.sql's INSERTs), as they run on a repository that had packs then.
   */
  async function atUpdate(
    repoId: number,
    started: JobRequest[],
    {
      bytes,
      unreachable,
      hidden = 0,
      unscanned = false,
    }: {
      bytes: number;
      unreachable: number;
      /** Of the live bytes, those only hidden roots reach. */
      hidden?: number;
      /** No scan had looked: the packs are listed hidden, as a rewrite's kept output is. */
      unscanned?: boolean;
    },
    n = 1,
  ): Promise<string[]> {
    const keys = await repository(repoId, n, started);
    const scanned = Date.now() - 3_600_000;
    await inRepo(repoId, (c) => {
      c.sql.exec("UPDATE packs SET bytes = ?", bytes);
      PacksSql.replaceLive(
        c.sql,
        keys.map((key) => ({
          key,
          bytes,
          live: bytes - unreachable,
          hidden,
          unreachable,
          duplicates: 0,
        })),
        scanned,
      );
      if (unscanned) {
        c.sql.exec("DELETE FROM pack_live");
        c.sql.exec("UPDATE packs SET hidden = 1");
      }
      PacksSql.setScannedAt(c.sql, scanned);
      for (const statement of updateGuard
        .split(";")
        .map((s) =>
          s
            .split("\n")
            .filter((l) => !l.startsWith("--"))
            .join("\n")
            .trim(),
        )
        .filter((s) => s.startsWith("INSERT")))
        c.sql.exec(statement);
      expect(GuardSql.selectState(c.sql)).toBeDefined();
    });
    return keys;
  }

  /** A rewrite's result for `req`: its output `bytes`, nothing kept apart. */
  const rewritten = (
    req: JobRequest | undefined,
    bytes: number,
  ): PackJobReport["result"] => ({
    ok: true,
    kind: "rewrite",
    value: {
      key: rewriteOf(req).key,
      objects: 4,
      bytes,
      deduplicated: 0,
      kept: null,
      extras: [],
    },
  });

  /** The rewrites started so far. */
  const rewrites = (started: readonly JobRequest[]): JobRequest[] =>
    started.filter((r) => r.job.kind === "rewrite");

  const listed = (repoId: number): Promise<string[]> =>
    inRepo(repoId, (c) => PacksSql.select(c.sql).map((p) => p.key));

  /** POST /packs/guard as api would, under `purpose`'s seal. */
  const guard = async (
    repoId: number,
    body: unknown,
    purpose = "reclaim-guard",
  ): Promise<Response> =>
    stub(repoId).fetch("https://repo/packs/guard", {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "api",
            key: TEST_KEYS.apiPrivate,
            sub: { kind: "service", purpose, anonymous: true },
          })),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

  /** The repository's first replacement since the update recorded a day and more ago: none waits. */
  const dayOut = (repoId: number): Promise<void> =>
    inRepo(repoId, (c) => {
      GuardSql.setFirst(
        c.sql,
        { pack: "earlier", bytes: 0, dropped: 0, judged: null, changed: 0 },
        Date.now() - 2 * DAY,
      );
    });

  /** A rewrite of the one pack swapped and kept: the pack, and its replacement's key. */
  async function replaced(
    repoId: number,
    started: JobRequest[],
  ): Promise<{ pick: string; key: string }> {
    const [pick] = await atUpdate(repoId, started, {
      bytes: 1000,
      unreachable: 600,
    });
    if (pick === undefined) throw new Error("one pack");
    await dayOut(repoId);
    await step(repoId);
    const req = started.at(-1);
    await reportAndSwap(repoId, req ?? fail(), rewritten(req, 400));
    expect(await listed(repoId)).toEqual([rewriteOf(req).key]);
    return { pick, key: rewriteOf(req).key };
  }

  it("records the first replacement since the update, and replaces nothing until a day after", async () => {
    const started: JobRequest[] = [];
    const [pick] = await atUpdate(9601, started, {
      bytes: 1000,
      unreachable: 600,
    });
    if (pick === undefined) throw new Error("one pack");
    await step(9601);
    const first = started.at(-1);
    expect(rewriteOf(first).pack).toBe(pick);
    const warned = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    try {
      await reportAndSwap(9601, first ?? fail(), rewritten(first, 400));
    } finally {
      warned.mockRestore();
    }
    expect(await listed(9601)).toEqual([pick]);
    await inRepo(9601, (c) => {
      const state = ReclaimOps.state(c.sql, 9601);
      // What it would drop, beside what the last scan before the update judged: for people to read.
      expect(state.guard?.first).toMatchObject({
        pack: pick,
        bytes: 1000,
        dropped: 600,
        judged: 600,
        changed: 0,
      });
      expect(state.error).toMatch(/waits a day/);
      // What it stored stays, for the same rewrite once the day is out.
      expect(PacksSql.selectCollect(c.sql)?.key).toBe(rewriteOf(first).key);
      expect(PacksSql.selectWork(c.sql, "reclaim")).toBeGreaterThan(
        Date.now() + DAY - 60_000,
      );
    });
    // Marked meanwhile (a deletion, an operator): no rewrite starts before the day is out.
    await step(9601);
    expect(rewrites(started)).toHaveLength(1);
    await inRepo(9601, (c) => {
      c.sql.exec("UPDATE pack_guard_state SET first_at = first_at - ?", DAY);
    });
    await step(9601);
    const second = started.at(-1);
    expect(rewriteOf(second).key).toBe(rewriteOf(first).key);
    // Run again from the start a day on, it drops what it does now: recorded beside the first.
    await reportAndSwap(9601, second ?? fail(), rewritten(second, 450));
    expect(await listed(9601)).toEqual([rewriteOf(second).key]);
    await inRepo(9601, (c) => {
      expect(ReclaimOps.state(c.sql, 9601).guard?.first).toMatchObject({
        dropped: 600,
        replaced: { dropped: 550 },
      });
    });
  });

  it("keeps a pack listed at the update a week after it's replaced", async () => {
    const started: JobRequest[] = [];
    const { pick } = await replaced(9602, started);
    await inRepo(9602, (c) => {
      expect(PacksSql.selectGarbageAt(c.sql, pick)).toBeGreaterThan(
        Date.now() + WEEK - 60_000,
      );
      expect(
        PacksSql.selectCollectable(c.sql, Date.now() + DAY, 10),
      ).not.toContain(pick);
      expect(GuardSql.selectGuarded(c.sql, pick)?.replacedAt).not.toBe(null);
      expect(ReclaimOps.state(c.sql, 9602).guard).toMatchObject({
        kept_packs: 1,
        kept_bytes: 1000,
        stopped: null,
      });
    });
  });

  it("holds a rewrite that would drop clearly more than the last scan before the update judged, until a person lets it go", async () => {
    const started: JobRequest[] = [];
    const [pick] = await atUpdate(9603, started, {
      bytes: 10 * MiB,
      unreachable: 6 * MiB,
    });
    if (pick === undefined) throw new Error("one pack");
    await step(9603);
    const first = started.at(-1);
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await reportAndSwap(9603, first ?? fail(), rewritten(first, 1000));
      expect(said.mock.calls.flat().join(" ")).toContain("held for a person");
    } finally {
      said.mockRestore();
    }
    expect(await listed(9603)).toEqual([pick]);
    await inRepo(9603, (c) => {
      const state = ReclaimOps.state(c.sql, 9603);
      expect(state.guard?.held).toEqual([
        expect.objectContaining({ pack: pick }),
      ]);
      expect(state.guard?.held[0]?.why).toMatch(
        new RegExp(`drop ${String(10 * MiB - 1000)} of the pack's`),
      );
      // Nothing recorded as the first: what's held isn't a replacement.
      expect(state.guard?.first).toBe(null);
      expect(PacksSql.selectCollect(c.sql)).toBe(undefined);
      expect(
        c.sql
          .exec(
            "SELECT 1 FROM pack_garbage WHERE key = ?",
            rewriteOf(first).key,
          )
          .toArray(),
      ).toHaveLength(1);
    });
    // Not picked again while it's held.
    await step(9603);
    expect(rewrites(started)).toHaveLength(1);
    if (started.at(-1)?.job.kind === "scan")
      await reportAndSwap(9603, started.at(-1) ?? fail(), {
        ok: true,
        kind: "scan",
        value: {
          packs: [
            {
              key: pick,
              bytes: 10 * MiB,
              live: 4 * MiB,
              unreachable: 6 * MiB,
              duplicates: 0,
            },
          ],
          reachable: 1,
          missing: 0,
        },
      });

    // Only api's reclaim-guard seal, and only a word it knows.
    expect(
      (await guard(9603, { action: "release" }, "reclaim-due")).status,
    ).toBe(403);
    expect((await guard(9603, { action: "drop" })).status).toBe(400);
    expect(
      (await guard(9603, { action: "release", pack: "other" })).status,
    ).toBe(409);
    const let_ = await guard(9603, { action: "release", pack: pick });
    expect(let_.status).toBe(200);
    expect(
      (await let_.json<{ guard: { held: unknown[] } }>()).guard.held,
    ).toEqual([]);
    await step(9603);
    const again = started.at(-1);
    expect(rewriteOf(again).pack).toBe(pick);
    await reportAndSwap(9603, again ?? fail(), rewritten(again, 1000));
    // Let go, it's compared no more: it goes on to the first replacement's day.
    await inRepo(9603, (c) => {
      expect(ReclaimOps.state(c.sql, 9603).guard?.first).toMatchObject({
        pack: pick,
        dropped: 10 * MiB - 1000,
      });
    });
  });

  it("holds a visible pack's rewrite that drops what only hidden roots reached at the update", async () => {
    const started: JobRequest[] = [];
    // 9 MiB a kept tip reached at the update, in a pack a clone is given: a log that left out every
    // kept tip would drop it too, so it's compared as before and held (architect).
    const [pick] = await atUpdate(9621, started, {
      bytes: 10 * MiB,
      unreachable: 0,
      hidden: 9 * MiB,
    });
    if (pick === undefined) throw new Error("one pack");
    await inRepo(9621, (c) => {
      expect(GuardSql.selectGuarded(c.sql, pick)?.onlyHidden).toBe(null);
    });
    await step(9621);
    const first = started.at(-1);
    expect(rewriteOf(first).pack).toBe(pick);
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await reportAndSwap(9621, first ?? fail(), rewritten(first, MiB));
      expect(said.mock.calls.flat().join(" ")).toContain("held for a person");
    } finally {
      said.mockRestore();
    }
    await inRepo(9621, (c) => {
      expect(ReclaimOps.state(c.sql, 9621).guard?.held).toEqual([
        expect.objectContaining({ pack: pick }),
      ]);
    });
  });

  it("lets a pack listed hidden go whole once what kept it has, which no scan had looked at", async () => {
    const started: JobRequest[] = [];
    // What a rewrite split off for a deleted branch's kept tip, listed hidden at the update and
    // never scanned; the tip's window out since.
    const [pick] = await atUpdate(9622, started, {
      bytes: 25 * MiB,
      unreachable: 0,
      unscanned: true,
    });
    if (pick === undefined) throw new Error("one pack");
    await inRepo(9622, (c) => {
      expect(GuardSql.selectGuarded(c.sql, pick)).toMatchObject({
        hidden: true,
        unreachable: null,
        onlyHidden: 25 * MiB,
      });
    });
    // A scan finds it all unreachable now, and the rewrite that drops it all isn't held.
    let rewrite: JobRequest | undefined;
    for (let i = 0; i < 4 && rewrite === undefined; i++) {
      await step(9622);
      const req = started.at(-1);
      if (req?.job.kind === "rewrite") rewrite = req;
      else if (req?.job.kind === "scan")
        await reportAndSwap(9622, req, {
          ok: true,
          kind: "scan",
          value: {
            packs: [
              {
                key: pick,
                bytes: 25 * MiB,
                live: 0,
                unreachable: 25 * MiB,
                duplicates: 0,
              },
            ],
            reachable: 1,
            missing: 0,
          },
        });
    }
    expect(rewriteOf(rewrite).pack).toBe(pick);
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warned = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    try {
      await reportAndSwap(9622, rewrite ?? fail(), {
        ok: true,
        kind: "rewrite",
        value: {
          key: rewriteOf(rewrite).key,
          objects: 0,
          bytes: 0,
          deduplicated: 0,
          kept: null,
          extras: [],
        },
      });
      expect(said.mock.calls.flat().join(" ")).not.toContain(
        "held for a person",
      );
    } finally {
      said.mockRestore();
      warned.mockRestore();
    }
    await inRepo(9622, (c) => {
      const state = ReclaimOps.state(c.sql, 9622);
      expect(state.guard?.held).toEqual([]);
      // The first replacement waits its day, as any does.
      expect(state.guard?.first).toMatchObject({
        pack: pick,
        dropped: 25 * MiB,
        judged: 25 * MiB,
      });
    });
  });

  it("doesn't make a removal someone asked for wait the day", async () => {
    const started: JobRequest[] = [];
    const [pick] = await atUpdate(9604, started, {
      bytes: 1000,
      unreachable: 600,
    });
    if (pick === undefined) throw new Error("one pack");
    await inRepo(9604, (c) => {
      ReclaimOps.askReclaim(c.sql, Date.now());
    });
    await step(9604);
    const req = started.at(-1);
    await reportAndSwap(9604, req ?? fail(), rewritten(req, 400));
    expect(await listed(9604)).toEqual([rewriteOf(req).key]);
    await inRepo(9604, (c) => {
      expect(GuardSql.selectState(c.sql)?.firstAt).toBe(null);
    });
  });

  it("doesn't keep a pack a removal someone asked for replaced", async () => {
    const started: JobRequest[] = [];
    const [pick] = await atUpdate(9605, started, {
      bytes: 1000,
      unreachable: 600,
    });
    if (pick === undefined) throw new Error("one pack");
    await dayOut(9605);
    await inRepo(9605, (c) => {
      ReclaimOps.askReclaim(c.sql, Date.now());
    });
    await step(9605);
    const req = started.at(-1);
    await reportAndSwap(9605, req ?? fail(), rewritten(req, 400));
    await inRepo(9605, (c) => {
      expect(PacksSql.selectGarbageAt(c.sql, pick)).toBeLessThanOrEqual(
        Date.now(),
      );
      expect(
        PacksSql.selectCollectable(
          c.sql,
          Date.now() + PacksSql.COLLECT_GRACE_MS,
          10,
        ),
      ).toContain(pick);
    });
  });

  it("sends the packs it keeps on when a removal is asked for during their week", async () => {
    const started: JobRequest[] = [];
    const { pick } = await replaced(9606, started);
    const asked = Date.now();
    await inRepo(9606, (c) => {
      ReclaimOps.askReclaim(c.sql, asked);
      const at = PacksSql.selectGarbageAt(c.sql, pick);
      // Back to when it was replaced: collected after the grace, as if never kept.
      expect(at).toBe(GuardSql.selectGuarded(c.sql, pick)?.replacedAt);
      expect(PacksSql.selectWork(c.sql, "collect")).toBeLessThanOrEqual(asked);
      expect(ReclaimOps.state(c.sql, 9606).guard?.kept_packs).toBe(1);
    });
  });

  it("puts a kept pack back, and stops clean-up until a person restarts it", async () => {
    const started: JobRequest[] = [];
    const { pick, key } = await replaced(9607, started);
    expect((await guard(9607, { action: "put-back", pack: key })).status).toBe(
      409,
    );
    expect(
      (await guard(9607, { action: "put-back", pack: "r9607/none.pack" }))
        .status,
    ).toBe(409);
    const back = await guard(9607, { action: "put-back", pack: pick });
    expect(back.status).toBe(200);
    const shown = await back.json<{
      why: string;
      guard: { stopped: { why: string } | null };
    }>();
    expect(shown.why).toMatch(
      /^clean-up is stopped until a person restarts it/,
    );
    // Not listed until the engine says it lifted the tombstone its rewrite's forget left: listed
    // before, every job reading it would fail (the walk's ENOENT).
    expect(shown.guard.stopped?.why).toMatch(/is being put back/);
    expect(await listed(9607)).toEqual([key]);
    expect((await guard(9607, { action: "put-back", pack: pick })).status).toBe(
      409,
    );
    expect((await guard(9607, { action: "restart" })).status).toBe(409);
    await revived(9607);
    await inRepo(9607, (c) => {
      expect(GuardSql.selectState(c.sql)?.stopped).toBe(`${pick} was put back`);
      expect(PacksSql.selectReviving(c.sql)).toEqual([]);
      const packs = PacksSql.select(c.sql);
      expect(packs.map((p) => p.key)).toEqual([key, pick]);
      const restored = packs.find((p) => p.key === pick);
      expect(restored?.hidden).toBe(false);
      // Unknown to a clone until a scan has looked.
      expect(restored?.stray).toEqual([PacksSql.UNKNOWN_TIP]);
      expect(PacksSql.selectGarbageAt(c.sql, pick)).toBe(undefined);
      // Garbage due stays: collect deletes nothing while clean-up is stopped (noEngine throws if it tries).
      PacksSql.insertGarbage(c.sql, "r9607/old.pack", "test", 0);
      PacksSql.setWork(c.sql, "collect", 0);
    });
    await inRepo(9607, (c) => CollectOps.collect(c));
    const before = started.length;
    await step(9607);
    expect(started.length, "no job while stopped").toBe(before);
    await inRepo(9607, (c) => {
      expect(PacksSql.selectGarbageAt(c.sql, "r9607/old.pack")).toBe(0);
    });
    const restarted = await guard(9607, { action: "restart" });
    expect(restarted.status).toBe(200);
    expect(
      (await restarted.json<{ guard: { stopped: unknown } }>()).guard.stopped,
    ).toBe(null);
    expect((await guard(9607, { action: "restart" })).status).toBe(409);
    await inRepo(9607, (c) => {
      expect(PacksSql.selectWork(c.sql, "reclaim")).toBeLessThanOrEqual(
        Date.now(),
      );
    });
    await step(9607);
    const next = started.at(-1);
    expect(started.length, "a job once restarted").toBeGreaterThan(before);
    expect(next?.scope.keys).toContain(pick);
  });

  it("lists nothing put back while the engine lifts no tombstone, and asks again later", async () => {
    const started: JobRequest[] = [];
    const [pick] = await atUpdate(9623, started, {
      bytes: 1000,
      unreachable: 600,
    });
    if (pick === undefined) throw new Error("one pack");
    await dayOut(9623);
    await step(9623);
    const req = started.at(-1);
    await reportAndSwap(9623, req ?? fail(), rewritten(req, 400));
    liftsNothing.add(9623);
    expect((await guard(9623, { action: "put-back", pack: pick })).status).toBe(
      200,
    );
    const warned = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    try {
      await revived(9623);
      expect(warned.mock.calls.flat().join(" ")).toMatch(/not put back yet/);
    } finally {
      warned.mockRestore();
    }
    expect(await listed(9623)).not.toContain(pick);
    await inRepo(9623, (c) => {
      expect(PacksSql.selectReviving(c.sql)).toEqual([pick]);
      // Asked again a minute on, not at once.
      const [next] = c.sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = 'packs/revive' ORDER BY scheduled DESC LIMIT 1",
        )
        .toArray();
      expect(next?.scheduled).toBeGreaterThanOrEqual(
        Date.now() + ReclaimOps.REVIVE_FIRST_MS - 5_000,
      );
    });
    expect((await guard(9623, { action: "restart" })).status).toBe(409);
  });

  it("lets a removal someone asks for go through while clean-up is stopped", async () => {
    const started: JobRequest[] = [];
    const { pick } = await replaced(9611, started);
    expect((await guard(9611, { action: "put-back", pack: pick })).status).toBe(
      200,
    );
    const before = started.length;
    await step(9611);
    expect(started.length, "stopped").toBe(before);
    await inRepo(9611, (c) => {
      ReclaimOps.askReclaim(c.sql, Date.now());
    });
    await step(9611);
    expect(started.length, "the removal's step runs").toBe(before + 1);
    await inRepo(9611, (c) => {
      expect(GuardSql.stopped(c.sql)).toBe(false);
      PacksSql.clearWork(c.sql, PacksSql.RECLAIM_ASKED);
      // Settled, the stop holds again until a person restarts clean-up.
      expect(GuardSql.stopped(c.sql)).toBe(true);
    });
  });

  it("puts a hidden pack back hidden", async () => {
    await repository(9608, 1, []);
    const key = "r9608/1700000000009-hidden.pack";
    const now = Date.now();
    await inRepo(9608, (c) => {
      c.sql.exec(
        "INSERT INTO pack_guard (key, objects, bytes, hidden, replaced_at) VALUES (?, 3, 300, 1, ?)",
        key,
        now,
      );
      c.sql.exec("INSERT INTO pack_guard_state (id, since) VALUES (1, ?)", now);
      ReclaimOps.retire(c.sql, key, "rewritten", now);
      expect(ReclaimOps.putBack(c.sql, key, now)).toBe(undefined);
    });
    await revived(9608);
    await inRepo(9608, (c) => {
      const back = PacksSql.select(c.sql).find((p) => p.key === key);
      expect(back?.hidden).toBe(true);
    });
  });

  it("refuses to put back a pack replaced before a removal someone asked for", async () => {
    const started: JobRequest[] = [];
    const { pick } = await replaced(9609, started);
    await inRepo(9609, (c) => {
      ReclaimOps.askReclaim(c.sql, Date.now());
    });
    const refused = await guard(9609, { action: "put-back", pack: pick });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toMatch(
      /removal was asked for after it was replaced/,
    );
    expect(await listed(9609)).not.toContain(pick);
  });

  it("passes the guard on to a merge of guarded packs, and keeps them a week too", async () => {
    const started: JobRequest[] = [];
    const [p0, p1] = await atUpdate(
      9610,
      started,
      { bytes: 1000, unreachable: 100 },
      2,
    );
    if (p0 === undefined || p1 === undefined) throw new Error("two packs");
    const now = Date.now();
    await inRepo(9610, (c) => {
      GuardSql.passOn(
        c.sql,
        [p0, p1],
        { key: "r9610/merged.pack", objects: 20, bytes: 1900 },
        false,
      );
      expect(GuardSql.selectGuarded(c.sql, "r9610/merged.pack")).toMatchObject({
        bytes: 1900,
        unreachable: 200,
        duplicates: 0,
        hidden: false,
      });
      PacksSql.deletePack(c.sql, p0);
      ReclaimOps.retire(c.sql, p0, PacksSql.REPACKED, now);
      expect(PacksSql.selectGarbageAt(c.sql, p0)).toBe(now + WEEK);
      // A merge of a pack no scan had looked at says so: nothing judged.
      c.sql.exec("UPDATE pack_guard SET unreachable = NULL WHERE key = ?", p1);
      GuardSql.passOn(
        c.sql,
        [p1],
        { key: "r9610/merged2.pack", objects: 10, bytes: 900 },
        false,
      );
      expect(
        GuardSql.selectGuarded(c.sql, "r9610/merged2.pack")?.unreachable,
      ).toBe(null);
    });
  });
});
