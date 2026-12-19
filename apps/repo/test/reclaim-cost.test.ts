// Reclaim's cost in rows, on a repository shaped like githost/githost: thousands of roots (refs,
// kept tips, pulls) and a push every 25 s all day, a third of them forced. A fake engine finishes
// each job 20 s after it starts. A simulated hour of pack maintenance is driven step by step, and
// every SQL statement reclaim's start and swap run is counted (cursor rowsRead and rowsWritten), so
// the rows per job and per hour are measured, not estimated (projects/platform/notebooks/
// pack-upkeep.md in the program repository has the numbers before and after).
//
// What has to hold: a job's rows written don't grow with the roots (no copy from scratch), a rewrite
// refused because a root moved isn't started again at once, and an hour of it stays within a fixed
// number of jobs and rows however many roots the repository has.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub, SqlStorage } from "@cloudflare/workers-types";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { JobRequest, PackJobReport } from "@githost/engine/contract";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { listPack } from "./fixtures/packs.ts";
import { noEngine, attest, rootsRead } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

/** githost/githost's shape (agent-programs' read of githost.ai, 2026-12-17): about 4,500 roots. */
const SHAPE = { refs: 800, kept: 2_000, pulls: 900, bases: 100 };
const PUSH_EVERY_S = 25;
const JOB_S = 20;
const TICK_S = 5;
const HOUR_S = 3_600;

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

/** An object id from a number: distinct per number. */
const oid = (n: number): string => n.toString(16).padStart(40, "0");

/** Rows read and written, summed over every statement run through `counted`. */
type Rows = { read: number; written: number };

function counting(sql: SqlStorage): { sql: SqlStorage; take(): Rows } {
  const cursors: { readonly rowsRead: number; readonly rowsWritten: number }[] =
    [];
  const counted = new Proxy(sql, {
    get(target, key, receiver) {
      if (key !== "exec") return Reflect.get(target, key, receiver) as unknown;
      return (query: string, ...bindings: unknown[]) => {
        const cursor = target.exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      };
    },
  });
  return {
    sql: counted,
    take() {
      const rows = cursors.reduce(
        (n, c) => ({
          read: n.read + c.rowsRead,
          written: n.written + c.rowsWritten,
        }),
        { read: 0, written: 0 },
      );
      cursors.length = 0;
      return rows;
    },
  };
}

async function construct(repoId: number, started: JobRequest[]): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        async putRoots(_granted, _key, roots) {
          await new Response(roots).arrayBuffer();
        },
        async startJob(req) {
          started.push(req);
          await attest(req);
          return { job_id: req.job_id, forgotten: [] };
        },
      },
    };
  });
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + seal,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name: "cost" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
}

async function report(repoId: number, body: PackJobReport): Promise<void> {
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
  });
  const res = await stub(repoId).fetch(
    `https://repo/packs/jobs/${body.job_id}`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  expect(res.status).toBe(200);
}

/** One measured job: its kind, how it ended, and the rows its start and its swap cost. */
type Measured = {
  /** When it started and when it was swapped, in ms. */
  at: number;
  swappedAt: number;
  kind: string;
  ended: string;
  start: Rows;
  swap: Rows;
};

type Hour = {
  roots: number;
  pushes: number;
  /** What the pushes' own statements read and wrote, summed, and of the writes the roots log's rows. */
  push: Rows & { logged: number };
  jobs: Measured[];
  written: number;
  read: number;
};

/**
 * A simulated hour of githost/githost: the roots of `shape`, a push every PUSH_EVERY_S (every third
 * forced, leaving a kept tip and a pack whose superseded objects a scan finds only kept roots
 * reach), and reclaim driven as its messages fall due, each job swapped JOB_S after its start.
 */
