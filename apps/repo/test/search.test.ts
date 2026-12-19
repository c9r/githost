// Code search in the Workers runtime (search/search-ops.ts, code-ops' search): a build marked by HEAD's
// branch moving, started as an "index" pack job on a fake engine, its report swapped into the
// manifest (compare-and-swap), superseded segments made garbage; and the search action reading the
// manifest, asking for a build when it's behind.
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type {
  IndexResult,
  JobRequest,
  SearchCodeRequest,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { readAction } from "../src/code/code-ops.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as SearchOps from "../src/search/search-ops.ts";
import * as SearchSql from "../src/search/search-sql.ts";
import { listPack } from "./fixtures/packs.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const oid = (n: number): string => n.toString(16).padStart(40, "0");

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

interface Engine {
  readonly started: JobRequest[];
  readonly searched: SearchCodeRequest[];
  /** What startJob does: undefined accepts, an Error throws. */
  start: Error | undefined;
}

/** A constructed repository with one pack, its engine's startJob and searchCode recorded. */
async function repository(repoId: number): Promise<Engine> {
  const engine: Engine = { started: [], searched: [], start: undefined };
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        startJob(req) {
          if (engine.start !== undefined) return Promise.reject(engine.start);
          engine.started.push(req);
          return Promise.resolve({ job_id: req.job_id, forgotten: [] });
        },
        searchCode(req) {
          engine.searched.push(req);
          if (req.q === "((")
            return Promise.reject(
              new HttpError({
                status: 422,
                type: "validation",
                message: "unbalanced",
              }),
            );
          return Promise.resolve({
            total_count: 1,
            incomplete_results: false,
            items: [
              {
                repo: "r" + String(repoId),
                path: "src/a.ts",
                sha: oid(77),
                language: "TypeScript",
                score: 1,
                matches: [{ line: 3, text: "parseCsv()", ranges: [[0, 8]] }],
              },
            ],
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
      name: "search" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  await inRepo(repoId, (c) => {
    c.storage.transactionSync(() => {
      listPack(
        c.sql,
        {
          key: `r${String(repoId)}/1-p.pack`,
          objects: 10,
          bytes: 1000,
          duplicates: 0,
          agent: "acme",
          cut: null,
          merged: null,
        },
        1,
      );
    });
  });
  return engine;
}

/** Move main to `to` (from `from`), as a push would, with the trigger applyRefs runs. */
function moveMain(
  c: Repo.Context,
  from: string,
  to: string,
  now: number,
): void {
  c.storage.transactionSync(() => {
    RefsSql.apply(
      c.sql,
      [{ name: "refs/heads/main", old: from, new: to }],
      {
        act: Acts.nobody,
        reason: "push",
        session: null,
      },
      now,
      false,
    );
    SearchOps.noteTip(c.sql, now);
  });
}

/** Make the index mark due now, as its scheduled time passing would. */
function dueNow(c: Repo.Context): void {
  PacksSql.setWork(c.sql, "index", Date.now() - 1);
}

function queued(c: Repo.Context, type: string): number {
  return c.sql.exec("SELECT 1 FROM actor_queue WHERE type = ?", type).toArray()
    .length;
}

function garbage(c: Repo.Context): string[] {
  return c.sql
    .exec<{ key: string }>(
      "SELECT key FROM pack_garbage WHERE key LIKE 'search/%' ORDER BY key",
    )
    .toArray()
    .map((r) => r.key);
}

/** Report an index job's result and swap it, as the consumer and packs/swap would. */
async function finish(
  c: Repo.Context,
  jobId: string,
  value: IndexResult,
): Promise<void> {
  c.storage.transactionSync(() => {
    PacksSql.reportJob(
      c.sql,
      jobId,
      JSON.stringify({ ok: true, kind: "index", value }),
    );
  });
  await JobsOps.swap(c, { type: "packs/swap", jobId });
}

const seg = (repoId: number, name: string, docs = 1) => ({
  key: `search/r${String(repoId)}/${name}.seg`,
  docs,
  bytes: 100,
});

function indexJob(req: JobRequest | undefined) {
  if (req === undefined || req.job.kind !== "index")
    throw new Error("no index build started");
  return { req, job: req.job };
}

describe("code search's index", () => {
  it("builds when HEAD's branch moves, swaps the report in, and makes superseded segments garbage", async () => {
    const engine = await repository(9301);
    await inRepo(9301, async (c) => {
      moveMain(c, ZERO_OID, oid(1), Date.now());
      // Marked once, a little later, however many pushes saw it.
      moveMain(c, oid(1), oid(2), Date.now());
      expect(queued(c, "packs/index")).toBe(1);
      const due = PacksSql.selectWork(c.sql, "index") ?? 0;
      expect(due).toBeGreaterThan(Date.now());
      // Not due yet: nothing starts.
      await SearchOps.index(c);
      expect(engine.started).toHaveLength(0);
      dueNow(c);
      await SearchOps.index(c);
    });
    const first = indexJob(engine.started[0]);
    expect(first.job).toMatchObject({
      kind: "index",
      target: oid(2),
      base: null,
      segments: [],
    });
    expect(first.job.prefix.startsWith("search/r9301/")).toBe(true);
    expect(first.req.scope.keys).toEqual(["r9301/1-p.pack"]);
    await inRepo(9301, async (c) => {
      expect(PacksSql.selectWork(c.sql, "index")).toBeUndefined();
      // One pack job at a time: a repack or another build waits for it.
      expect(PacksSql.selectJobRunning(c.sql)).toBe(true);
      await finish(c, first.req.job_id, {
        indexed: oid(2),
        segments: [seg(9301, "a")],
        drop: [],
        stats: {},
      });
      expect(PacksSql.selectJob(c.sql, first.req.job_id)?.state).toBe(
        "swapped",
      );
      expect(SearchSql.select(c.sql)).toMatchObject({
        indexed: oid(2),
        segments: [seg(9301, "a")],
      });
      // The next build goes from it, and drops what it merged.
      moveMain(c, oid(2), oid(3), Date.now());
      dueNow(c);
      await SearchOps.index(c);
    });
    const second = indexJob(engine.started[1]);
    expect(second.job).toMatchObject({
      target: oid(3),
      base: oid(2),
      segments: [seg(9301, "a")],
    });
    await inRepo(9301, async (c) => {
      await finish(c, second.req.job_id, {
        indexed: oid(3),
        segments: [seg(9301, "b", 2)],
        // Another repository's key is never this one's to collect.
        drop: [seg(9301, "a").key, "search/r1/x.seg"],
        stats: {},
      });
      expect(SearchSql.select(c.sql).segments).toEqual([seg(9301, "b", 2)]);
      expect(garbage(c)).toEqual([seg(9301, "a").key]);
      // Current: nothing marked.
      expect(PacksSql.selectWork(c.sql, "index")).toBeUndefined();
    });
  });

  it("takes an index job's report over POST /packs/jobs/:id, as the pack-jobs consumer sends it", async () => {
    const engine = await repository(9307);
    await inRepo(9307, async (c) => {
      moveMain(c, ZERO_OID, oid(1), Date.now());
      dueNow(c);
      await SearchOps.index(c);
    });
    const { req } = indexJob(engine.started[0]);
    const token = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
    });
    const value: IndexResult = {
      indexed: oid(1),
      segments: [seg(9307, "a")],
      drop: [],
      stats: {},
    };
    const r = await stub(9307).fetch(`https://repo/packs/jobs/${req.job_id}`, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repo: "r9307",
        job_id: req.job_id,
        kind: "index",
        result: { ok: true, kind: "index", value },
      }),
    });
    expect(r.status).toBe(200);
    await inRepo(9307, (c) => {
      expect(PacksSql.selectJob(c.sql, req.job_id)?.state).toBe("reported");
    });
  });

  it("drops a build whose base moved, and marks the next when the branch moved on", async () => {
    const engine = await repository(9302);
    await inRepo(9302, async (c) => {
      moveMain(c, ZERO_OID, oid(1), Date.now());
      dueNow(c);
      await SearchOps.index(c);
      const { req } = indexJob(engine.started[0]);
      // Meanwhile another build swapped in (a race the CAS settles) and the branch moved.
      SearchSql.swap(
        c.sql,
        null,
        { indexed: oid(1), segments: [seg(9302, "x")], stats: {} },
        Date.now(),
      );
      moveMain(c, oid(1), oid(2), Date.now());
      PacksSql.clearWork(c.sql, "index");
      await finish(c, req.job_id, {
        indexed: oid(1),
        segments: [seg(9302, "x"), seg(9302, "fresh")],
        drop: [],
        stats: {},
      });
      expect(PacksSql.selectJob(c.sql, req.job_id)?.state).toBe("refused");
      expect(SearchSql.select(c.sql).segments).toEqual([seg(9302, "x")]);
      // Only what the dropped build added is garbage; the manifest's own stays.
      expect(garbage(c)).toEqual([seg(9302, "fresh").key]);
      expect(PacksSql.selectWork(c.sql, "index")).toBeDefined();
    });
  });

  it("waits for a running pack job, retries a busy engine later, and records a failed start", async () => {
    const engine = await repository(9303);
    await inRepo(9303, async (c) => {
      moveMain(c, ZERO_OID, oid(1), Date.now());
      // A repack runs: the build waits, its mark kept.
      c.storage.transactionSync(() =>
        PacksSql.insertJob(c.sql, {
          jobId: "repack-1",
          kind: "repack",
          inputs: [],
          outputKey: "r9303/2-q.pack",
          startedAt: 1,
          deadline: 1,
        }),
      );
      dueNow(c);
      await SearchOps.index(c);
      expect(engine.started).toHaveLength(0);
      expect(PacksSql.selectWork(c.sql, "index")).toBeDefined();
      // Its end (a deadline refusal here) sends the build again.
      // The drain took the one this step ran for.
      c.sql.exec("DELETE FROM actor_queue WHERE type = 'packs/index'");
      await JobsOps.swap(c, { type: "packs/swap", jobId: "repack-1" });
      expect(queued(c, "packs/index")).toBe(1);
      await SearchOps.index(c);
      expect(engine.started).toHaveLength(1);
      // The engine was building already: its report says so, and the build goes again a minute on.
      const { req } = indexJob(engine.started[0]);
      c.storage.transactionSync(() => {
        PacksSql.reportJob(
          c.sql,
          req.job_id,
          JSON.stringify({ ok: false, error: "indexing" }),
        );
      });
      const t = Date.now();
      await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
      expect(PacksSql.selectJob(c.sql, req.job_id)?.state).toBe("refused");
      const due = PacksSql.selectWork(c.sql, "index") ?? 0;
      expect(due).toBeGreaterThanOrEqual(t + SearchOps.BUSY_RETRY_MS);
      expect(due).toBeLessThan(t + SearchOps.RETRY_MS);
      // A start that fails ends its job refused, retried later, never thrown.
      engine.start = new Error("engine down");
      dueNow(c);
      await SearchOps.index(c);
      expect(PacksSql.selectJobRunning(c.sql)).toBe(false);
      expect(PacksSql.selectWork(c.sql, "index") ?? 0).toBeGreaterThanOrEqual(
        Date.now() + SearchOps.RETRY_MS - 1000,
      );
    });
  });
});

