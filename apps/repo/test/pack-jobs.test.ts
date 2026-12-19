// Pack jobs in the Workers runtime (packs/jobs-ops.ts): a repack marked by a pack insert, started
// on a fake engine under a job grant, reported through the githost-pack-jobs consumer to RepoDomain's
// POST /packs/jobs/:job_id, and swapped in or refused by packs/swap.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectStub,
  Message,
  MessageBatch,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import {
  reportKey,
  type JobRequest,
  type PackJobReport,
} from "@githost/engine/contract";
import { importIssuerKeys, openClaims } from "@githost/lib/claims";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import { processBatch } from "../src/packs/jobs-queue.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { listPack } from "./fixtures/packs.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

/** Run `fn` with the repository's context. */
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

/** A constructed repository with `n` small packs, its engine's startJob recorded in `started`. */
async function repository(
  repoId: number,
  n: number,
  started: JobRequest[],
): Promise<string[]> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        startJob(req) {
          started.push(req);
          return Promise.resolve({ job_id: req.job_id, forgotten: [] });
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
      name: "jobs" + String(repoId),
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
      for (const key of keys) {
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
        JobsOps.noteInsert(context.sql, 1);
      }
    });
  });
  return keys;
}

/** A started repack's merge and key. */
function repackOf(req: JobRequest | undefined): {
  req: JobRequest;
  merge: string[];
  key: string;
} {
  if (req === undefined || req.job.kind !== "repack")
    throw new Error("no repack started");
  return { req, merge: req.job.merge, key: req.job.key };
}

/** The repack messages waiting in the Domain's queue. */
function queued(context: Repo.Context, type: string): number {
  return context.sql
    .exec("SELECT 1 FROM actor_queue WHERE type = ?", type)
    .toArray().length;
}

/** The report the engine sends for a repack of `req`. */
function report(
  repoId: number,
  req: JobRequest,
  result?: PackJobReport["result"],
): PackJobReport {
  const key = req.job.kind === "repack" ? req.job.key : "";
  return {
    repo: "r" + String(repoId),
    job_id: req.job_id,
    kind: "repack",
    result: result ?? {
      ok: true,
      kind: "repack",
      value: { key, objects: 70, bytes: 6000 },
    },
  };
}

/** One message batch of githost-pack-jobs, each message's end recorded. */
function batchOf(
  bodies: readonly unknown[],
  ends: string[],
): MessageBatch<unknown> {
  const messages: Message<unknown>[] = bodies.map((body, i) => ({
    id: String(i),
    timestamp: new Date(0),
    attempts: 1,
    body,
    ack: () => ends.push("ack"),
    retry: () => ends.push("retry"),
  }));
  return {
    queue: "githost-pack-jobs",
    messages,
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    ackAll: () => undefined,
    retryAll: () => undefined,
  };
}