async function hour(repoId: number, shape: typeof SHAPE): Promise<Hour> {
  const started: JobRequest[] = [];
  const t0 = Date.now();
  await construct(repoId, started);
  let next = 1;
  const fresh = (): string => oid(repoId * 1_000_000 + next++);
  const branches: string[] = [];
  await inRepo(repoId, (c) => {
    c.storage.transactionSync(() => {
      for (let i = 0; i < 20; i++)
        listPack(
          c.sql,
          {
            key: `r${String(repoId)}/${String(t0 + i)}-p${String(i)}.pack`,
            objects: 100,
            bytes: 100_000,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
          },
          t0,
        );
      for (let i = 0; i < shape.refs; i++) {
        const o = fresh();
        branches.push(o);
        c.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
          `refs/heads/b${String(i)}`,
          o,
        );
      }
      for (let i = 0; i < shape.kept; i++)
        c.sql.exec(
          "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (?, ?, ?, NULL, ?)",
          i + 1,
          `refs/heads/gone${String(i)}`,
          fresh(),
          t0,
        );
      const bases = Array.from({ length: shape.bases }, fresh);
      for (let i = 0; i < shape.pulls; i++)
        c.sql.exec(
          "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, merged_oid, act) VALUES (?, ?, ?, ?, 'main', ?, ?, 0)",
          i + 1,
          `b${String(i)}`,
          i < shape.refs ? branches[i] : fresh(),
          repoId,
          bases[i % shape.bases],
          i % 4 === 0 ? null : fresh(),
        );
    });
  });
  const roots = await inRepo(repoId, (c) =>
    ReclaimOps.ROOT_QUERIES.reduce(
      (n, q) => n + c.sql.exec(`SELECT oid FROM (${q})`).toArray().length,
      0,
    ),
  );

  vi.useFakeTimers({ toFake: ["Date"] });
  const measured: Measured[] = [];
  let pushes = 0;
  const push = { read: 0, written: 0, logged: 0 };
  let keptSeq = shape.kept;
  // When pushes land: a seeded Poisson stream, one every PUSH_EVERY_S on average, so they fall
  // anywhere in a job's run as they do on githost.ai.
  let seed = 0x9e3779b9;
  const random = (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4_294_967_296;
  };
  const arrivals: number[] = [];
  for (let t = 0; t < HOUR_S; t += -Math.log(1 - random()) * PUSH_EVERY_S)
    arrivals.push(t);
  let running: { req: JobRequest; at: number; start: Rows } | undefined;
  try {
    for (let s = 0; s < HOUR_S; s += TICK_S) {
      const now = t0 + s * 1000;
      vi.setSystemTime(now);
      // A push: a branch moves (and its pull's head with it), and its pack is listed.
      while (arrivals.length > 0 && (arrivals[0] ?? 0) < s + TICK_S) {
        arrivals.shift();
        const forced = pushes % 3 === 2;
        const b = pushes % shape.refs;
        pushes++;
        await inRepo(repoId, (ctx) => {
          const meter = counting(ctx.sql);
          const c = { ...ctx, sql: meter.sql };
          const log = (): number =>
            ctx.sql
              .exec<{ n: number }>(
                "SELECT COUNT(*) AS n FROM pack_roots_changed",
              )
              .one().n;
          const logBefore = log();
          c.storage.transactionSync(() => {
            const to = fresh();
            const from = branches[b] ?? "";
            branches[b] = to;
            c.sql.exec(
              "UPDATE refs SET oid = ? WHERE name = ?",
              to,
              `refs/heads/b${String(b)}`,
            );
            c.sql.exec(
              "UPDATE pulls SET head_oid = ? WHERE head_repo_id = ? AND head_ref = ?",
              to,
              repoId,
              `b${String(b)}`,
            );
            listPack(
              c.sql,
              {
                key: `r${String(repoId)}/${String(now)}-${forced ? "forced" : "push"}${String(pushes)}.pack`,
                objects: 5,
                bytes: 5_000,
                duplicates: 0,
                agent: "acme",
                cut: null,
                merged: null,
              },
              now,
            );
            if (forced) {
              c.sql.exec(
                "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (?, ?, ?, NULL, ?)",
                ++keptSeq,
                `refs/heads/b${String(b)}`,
                from,
                now,
              );
              ReclaimOps.noteHidden(c.sql, { kept: true, moved: false }, now);
              ReclaimOps.noteReclaim(c.sql, now);
            }
            // No repack in this hour: it shares the job slot, and isn't what's measured.
            PacksSql.clearWork(c.sql, "repack");
            c.sql.exec("DELETE FROM actor_queue WHERE type = 'packs/repack'");
          });
          const rows = meter.take();
          push.read += rows.read;
          push.written += rows.written;
          push.logged += log() - logBefore;
        });
      }
      // The running job's report, JOB_S after its start, and its swap.
      if (running !== undefined && now >= running.at + JOB_S * 1000) {
        const { req, start, at: running0 } = running;
        running = undefined;
        const listed = await inRepo(repoId, (c) => PacksSql.select(c.sql));
        const result: PackJobReport["result"] =
          req.job.kind === "scan"
            ? {
                ok: true,
                kind: "scan",
                value: {
                  packs: listed.map((p) => {
                    const old = p.key.includes("-forced");
                    return {
                      key: p.key,
                      bytes: p.bytes,
                      live: old ? p.bytes - 1_000 : p.bytes,
                      unreachable: old ? 1_000 : 0,
                      duplicates: 0,
                    };
                  }),
                  reachable: roots,
                  missing: 0,
                  ...(req.job.reach === undefined
                    ? {}
                    : { reach: req.job.reach }),
                },
              }
            : req.job.kind === "rewrite"
              ? {
                  ok: true,
                  kind: "rewrite",
                  value: {
                    key: req.job.key,
                    objects: 4,
                    bytes: 4_000,
                    deduplicated: 0,
                    kept: null,
                    extras: [],
                  },
                }
              : (() => {
                  throw new Error("unexpected job " + req.job.kind);
                })();
        await report(repoId, {
          repo: "r" + String(repoId),
          job_id: req.job_id,
          kind: req.job.kind,
          ...rootsRead(req.job_id),
          result,
        });
        await inRepo(repoId, async (c) => {
          const meter = counting(c.sql);
          await JobsOps.swap(
            { ...c, sql: meter.sql },
            { type: "packs/swap", jobId: req.job_id },
          );
          const swap = meter.take();
          measured.push({
            at: running0,
            swappedAt: now,
            kind: req.job.kind,
            ended: PacksSql.selectJob(c.sql, req.job_id)?.state ?? "?",
            start,
            swap,
          });
        });
      }
      // Reclaim's message, once it's due and the slot is free.
      if (running === undefined) {
        const before = started.length;
        const start = await inRepo(repoId, async (c) => {
          const due = PacksSql.selectWork(c.sql, "reclaim");
          if (
            due === undefined ||
            due > now ||
            PacksSql.selectJobRunning(c.sql)
          )
            return undefined;
          const meter = counting(c.sql);
          await ReclaimOps.reclaim({ ...c, sql: meter.sql });
          return meter.take();
        });
        const req = started[before];
        if (start !== undefined && req !== undefined)
          running = { req, at: now, start };
      }
    }
  } finally {
    vi.useRealTimers();
  }
  const sum = (f: (j: Measured) => number): number =>
    measured.reduce((n, j) => n + f(j), 0);
  return {
    roots,
    pushes,
    push,
    jobs: measured,
    written: sum((j) => j.start.written + j.swap.written),
    read: sum((j) => j.start.read + j.swap.read),
  };
}