describe("the search action", () => {
  const call = (c: Repo.Context) => ({
    context: c,
    forId: null,
    repo: { owner: "acme", name: "search" },
    pull: null,
  });

  it("searches the index's segments, says when it's behind, and asks for a build once", async () => {
    const engine = await repository(9304);
    await inRepo(9304, async (c) => {
      // Nothing indexed: no engine call, behind, a build asked for.
      c.storage.transactionSync(() => {
        RefsSql.apply(
          c.sql,
          [{ name: "refs/heads/main", old: ZERO_OID, new: oid(5) }],
          {
            act: Acts.nobody,
            reason: "push",
            session: null,
          },
          Date.now(),
          false,
        );
      });
      const none = await readAction(call(c), "search", { q: "parseCsv" });
      expect(none).toEqual({
        ok: true,
        value: {
          total_count: 0,
          incomplete_results: true,
          items: [],
          indexed: null,
          behind: true,
        },
      });
      expect(engine.searched).toHaveLength(0);
      expect(queued(c, "packs/index")).toBe(1);
      // Asked again soon: not marked again.
      PacksSql.clearWork(c.sql, "index");
      await readAction(call(c), "search", { q: "parseCsv" });
      expect(PacksSql.selectWork(c.sql, "index")).toBeUndefined();

      SearchSql.swap(
        c.sql,
        null,
        { indexed: oid(5), segments: [seg(9304, "a")], stats: {} },
        Date.now(),
      );
      const found = await readAction(call(c), "search", {
        q: "parseCsv",
        page: 2,
        per_page: 10,
      });
      expect(found).toMatchObject({
        ok: true,
        value: {
          total_count: 1,
          incomplete_results: false,
          indexed: oid(5),
          behind: false,
        },
      });
      expect(engine.searched[0]).toMatchObject({
        commit: oid(5),
        segments: [seg(9304, "a").key],
        q: "parseCsv",
        page: 2,
        per_page: 10,
      });
    });
  });

  it("answers fork:only with nothing, and no engine call, where the repository isn't a fork", async () => {
    const engine = await repository(9306);
    await inRepo(9306, async (c) => {
      SearchSql.swap(
        c.sql,
        null,
        { indexed: oid(5), segments: [seg(9306, "a")], stats: {} },
        Date.now(),
      );
      const params = { q: "parseCsv", fork: "only" };
      for (const action of ["search", "searchCommits"] as const)
        expect(await readAction(call(c), action, params)).toMatchObject({
          ok: true,
          value: { total_count: 0, incomplete_results: false, items: [] },
        });
      expect(engine.searched).toHaveLength(0);
      const fork = { ...c, entity: { ...c.entity, parentId: 1 } };
      expect(await readAction(call(fork), "search", params)).toMatchObject({
        ok: true,
        value: { total_count: 1 },
      });
      expect(
        await readAction(call(c), "search", { q: "x", fork: "no" }),
      ).toMatchObject({ ok: false, status: 422 });
    });
  });

  it("refuses what it can't search: no words, past the first 1,000, and what the engine can't read", async () => {
    await repository(9305);
    await inRepo(9305, async (c) => {
      SearchSql.swap(
        c.sql,
        null,
        { indexed: oid(5), segments: [seg(9305, "a")], stats: {} },
        Date.now(),
      );
      for (const [params, status] of [
        [{ q: "  " }, 422],
        [{ q: 5 }, 400],
        [{ q: "a".repeat(257) }, 422],
        [{ q: "x", page: 11, per_page: 100 }, 422],
        [{ q: "((" }, 422],
      ] as const) {
        const r = await readAction(call(c), "search", params);
        expect(r, JSON.stringify(params)).toMatchObject({ ok: false, status });
      }
    });
  });
});