async function post(
  repoId: number,
  jobId: string,
  body: unknown,
  purpose = "pack-jobs",
): Promise<Response> {
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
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

describe("pack jobs", () => {
  it("reads what holds a commit as the engine gives it, and refuses one that's short", () => {
    const id = "a".repeat(40);
    const value = {
      commit: id,
      kind: "commit",
      stored: true,
      roots: 3,
      holding: [id],
      holding_total: 1,
      broken: [],
      broken_total: 0,
      files_total: 2,
      files_checked: 2,
      files_unread: 0,
      copies_unread: 0,
      copies_total: 1,
      copies: [{ id, path: "config/prod.env", root: id }],
    };
    const report = { ok: true, kind: "reaches", value };
    expect(JobsOps.parseResult(report)).toEqual(report);
    for (const short of [
      { ...value, stored: undefined },
      { ...value, kind: undefined },
      { ...value, copies_unread: undefined },
      { ...value, holding: [1] },
      { ...value, copies: [{ id, root: id }] },
    ])
      expect(() =>
        JobsOps.parseResult({ ok: true, kind: "reaches", value: short }),
      ).toThrow();
    const tag = {
      ok: true,
      kind: "reaches",
      value: { commit: id, kind: "tag", stored: true, names: id },
    };
    expect(JobsOps.parseResult(tag)).toEqual(tag);
    // Gone for good: the engine has nothing by that id.
    const gone = {
      ...report,
      value: { ...value, kind: null, stored: false, holding: [] },
    };
    expect(JobsOps.parseResult(gone)).toEqual(gone);
  });

  it("marks a repack once, starts it under a job grant, and swaps the report in", async () => {
    const started: JobRequest[] = [];
    const keys = await repository(9101, 9, started);
    // Nine packs, more than MAX_STREAM_PACKS: due, and marked once however many inserts saw it.
    expect(await inRepo(9101, (c) => queued(c, "packs/repack"))).toBe(1);

    await inRepo(9101, (c) => JobsOps.repack(c));
    expect(started).toHaveLength(1);
    const { req, merge, key } = repackOf(started[0]);
    // repackPlan: the newest packs, grown geometrically; here all nine are the same size.
    expect(merge.length).toBeGreaterThanOrEqual(2);
    expect(merge.every((k) => keys.includes(k))).toBe(true);
    expect(key.startsWith("r9101/")).toBe(true);
    // Two of them hold refused refs' commits, which the merge copies along.
    const [a, b] = merge;
    if (a === undefined || b === undefined) throw new Error("two packs");
    const tips = ["a".repeat(40), "b".repeat(40)];
    await inRepo(9101, (c) => {
      c.sql.exec("UPDATE packs SET stray = ? WHERE key = ?", tips[0], a);
      c.sql.exec("UPDATE packs SET stray = ? WHERE key = ?", tips[1], b);
    });
    expect(req.scope.keys).toEqual(keys);
    expect(req.objects).toBe(90);
    expect(req.bytes).toBe(9000);
    const issuers = await importIssuerKeys(
      TEST_KEYS.principalPublic,
      TEST_KEYS.servicePublic,
    );
    const opened = await openClaims(req.grant, {
      keys: issuers,
      self: "engine",
      now: Date.now(),
    });
    expect(opened.claims).toMatchObject({
      kind: "packs",
      purpose: "job",
      repo: "r9101",
      write: "r9101",
    });

    // A second start while it runs does nothing.
    await inRepo(9101, async (c) => {
      PacksSql.markWork(c.sql, "repack", 2);
      await JobsOps.repack(c);
    });
    expect(started).toHaveLength(1);

    // The report, through the consumer: recorded once, a repeat acked and changing nothing.
    const ends: string[] = [];
    await processBatch(
      env,
      batchOf([report(9101, req), report(9101, req)], ends),
    );
    expect(ends).toEqual(["ack", "ack"]);
    const job = await inRepo(9101, (c) =>
      PacksSql.selectJob(c.sql, req.job_id),
    );
    expect(job?.state).toBe("reported");

    await inRepo(9101, async (c) => {
      await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
      const live = PacksSql.select(c.sql).map((p) => p.key);
      const merged = new Set(merge);
      expect(live).toEqual([...keys.filter((k) => !merged.has(k)), key]);
      const out = PacksSql.select(c.sql).at(-1);
      expect(out).toMatchObject({
        objects: 70,
        bytes: 6000,
        duplicates: 0,
        merged: merge,
        stray: tips,
      });
      const garbage = c.sql
        .exec<{ key: string }>("SELECT key FROM pack_garbage ORDER BY key")
        .toArray()
        .map((r) => r.key);
      expect(garbage).toEqual([...merge].sort());
      expect(PacksSql.selectJob(c.sql, req.job_id)?.state).toBe("swapped");
      // A second swap (the deadline's) finds it ended.
      await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
      expect(PacksSql.select(c.sql)).toHaveLength(live.length);
    });
  });

  it("takes a report too large for a message from where the engine stored it, and deletes it", async () => {
    const started: JobRequest[] = [];
    await repository(9107, 9, started);
    await inRepo(9107, (c) => JobsOps.repack(c));
    const { req } = repackOf(started[0]);
    const stored = reportKey("r9107", req.job_id);
    await env.packs.put(stored, JSON.stringify(report(9107, req)));
    const pointer = {
      repo: "r9107",
      job_id: req.job_id,
      kind: "repack",
      stored,
    };
    const ends: string[] = [];
    // Delivered, then again (a redelivery finds it gone), then one naming another object.
    await processBatch(
      env,
      batchOf(
        [pointer, pointer, { ...pointer, stored: "packs/r9107/other.pack" }],
        ends,
      ),
    );
    expect(ends).toEqual(["ack", "ack", "ack"]);
    expect(await env.packs.head(stored)).toBeNull();
    const job = await inRepo(9107, (c) =>
      PacksSql.selectJob(c.sql, req.job_id),
    );
    expect(job?.state).toBe("reported");
  });

  it("refuses a swap whose inputs left, a failed job, and one past its deadline", async () => {
    const started: JobRequest[] = [];
    const keys = await repository(9102, 10, started);
    const run = async (): Promise<ReturnType<typeof repackOf>> => {
      await inRepo(9102, (c) => JobsOps.repack(c));
      return repackOf(started.at(-1));
    };
    const garbage = (c: Repo.Context, key: string): boolean =>
      c.sql.exec("SELECT 1 FROM pack_garbage WHERE key = ?", key).toArray()
        .length > 0;

    // An input deleted while it ran (a rewrite, a purge): refused, the output garbage.
    const first = await run();
    await inRepo(9102, (c) => {
      PacksSql.deletePack(c.sql, first.merge[0] ?? "");
    });
    const id1 = first.req.job_id;
    expect((await post(9102, id1, report(9102, first.req))).status).toBe(200);
    await inRepo(9102, async (c) => {
      await JobsOps.swap(c, { type: "packs/swap", jobId: id1 });
      const job = PacksSql.selectJob(c.sql, id1);
      expect(job?.state).toBe("refused");
      expect(job?.lastError).toMatch(/no longer listed/);
      expect(garbage(c, first.key)).toBe(true);
      expect(PacksSql.select(c.sql)).toHaveLength(keys.length - 1);
    });

    // The engine's failure: refused.
    const id2 = (await run()).req.job_id;
    const failed = report(9102, started[1] ?? first.req, {
      ok: false,
      error: "disk full",
    });
    expect((await post(9102, id2, failed)).status).toBe(200);
    await inRepo(9102, async (c) => {
      await JobsOps.swap(c, { type: "packs/swap", jobId: id2 });
      expect(PacksSql.selectJob(c.sql, id2)?.lastError).toBe(
        "engine: disk full",
      );
    });

    // No report by the deadline: refused, and a report after it changes nothing.
    const third = await run();
    const id3 = third.req.job_id;
    await inRepo(9102, async (c) => {
      await JobsOps.swap(c, { type: "packs/swap", jobId: id3 });
      expect(PacksSql.selectJob(c.sql, id3)?.state).toBe("running");
      c.sql.exec("UPDATE pack_jobs SET deadline = 0 WHERE job_id = ?", id3);
      await JobsOps.swap(c, { type: "packs/swap", jobId: id3 });
      expect(PacksSql.selectJob(c.sql, id3)?.state).toBe("refused");
    });
    const late = await post(9102, id3, report(9102, third.req));
    expect(await late.json()).toEqual({ job_id: id3, state: "refused" });
  });

  it("repacks beside a rewrite under way, leaving its pack and the older ones alone", async () => {
    const started: JobRequest[] = [];
    const keys = await repository(9106, 9, started);
    const [first, second, pick] = keys;
    if (first === undefined || second === undefined || pick === undefined)
      throw new Error("packs");
    await inRepo(9106, async (c) => {
      // A rewrite between its starts (a root moved, its engine failed, its deadline passed): no
      // job runs, and its collect record stands until its swap or its drop.
      const collect = {
        pick,
        key: "r9106/1700000000999-out.pack",
        extras: [],
        older: [first, second],
      };
      PacksSql.setCollect(c.sql, collect);
      PacksSql.markWork(c.sql, "repack", 1);
      await JobsOps.repack(c);
      expect(started).toHaveLength(1);
      const { merge } = repackOf(started[0]);
      expect(merge.length).toBeGreaterThan(1);
      expect(merge.every((k) => keys.slice(3).includes(k))).toBe(true);

      // The record stands: what it stored is still good (ReclaimOps staleOf).
      expect(PacksSql.selectCollect(c.sql)).toEqual(collect);
    });
  });

  it("takes reports only under repo's pack-jobs claim, for jobs it started", async () => {
    const started: JobRequest[] = [];
    await repository(9103, 9, started);
    await inRepo(9103, (c) => JobsOps.repack(c));
    const req = started[0];
    if (req === undefined) throw new Error("no repack");
    expect(
      (await post(9103, req.job_id, report(9103, req), "construct")).status,
    ).toBe(403);
    const other = { ...report(9103, req), job_id: "nope" };
    expect((await post(9103, "nope", other)).status).toBe(404);
    expect(
      (await post(9103, req.job_id, { ...report(9103, req), repo: "r1" }))
        .status,
    ).toBe(400);
    // The consumer acks a refusal for good, and a body it can't route.
    const ends: string[] = [];
    await processBatch(env, batchOf([other, { job_id: "x" }], ends));
    expect(ends).toEqual(["ack", "ack"]);
  });

  it("marks nothing while the plan isn't due", async () => {
    const started: JobRequest[] = [];
    await repository(9104, 3, started);
    expect(await inRepo(9104, (c) => queued(c, "packs/repack"))).toBe(0);
  });

  it("plans over its own packs only: a fork's borrowed ones stay its parent's", async () => {
    const started: JobRequest[] = [];
    await repository(9105, 2, started);
    await inRepo(9105, async (c) => {
      c.storage.transactionSync(() => {
        for (let i = 0; i < 9; i++) {
          listPack(
            c.sql,
            {
              key: `r9100/${String(1700000000000 + i)}-lent${String(i)}.pack`,
              objects: 10,
              bytes: 1000,
              duplicates: 0,
              agent: "fork",
              cut: null,
              merged: null,
            },
            1,
          );
          JobsOps.noteInsert(c.sql, 1);
        }
      });
      // Eleven packs listed, two its own: nothing due, and a forced start plans nothing.
      expect(queued(c, "packs/repack")).toBe(0);
      PacksSql.markWork(c.sql, "repack", 2);
      await JobsOps.repack(c);
    });
    expect(started).toHaveLength(0);
  });
});