/** What an hour comes to: its first job apart (it fills an empty table, once), and the rest. */
function summary(
  name: string,
  h: Hour,
): {
  readonly first: number;
  readonly maxWritten: number;
  readonly writtenPerHour: number;
  readonly readPerHour: number;
  readonly perJob: Record<
    string,
    { jobs: number; written: number; read: number }
  >;
} {
  const [head, ...rest] = h.jobs;
  const total = (j: Measured): Rows => ({
    read: j.start.read + j.swap.read,
    written: j.start.written + j.swap.written,
  });
  const byKind = new Map<string, Measured[]>();
  for (const j of rest) {
    const k = `${j.kind}/${j.ended}`;
    byKind.set(k, [...(byKind.get(k) ?? []), j]);
  }
  const perJob = Object.fromEntries(
    [...byKind].map(([k, js]) => [
      k,
      {
        jobs: js.length,
        written: Math.round(
          js.reduce((n, j) => n + total(j).written, 0) / js.length,
        ),
        read: Math.round(js.reduce((n, j) => n + total(j).read, 0) / js.length),
      },
    ]),
  );
  const out = {
    first: head === undefined ? 0 : total(head).written,
    maxWritten: Math.max(0, ...rest.map((j) => total(j).written)),
    writtenPerHour: rest.reduce((n, j) => n + total(j).written, 0),
    readPerHour: rest.reduce((n, j) => n + total(j).read, 0),
    perJob,
  };
  console.log(
    "RECLAIM-COST " +
      JSON.stringify({
        name,
        roots: h.roots,
        pushes: h.pushes,
        perPush: {
          read: Math.round(h.push.read / h.pushes),
          written: Math.round(h.push.written / h.pushes),
          logged: Math.round((h.push.logged / h.pushes) * 10) / 10,
        },
        jobs: h.jobs.length,
        ...out,
      }),
  );
  return out;
}

describe("reclaim's cost on a busy repository", () => {
  let small: Hour;
  let large: Hour;
  beforeAll(async () => {
    small = await hour(9701, { refs: 200, kept: 500, pulls: 225, bases: 25 });
    large = await hour(9702, SHAPE);
  }, 600_000);
  afterAll(() => {
    vi.useRealTimers();
  });

  it("writes per job what changed, not every root: the same with four times the roots", () => {
    const s = summary("quarter", small);
    const l = summary("githost", large);
    expect(large.roots).toBeGreaterThan(5_000);
    // Each job past the first: a few dozen rows for a rewrite, its pack rows for a scan's swap.
    for (const key of ["rewrite/swapped", "rewrite/refused"]) {
      expect(l.perJob[key]?.written ?? 0, key).toBeLessThan(100);
      expect(l.perJob[key]?.written ?? 0, key).toBeLessThan(
        (s.perJob[key]?.written ?? 0) + 20,
      );
    }
    expect(l.maxWritten).toBeLessThan(1_000);
    // An hour of it: under 20,000 rows on githost/githost's shape (before: about 700,000).
    expect(l.writtenPerHour).toBeLessThan(20_000);
    // The empty table, filled once.
    expect(l.first).toBeLessThan(3 * large.roots);
  });

  it("collects a rewrite a root moved under a minute on, not at once", () => {
    const refused = large.jobs.filter((j) => j.ended === "refused");
    expect(refused.length).toBeGreaterThan(0);
    // The next job waits the minute, unless it's a scan a forced push made due on its own cadence
    // (noteHidden: at most one every RECLAIM_STRAY_MS).
    for (const [i, j] of large.jobs.entries()) {
      const after = large.jobs[i + 1];
      if (j.ended !== "refused" || after === undefined || after.kind === "scan")
        continue;
      expect(after.at - j.swappedAt).toBeGreaterThanOrEqual(
        ReclaimOps.RECLAIM_COLLECT_MS,
      );
    }
    // An hour holds at most one collect a minute, whatever the push rate.
    expect(refused.length).toBeLessThanOrEqual(
      HOUR_S / (ReclaimOps.RECLAIM_COLLECT_MS / 1000),
    );
  });
});
