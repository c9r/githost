// A clone's cover in the Workers runtime (packs/cover-ops.ts; program design/clone-cover.md,
// design/cover-base.md): a full clone of a repository whose live packs can't be streamed asks for a
// base of the default branch, which no clone waits for, then a rest beyond it, which clones wait for
// on the line stream, and streams both with the packs listed since. A rest is dropped once a pack it
// was built from leaves the list or any ref moves away from what it holds; a base only once its own
// ref moves away.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import {
  type CodeActions,
  type ConcatRequest,
  JOB_LOST,
  type JobRequest,
  type PackJobReport,
  type TailRequest,
} from "@githost/engine/contract";
import type { Principal } from "@githost/lib/claims";
import type { EnginePort } from "../src/packs/engine-port.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import { frame } from "../src/packs/packs-client.ts";
import * as CoverOps from "../src/packs/cover-ops.ts";
import * as CoverSql from "../src/packs/cover-sql.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import type { FetchHead } from "../src/packs/packs.ts";
import { HttpError } from "@githost/lib/http-error";
import type { CoverFollow } from "../src/git/git.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { listPack, type Listed } from "./fixtures/packs.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const BASE = "1".repeat(40);
const MAIN = "2".repeat(40);
const NEXT = "3".repeat(40);
const LINES = "application/x-githost-lines";

const OWNER: Principal = {
  kind: "user",
  id: 11,
  login: "acme",
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
};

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

function pack(
  repoId: number,
  n: number,
  cut: PacksSql.Cut | null,
  duplicates = 0,
): Listed {
  return {
    key: `r${String(repoId)}/170000000000${String(n)}-p${String(n)}.pack`,
    objects: 10 * n,
    bytes: 1000 * n,
    duplicates,
    agent: "acme",
    cut,
    merged: null,
  };
}

/**
 * A private repository whose packs a clone can't stream as they are (one overlaps), its engine's
 * cover starts recorded in `started`.
 */
async function messy(repoId: number, started: JobRequest[]): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        ...noEngine,
        code<T>(
          _granted: unknown,
          action: string,
          params: Record<string, unknown>,
        ) {
          const r = reaches.get(repoId);
          if (action !== "reach" || r === undefined)
            return Promise.reject(
              new Error("unexpected engine call: " + action),
            );
          r.asked.push(String(params["oid"]));
          const answer: Engine.Answer<CodeActions["reach"]["answer"]> =
            r.known === "error"
              ? { ok: false, status: 422, message: "past compare's caps" }
              : {
                  ok: true,
                  value: { kind: "commit", known: r.known, forward: null },
                };
          // The fake's answer is the engine's JSON for reach, which the caller types (as the port's).
          return Promise.resolve(answer as Engine.Answer<T>);
        },
        putRoots: () => Promise.resolve(),
        startJob(req) {
          started.push(req);
          return Promise.resolve({ job_id: req.job_id, forgotten: [] });
        },
      },
    };
  });
  const name = "messy" + String(repoId);
  await addRepo(env.directory, { ownerId: 11, owner: "acme", repoId, name });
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
      name,
      visibility: "private",
    }),
  });
  expect(made.status).toBe(201);
  await inRepo(repoId, (context) => {
    const { sql } = context;
    sql.exec(
      "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL), ('refs/heads/base', ?, NULL)",
      MAIN,
      BASE,
    );
    listPack(sql, pack(repoId, 1, { bottom: [], heads: [BASE] }), 1);
    listPack(sql, pack(repoId, 2, null, 4), 1);
  });
}

async function gitClaim(): Promise<string> {
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: OWNER,
  });
  return testSeal({
    iss: "git",
    key: TEST_KEYS.gitPrivate,
    sub: { kind: "service", purpose: "fetch", on: seal },
  });
}

function cloneHead(repoId: number, wants = [MAIN, BASE]): FetchHead {
  return {
    repo: { owner: "acme", name: "messy" + String(repoId) },
    protocol: 2,
    wants,
    haves: [],
    shallow: [],
    deepen: null,
    deepenSince: null,
    deepenNot: [],
    filter: null,
    done: true,
    caps: ["ofs-delta"],
  };
}

/** RepoDomain's /git/fetch, as RepoService asks it: lines when `lines`. */
async function fetchPlan(
  repoId: number,
  head: FetchHead,
  lines: boolean,
): Promise<Response> {
  return stub(repoId).fetch("https://repo/git/fetch", {
    method: "POST",
    headers: {
      authorization: "Bearer " + (await gitClaim()),
      "content-type": "application/json",
      ...(lines ? { accept: LINES } : {}),
    },
    body: JSON.stringify(head),
  });
}

/** Lines of NDJSON, read one at a time as they come. */
function lineReader(res: Response): () => Promise<unknown> {
  if (res.body === null) throw new Error("no body");
  const reader =
    res.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const decoder = new TextDecoder();
  let buffered = "";
  return async () => {
    for (;;) {
      const at = buffered.indexOf("\n");
      if (at >= 0) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        return JSON.parse(line) as unknown;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error("the lines ended: " + buffered);
      buffered += decoder.decode(value, { stream: true });
    }
  };
}

/**
 * The engine's report of cover job `jobId`, through RepoDomain's report route (POST /packs/jobs/:id,
 * whose parse is what production's reports pass), then its swap.
 */
async function finish(
  repoId: number,
  jobId: string,
  result: PackJobReport["result"],
): Promise<void> {
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
  });
  const res = await stub(repoId).fetch(`https://repo/packs/jobs/${jobId}`, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repo: "r" + String(repoId),
      job_id: jobId,
      kind: "cover",
      result,
    }),
  });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  await inRepo(repoId, (context) => {
    CoverOps.swap(context, { type: "packs/cover-swap", jobId });
  });
}

const NEGOTIATED = {
  acks: [],
  ready: true,
  shallowInfo: { shallow: [], unshallow: [] },
};

/** Cover job `jobId`, reported built: `objects` in it, `bytes` long. */
async function built(
  repoId: number,
  jobId: string,
  objects: number,
  bytes: number,
): Promise<CoverSql.Cover> {
  const asked = await inRepo(repoId, (c) =>
    CoverSql.selectCoverByJob(c.sql, jobId),
  );
  const key = asked?.key ?? "";
  // A whole cover is built as a flight: its report says its parts.
  await finish(repoId, jobId, {
    ok: true,
    kind: "cover",
    value:
      asked?.flightSize == null
        ? { key, objects, bytes }
        : {
            key,
            objects,
            bytes,
            parted: { prefix: key, parts: 1, total: bytes },
          },
  });
  const cover = await inRepo(repoId, (c) =>
    CoverSql.selectCoverByJob(c.sql, jobId),
  );
  if (cover?.state !== "ready") throw new Error("not ready: " + jobId);
  return cover;
}

/** A clone's ask, by `ask` itself. */
async function asked(repoId: number): Promise<CoverOps.Asked> {
  const a = await inRepo(repoId, (c) => CoverOps.ask(c, Date.now(), []));
  if (a === undefined) throw new Error("nothing asked for");
  return a;
}

/**
 * The first clone's ask, a whole cover built as a flight (30 objects, 3000 bytes), then the base it
 * asks for once ready: the base's job.
 */
async function wholeThenBase(repoId: number): Promise<string> {
  const w = await asked(repoId);
  expect(w.waits).toBe(true);
  expect(w.flight).toBeDefined();
  await built(repoId, w.jobId, 30, 3000);
  const b = await inRepo(repoId, (c) =>
    CoverSql.selectCoverBuilding(c.sql, "base"),
  );
  if (b === undefined)
    throw new Error("no base asked for after the whole cover");
  return b.jobId;
}

/** A ready base of main (20 objects, 2000 bytes), then a ready rest beside it (5, 150). */
async function baseAndRest(
  repoId: number,
): Promise<{ base: CoverSql.Cover; rest: CoverSql.Cover }> {
  const base = await built(repoId, await wholeThenBase(repoId), 20, 2000);
  const r = await asked(repoId);
  expect(r.waits).toBe(true);
  expect(r.flight).toBeUndefined();
  const rest = await built(repoId, r.jobId, 5, 150);
  return { base, rest };
}

/** The cover `jobId` as if started an hour ago. */
function aged(c: Repo.Context, jobId: string): void {
  c.sql.exec(
    "UPDATE pack_covers SET started_at = started_at - 3600000 WHERE job_id = ?",
    jobId,
  );
}

/** The base `jobId` as if built when main was behind where it is now (a fast-forward since). */
function mainMoved(c: Repo.Context, jobId: string): void {
  c.sql.exec("UPDATE pack_covers SET tip = ? WHERE job_id = ?", BASE, jobId);
}

/** The ref_log row of a forced update of `ref`. */
function forced(c: Repo.Context, ref: string): void {
  c.sql.exec(
    "INSERT INTO ref_log (ref, old, new, at, replaced, act) VALUES (?, ?, ?, 3, 1, 0)",
    ref,
    BASE,
    NEXT,
  );
}

/** The engine's `reach` answers by repository: `known` for every tip asked, or the call failing. */
const reaches = new Map<
  number,
  { readonly known: boolean | "error"; readonly asked: string[] }
>();

/**
 * Repository `repoId`'s engine answers `reach` with `known` for every tip asked about (or fails),
 * each tip pushed to `asked`: messy's engine reads it (its ports are fixed once it's constructed).
 */
function reaching(
  repoId: number,
  known: boolean | "error",
  asked: string[],
): void {
  reaches.set(repoId, { known, asked });
}

/** A merge queue ref's row moving away from BASE: a tip never kept, so every cover answers to it. */
function queued(c: Repo.Context, n = 1): void {
  c.sql.exec(
    "INSERT INTO ref_log (ref, old, new, at, replaced, act) VALUES (?, ?, ?, 3, 0, 0)",
    `refs/heads/gh-readonly-queue/main/pr-${String(n)}`,
    BASE,
    NEXT,
  );
}

/** Ref `ref` deleted from `old`: its refs row goes, and the ref_log says so. */
function deleted(c: Repo.Context, ref: string, old: string): void {
  c.sql.exec("DELETE FROM refs WHERE name = ?", ref);
  c.sql.exec(
    "INSERT INTO ref_log (ref, old, new, at, replaced, act) VALUES (?, ?, ?, 3, 1, 0)",
    ref,
    old,
    "0".repeat(40),
  );
}

describe("a clone's cover", () => {
  it("builds a whole cover as a flight that the first clone follows, then a base, then a rest beyond it that clones wait for and stream beside it", async () => {
    const started: JobRequest[] = [];
    await messy(951, started);
    // No base: a whole cover, built as a flight, which this clone follows as it's written.
    const first = lineReader(await fetchPlan(951, cloneHead(951), true));
    const whole = await inRepo(951, (c) =>
      CoverSql.selectCoverBuilding(c.sql, "rest"),
    );
    if (whole === undefined) throw new Error("no whole cover asked for");
    expect(whole).toMatchObject({ kind: "rest", baseId: null, reheaded: true });
    expect(whole.key).toMatch(/^r951\/cover-\d+-[0-9a-f-]+$/);
    expect(whole.flightSize).toBe(8 << 20);
    const waited = (await first()) as {
      wait: { stream: unknown; follow: CoverFollow };
    };
    expect(waited.wait.stream).toEqual(NEGOTIATED);
    const { follow } = waited.wait;
    expect(follow.prefix).toBe(whole.key);
    expect(follow.plan).toEqual({
      hash: follow.plan.hash,
      part0: 1 << 20,
      size: 8 << 20,
      count: 32,
    });
    expect(follow.plan.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(follow.head).toMatchObject({ follow: true, deepenNot: [] });
    expect(typeof follow.head.grant).toBe("string");
    await expect(
      CoverOps.flightPlan({ prefix: whole.key, size: 8 << 20 }),
    ).resolves.toEqual(follow.plan);
    await inRepo(951, (c) =>
      CoverOps.start(c, { type: "packs/cover", jobId: whole.jobId }),
    );
    await built(951, whole.jobId, 30, 3000);
    expect(
      await inRepo(951, (c) => CoverSql.selectCoverByJob(c.sql, whole.jobId)),
    ).toMatchObject({ state: "ready", parts: 1 });
    // Ready, it asks for the base.
    const base = await inRepo(951, (c) =>
      CoverSql.selectCoverBuilding(c.sql, "base"),
    );
    if (base === undefined) throw new Error("no base asked for");
    expect(base).toMatchObject({
      kind: "base",
      ref: "refs/heads/main",
      tip: MAIN,
      baseId: null,
    });
    expect(base.key).toMatch(/^r951\/cover-\d+-[0-9a-f-]+\.pack$/);
    expect(
      await inRepo(951, (c) => CoverSql.selectCoverHeads(c.sql, base.id)),
    ).toEqual([MAIN]);
    await inRepo(951, (c) =>
      CoverOps.start(c, { type: "packs/cover", jobId: base.jobId }),
    );
    const withoutRoots = (j: JobRequest["job"] | undefined): object => {
      if (j?.kind !== "cover") throw new Error("not a cover job");
      const { rootsKey, ...rest } = j;
      expect(rootsKey).toMatch(/^r\d+\/\d+-[0-9a-f-]+\.roots$/);
      return rest;
    };
    expect(started.map((s) => withoutRoots(s.job))).toEqual([
      {
        kind: "cover",
        key: whole.key + ".pack",
        // Its packs clean: re-headed from them, oldest first, rather than counted (rehead.rs).
        flight: {
          prefix: whole.key,
          size: 8 << 20,
          sources: [
            { key: "r951/1700000000001-p1.pack", bytes: 1000 },
            { key: "r951/1700000000002-p2.pack", bytes: 2000 },
          ],
        },
      },
      { kind: "cover", key: base.key, index: true },
    ]);
    await built(951, base.jobId, 20, 2000);

    // A base ready: a clone waits for a rest of the advertised oids beyond its tip.
    const res = await fetchPlan(951, cloneHead(951), true);
    expect(res.headers.get("content-type")).toBe(LINES);
    const next = lineReader(res);
    expect(await next()).toEqual({ wait: { stream: NEGOTIATED } });
    expect(await next()).toEqual({
      progress: "githost: building one pack for this repository's clones\n",
    });
    const rest = await inRepo(951, (c) =>
      CoverSql.selectCoverBuilding(c.sql, "rest"),
    );
    if (rest === undefined) throw new Error("no rest asked for");
    expect(rest).toMatchObject({ kind: "rest", baseId: base.id });
    expect(rest.packs).toEqual([
      pack(951, 1, null).key,
      pack(951, 2, null).key,
    ]);
    expect(
      await inRepo(951, (c) => CoverSql.selectCoverHeads(c.sql, rest.id)),
    ).toEqual([BASE, MAIN]);
    await inRepo(951, (c) =>
      CoverOps.start(c, { type: "packs/cover", jobId: rest.jobId }),
    );
    expect(withoutRoots(started[2]?.job)).toEqual({
      kind: "cover",
      key: rest.key,
      beyond: { key: base.key, tip: MAIN },
    });

    // A second clone waits on the same rest, and a JSON caller has the engine build its own.
    const next2 = lineReader(await fetchPlan(951, cloneHead(951), true));
    expect(await next2()).toEqual({ wait: { stream: NEGOTIATED } });
    const old = await (
      await fetchPlan(951, cloneHead(951), false)
    ).json<object>();
    // With its follow grant: a reader nothing is judged for, its flight's follow past ten minutes.
    expect(Object.keys(old)).toEqual(["engine", "follow", "affinity"]);
    expect(
      await inRepo(
        951,
        (c) => CoverSql.selectCoverBuilding(c.sql, "rest")?.jobId,
      ),
    ).toBe(rest.jobId);

    await built(951, rest.jobId, 5, 150);
    for (const read of [next, next2]) {
      let line = await read();
      while (typeof line === "object" && line !== null && "progress" in line)
        line = await read();
      expect(line).toMatchObject({
        stream: NEGOTIATED,
        concat: { packs: [base.key, rest.key], objects: 25 },
        bytes: 12 + (2000 - 32) + (150 - 32) + 20,
      });
    }
    // Both are lent to the grant beside the live packs.
    const plan = await (
      await fetchPlan(951, cloneHead(951), false)
    ).json<{
      concat: { scope: { keys: string[] } };
    }>();
    expect(plan.concat.scope.keys).toEqual(
      expect.arrayContaining([base.key, rest.key]),
    );
    expect(started).toHaveLength(3);
  });

  it("streams the packs listed since beside base and rest; another ref moving away drops the rest alone", async () => {
    await messy(952, []);
    const { base, rest } = await baseAndRest(952);

    // A push since: main moved on, in a pack of its own whose bottom the rest's heads hold.
    const since = pack(952, 3, { bottom: [MAIN], heads: [NEXT] });
    await inRepo(952, (c) => {
      c.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
        NEXT,
      );
      listPack(c.sql, since, 2);
    });
    const got = await (
      await fetchPlan(952, cloneHead(952, [NEXT, BASE]), false)
    ).json<{
      concat: { packs: string[]; objects: number };
      bytes: number;
    }>();
    expect(got.concat).toMatchObject({
      packs: [base.key, rest.key, since.key],
      objects: 55,
    });
    expect(got.bytes).toBe(12 + (2000 - 32) + (150 - 32) + (3000 - 32) + 20);

    // A forced update of a branch: its old tip is kept, readable by id, and the rest stays.
    await inRepo(952, (c) => {
      forced(c, "refs/heads/base");
      expect(
        CoverOps.covered(
          c.sql,
          PacksSql.select(c.sql),
          [NEXT, BASE],
          Date.now(),
        )?.rest?.id,
      ).toBe(rest.id);
    });
    // A merge queue ref moved away, its tip never kept: the rest may hold what no ref reaches now,
    // and goes; the base stands, and the next clone waits for a rest beside it.
    await inRepo(952, (c) => {
      queued(c);
    });
    const next = lineReader(
      await fetchPlan(952, cloneHead(952, [NEXT, BASE]), true),
    );
    expect(await next()).toEqual({ wait: { stream: NEGOTIATED } });
    await inRepo(952, (c) => {
      expect(CoverSql.selectCoverByJob(c.sql, rest.jobId)?.state).toBe(
        "dropped",
      );
      expect(
        c.sql
          .exec("SELECT reason FROM pack_garbage WHERE key = ?", rest.key)
          .toArray(),
      ).toEqual([
        {
          reason:
            "a cover dropped: a ref moved away from what it holds: refs/heads/gh-readonly-queue/main/pr-1 moved (a queue ref)",
        },
      ]);
      expect(CoverSql.selectCoverReady(c.sql, "base")?.id).toBe(base.id);
      expect(CoverSql.selectCoverBuilding(c.sql, "rest")?.baseId).toBe(base.id);
      expect(CoverSql.selectCoverBuilding(c.sql, "base")).toBeUndefined();
    });
  });

  it("streams base and rest with a tail the engine builds beyond them when the packs since don't stream, from the packs its own build would read", async () => {
    await messy(977, []);
    const { base, rest } = await baseAndRest(977);
    // A push since with no cut (its duplicates counted, say): it can't stream beside the rest.
    const since = pack(977, 3, null, 1);
    await inRepo(977, (c) => {
      c.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
        NEXT,
      );
      listPack(c.sql, since, 2);
    });
    const got = await (
      await fetchPlan(977, cloneHead(977, [NEXT, BASE]), false)
    ).json<{
      concat: { packs: string[]; objects: number; scope: { keys: string[] } };
      bytes: number;
      tail: {
        request: {
          wants: string[];
          haves: string[];
          exclude: string[];
          scope: { keys: string[] };
        };
        fallback: { engine: { scope: { keys: string[] } } };
      };
    }>();
    // The covers alone; the tail brings what the push since did.
    expect(got.concat).toMatchObject({
      packs: [base.key, rest.key],
      objects: 25,
    });
    expect(got.bytes).toBe(12 + (2000 - 32) + (150 - 32) + 20);
    const heads = await inRepo(977, (c) =>
      CoverSql.selectCoverHeads(c.sql, rest.id),
    );
    expect(got.tail.request.wants).toEqual([NEXT, BASE]);
    expect([...got.tail.request.haves].sort()).toEqual(
      [...new Set([...heads, base.tip ?? ""])].sort(),
    );
    expect(got.tail.request.exclude).toEqual([base.key, rest.key]);
    // Read from the packs the engine's own build of this clone would read, and those alone.
    expect(got.tail.request.scope.keys).toEqual(
      got.tail.fallback.engine.scope.keys,
    );
    expect(got.tail.request.scope.keys).toContain(since.key);
    expect(got.tail.request.scope.keys).not.toContain(base.key);
  });

  it("drops the base once its own ref moves away, and the rest beside it, and asks for another base", async () => {
    await messy(956, []);
    const { base, rest } = await baseAndRest(956);
    await inRepo(956, (c) => {
      forced(c, "refs/heads/main");
      c.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
        NEXT,
      );
    });
    // No base serves: a whole cover, built as a flight, which the clone follows; the base after it.
    const again = await asked(956);
    expect(again.waits).toBe(true);
    expect(again.flight).toBeDefined();
    await inRepo(956, (c) => {
      expect(CoverSql.selectCoverByJob(c.sql, base.jobId)?.state).toBe(
        "dropped",
      );
      expect(CoverSql.selectCoverByJob(c.sql, rest.jobId)?.state).toBe(
        "dropped",
      );
      expect(
        c.sql
          .exec(
            "SELECT key, reason FROM pack_garbage WHERE key IN (?, ?) ORDER BY reason",
            rest.key,
            base.key,
          )
          .toArray(),
      ).toEqual([
        {
          key: rest.key,
          reason: "a cover dropped: its base was dropped",
        },
        {
          key: base.key,
          reason: "a cover dropped: its ref moved away: refs/heads/main",
        },
      ]);
      expect(CoverSql.selectCoverBuilding(c.sql, "rest")).toMatchObject({
        jobId: again.jobId,
        baseId: null,
      });
    });
    const next = await built(956, again.jobId, 30, 3000);
    expect(next.parts).toBe(1);
    await inRepo(956, (c) => {
      expect(CoverSql.selectCoverBuilding(c.sql, "base")).toMatchObject({
        tip: NEXT,
      });
    });
  });

  it("refuses a base whose ref moved away while it was built", async () => {
    await messy(959, []);
    const b = { jobId: await wholeThenBase(959) };
    await inRepo(959, (c) => {
      forced(c, "refs/heads/main");
    });
    const key = await inRepo(
      959,
      (c) => CoverSql.selectCoverByJob(c.sql, b.jobId)?.key ?? "",
    );
    await finish(959, b.jobId, {
      ok: true,
      kind: "cover",
      value: { key, objects: 20, bytes: 2000 },
    });
    await inRepo(959, (c) => {
      expect(CoverSql.selectCoverByJob(c.sql, b.jobId)).toMatchObject({
        state: "failed",
        error: "its ref moved away: refs/heads/main",
      });
      expect(CoverSql.selectCoverReady(c.sql, "base")).toBeUndefined();
    });
  });

  it("asks again at once for a rest its engine lost, but not after a second loss in a row", async () => {
    await messy(963, []);
    await built(963, await wholeThenBase(963), 20, 2000);
    // The base's swap asked for its rest.
    const first = await inRepo(963, (c) =>
      CoverSql.selectCoverBuilding(c.sql, "rest"),
    );
    if (first === undefined) throw new Error("no rest asked for at the base");
    await finish(963, first.jobId, {
      ok: false,
      error: JOB_LOST.restarted,
    });
    const second = await inRepo(963, (c) =>
      CoverSql.selectCoverBuilding(c.sql, "rest"),
    );
    if (second === undefined)
      throw new Error("the lost rest wasn't asked again");
    expect(second.jobId).not.toBe(first.jobId);
    await finish(963, second.jobId, {
      ok: false,
      error: JOB_LOST.stopped,
    });
    await inRepo(963, (c) => {
      expect(CoverSql.selectCoverBuilding(c.sql, "rest")).toBeUndefined();
    });
  });

  it("drops a rest once a pack it was built from leaves the list, and keeps the base", async () => {
    await messy(953, []);
    const { base, rest } = await baseAndRest(953);
    await inRepo(953, (c) => {
      c.sql.exec("DELETE FROM packs WHERE key = ?", pack(953, 1, null).key);
      const live = PacksSql.select(c.sql);
      // The rest goes; a clone that wants only the base's tip is served the base alone.
      expect(CoverOps.covered(c.sql, live, [MAIN], 4)).toMatchObject({
        base: { id: base.id },
        rest: undefined,
        since: [],
      });
      expect(CoverOps.covered(c.sql, live, [MAIN, BASE], 4)).toBeUndefined();
      expect(CoverSql.selectCoverByJob(c.sql, rest.jobId)?.state).toBe(
        "dropped",
      );
      expect(CoverSql.selectCoverByJob(c.sql, base.jobId)?.state).toBe("ready");
    });
  });

  it("builds no new base while main is where the base was, however big the rest", async () => {
    // githost/program, 2026-12-16: a rest of other heads' history outgrew the base; each rest asked a
    // base, the same base dropped it, and the next clone asked the same rest, every few minutes.
    await messy(964, []);
    const base = await built(964, await wholeThenBase(964), 20, 2000);
    await inRepo(964, (c) => aged(c, base.jobId));
    await built(964, (await asked(964)).jobId, 8, 400);
    await inRepo(964, (c) => {
      expect(CoverSql.selectCoverBuilding(c.sql, "base")).toBeUndefined();
    });
  });

  it("builds no new base sooner than half an hour after the last, though main has moved", async () => {
    await messy(965, []);
    const base = await built(965, await wholeThenBase(965), 20, 2000);
    await inRepo(965, (c) => {
      mainMoved(c, base.jobId);
    });
    await built(965, (await asked(965)).jobId, 8, 400);
    await inRepo(965, (c) => {
      expect(CoverSql.selectCoverBuilding(c.sql, "base")).toBeUndefined();
      expect(CoverSql.selectCoverByJob(c.sql, base.jobId)?.state).toBe("ready");
    });
  });

  /** The ready rest dropped (a pack it was built from leaves the list), and a new one asked for and built. */
  async function restAgain(
    repoId: number,
    n: number,
    objects: number,
    bytes: number,
  ): Promise<CoverSql.Cover> {
    await inRepo(repoId, (c) => {
      c.sql.exec("DELETE FROM packs WHERE key = ?", pack(repoId, n, null).key);
      // The rest goes; main's clone may still stream from the base alone.
      expect(
        CoverOps.covered(c.sql, PacksSql.select(c.sql), [MAIN], Date.now())
          ?.rest,
      ).toBeUndefined();
    });
    const r = await asked(repoId);
    expect(r.waits).toBe(true);
    return built(repoId, r.jobId, objects, bytes);
  }

  it("asks for a new base once a rest has grown past a tenth of it since the first rest beside it, with main moved on, and the rest beside the old one goes once it's ready", async () => {
    await messy(960, []);
    const base = await built(960, await wholeThenBase(960), 20, 2000);
    await inRepo(960, (c) => {
      aged(c, base.jobId);
    });
    // The first rest beside the base is its floor, whatever its size: no new base.
    const first = await built(960, (await asked(960)).jobId, 8, 400);
    await inRepo(960, (c) => {
      expect(CoverSql.selectCoverByJob(c.sql, base.jobId)?.restFloor).toBe(400);
      expect(CoverSql.selectCoverBuilding(c.sql, "base")).toBeUndefined();
      // Main moves on (a fast-forward): the next rest holds what it brought.
      c.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
        NEXT,
      );
    });
    await inRepo(960, (c) => {
      listPack(c.sql, pack(960, 3, { bottom: [MAIN], heads: [NEXT] }), 3);
    });
    // Grown by 200 bytes, a tenth of the base exactly: not past it.
    await restAgain(960, 1, 9, 600);
    expect(
      await inRepo(960, (c) => CoverSql.selectCoverBuilding(c.sql, "base")),
    ).toBeUndefined();
    const rest = await restAgain(960, 3, 10, 700);
    const rebase = await inRepo(960, (c) =>
      CoverSql.selectCoverBuilding(c.sql, "base"),
    );
    if (rebase === undefined) throw new Error("no new base asked for");
    expect(rebase.tip).toBe(NEXT);
    expect(first.id).not.toBe(rest.id);
    // Built beside the one serving, which still serves with its rest.
    const plan = await (
      await fetchPlan(960, cloneHead(960, [NEXT, BASE]), false)
    ).json<{ concat: { packs: string[] } }>();
    expect(plan.concat.packs.slice(0, 2)).toEqual([base.key, rest.key]);
    const newer = await built(960, rebase.jobId, 26, 2400);
    // The old base goes once the new one is ready; its rest goes at the next clone, which waits for
    // one beside the new base.
    const next = lineReader(
      await fetchPlan(960, cloneHead(960, [NEXT, BASE]), true),
    );
    expect(await next()).toEqual({ wait: { stream: NEGOTIATED } });
    await inRepo(960, (c) => {
      expect(CoverSql.selectCoverByJob(c.sql, base.jobId)?.state).toBe(
        "dropped",
      );
      expect(CoverSql.selectCoverByJob(c.sql, rest.jobId)).toMatchObject({
        state: "dropped",
        error: "a newer base serves",
      });
      expect(CoverSql.selectCoverBuilding(c.sql, "rest")?.baseId).toBe(
        newer.id,
      );
    });
  });

  it("asks for no new base for a rest that other heads make large, however often it's rebuilt, while main stays where the base is (githost/program's loop)", async () => {
    await messy(967, []);
    const base = await built(967, await wholeThenBase(967), 20, 2000);
    await inRepo(967, (c) => {
      aged(c, base.jobId);
    });
    // Other heads reach far more than main: the rest is several times the base.
    await built(967, (await asked(967)).jobId, 30, 9000);
    await inRepo(967, (c) => {
      listPack(c.sql, pack(967, 3, null), 3);
      listPack(c.sql, pack(967, 4, null), 4);
    });
    await restAgain(967, 1, 31, 9100);
    await restAgain(967, 3, 32, 9200);
    await inRepo(967, (c) => {
      expect(CoverSql.selectCoverBuilding(c.sql, "base")).toBeUndefined();
      expect(CoverSql.selectCoverReady(c.sql, "base")?.id).toBe(base.id);
      // Main moved on, but the rest hasn't grown by a tenth of the base since its floor: still none.
      c.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
        NEXT,
      );
    });
    await restAgain(967, 4, 33, 9150);
    expect(
      await inRepo(967, (c) => CoverSql.selectCoverBuilding(c.sql, "base")),
    ).toBeUndefined();
  });

  it("builds no new base over two hours of main moving every five minutes while the rest stays its size (githost/program's shape)", async () => {
    await messy(966, []);
    const base = await built(966, await wholeThenBase(966), 20, 2000);
    // Other heads' history: a rest over a tenth of the base from the first, steady after.
    await built(966, (await asked(966)).jobId, 8, 580);
    for (let n = 3; n < 27; n++) {
      await inRepo(966, (c) => {
        // Five minutes on, and main has moved past the base's tip again.
        c.sql.exec(
          "UPDATE pack_covers SET started_at = started_at - 300000 WHERE job_id = ?",
          base.jobId,
        );
        mainMoved(c, base.jobId);
        listPack(c.sql, pack(966, n, null), n);
      });
      await restAgain(966, n === 3 ? 1 : n - 1, 8, 580 + (n % 3) * 20);
      expect(
        await inRepo(966, (c) => CoverSql.selectCoverBuilding(c.sql, "base")),
      ).toBeUndefined();
    }
    expect(
      await inRepo(966, (c) => CoverSql.selectCoverReady(c.sql, "base")?.id),
    ).toBe(base.id);
  });

  it("repacks beside a base being built, or a rest, without the packs they were built from; a ready base holds none", async () => {
    for (const [repoId, ready] of [
      [957, false],
      [958, true],
    ] as const) {
      const started: JobRequest[] = [];
      await messy(repoId, started);
      const b = await asked(repoId);
      let jobId = b.jobId;
      if (ready) {
        await built(repoId, b.jobId, 20, 2000);
        jobId = (await asked(repoId)).jobId;
        await built(repoId, jobId, 5, 150);
      }
      const held = await inRepo(
        repoId,
        (c) => CoverSql.selectCoverByJob(c.sql, jobId)?.packs ?? [],
      );
      expect(held).toHaveLength(2);
      // Pushes since: more packs than a clone streams, so a repack is due.
      await inRepo(repoId, async (c) => {
        c.storage.transactionSync(() => {
          for (let n = 3; n <= 12; n++)
            listPack(
              c.sql,
              pack(repoId, n, { bottom: [MAIN], heads: [NEXT] }),
              n,
            );
          PacksSql.markWork(c.sql, "repack", 1);
        });
        await JobsOps.repack(c);
      });
      const repack = started.find((r) => r.job.kind === "repack");
      if (repack?.job.kind !== "repack") throw new Error("no repack");
      expect(repack.job.merge.length).toBeGreaterThan(1);
      expect(repack.job.merge.some((k) => held.includes(k))).toBe(false);
      await inRepo(repoId, (c) => {
        expect(CoverSql.selectCoverByJob(c.sql, jobId)?.state).toBe(
          ready ? "ready" : "running",
        );
      });
    }
  });

  /** Repack due now, its job started and reported done (70 objects), then swapped: its merge. */
  async function repacked(
    repoId: number,
    started: JobRequest[],
  ): Promise<string[] | undefined> {
    const before = started.length;
    await inRepo(repoId, async (c) => {
      c.storage.transactionSync(() => PacksSql.markWork(c.sql, "repack", 1));
      await JobsOps.repack(c);
    });
    const req = started.slice(before).find((r) => r.job.kind === "repack");
    if (req?.job.kind !== "repack") return undefined;
    const { key, merge } = req.job;
    await inRepo(repoId, async (c) => {
      JobsOps.recordReport(c, req.job_id, {
        repo: "r" + String(repoId),
        job_id: req.job_id,
        kind: "repack",
        result: {
          ok: true,
          kind: "repack",
          value: { key, objects: 70, bytes: 6000 },
        },
      });
      await JobsOps.swap(c, { type: "packs/swap", jobId: req.job_id });
    });
    return merge;
  }

  it("merges a ready rest's own packs and keeps serving it, built from the merge's output", async () => {
    const started: JobRequest[] = [];
    await messy(981, started);
    await baseAndRest(981);
    // Pushes, then a clone: too many packs since the rest, so another rest of all of them.
    await inRepo(981, (c) => {
      for (let n = 3; n <= 12; n++)
        listPack(c.sql, pack(981, n, { bottom: [MAIN], heads: [NEXT] }), n);
    });
    const rest = await built(981, (await asked(981)).jobId, 6, 200);
    expect(rest.packs).toHaveLength(12);
    const merge = await repacked(981, started);
    if (merge === undefined) throw new Error("no repack");
    expect(merge.length).toBeGreaterThan(1);
    expect(merge.every((k) => rest.packs.includes(k))).toBe(true);
    await inRepo(981, (c) => {
      const now = CoverSql.selectCoverByJob(c.sql, rest.jobId);
      expect(now?.state).toBe("ready");
      const output = PacksSql.select(c.sql).at(-1)?.key ?? "";
      expect(now?.packs).toEqual([
        ...rest.packs.filter((k) => !merge.includes(k)),
        output,
      ]);
      // The same base and rest serve, with nothing listed since.
      const served = c.storage.transactionSync(() =>
        CoverOps.covered(
          c.sql,
          PacksSql.select(c.sql),
          [MAIN, BASE],
          Date.now(),
        ),
      );
      expect(served?.rest?.id).toBe(rest.id);
      expect(served?.since).toEqual([]);
    });
  });

  it("keeps a steadily pushed repository's pack count bounded while a rest is asked again and again", async () => {
    const started: JobRequest[] = [];
    await messy(982, started);
    await baseAndRest(982);
    let n = 3;
    let most = 0;
    for (let round = 0; round < 15; round++) {
      // Three pushes, a clone (a rest when the one ready can't serve it), and any repack due.
      await inRepo(982, (c) => {
        for (const k of [n, n + 1, n + 2])
          listPack(c.sql, pack(982, k, { bottom: [MAIN], heads: [NEXT] }), k);
      });
      n += 3;
      const a = await inRepo(982, (c) => CoverOps.ask(c, Date.now(), []));
      if (a !== undefined) await built(982, a.jobId, 6, 200);
      await repacked(982, started);
      const count = await inRepo(982, (c) => PacksSql.select(c.sql).length);
      most = Math.max(most, count);
    }
    // 2 + 45 packs listed in all; merged as they come, never more than a few rounds' worth.
    expect(most).toBeLessThanOrEqual(12);
    expect(
      started.filter((r) => r.job.kind === "repack").length,
    ).toBeGreaterThan(2);
  });

  it("keeps a cover when a rewrite replaces a pack it was built from, built from the rewrite's packs", async () => {
    await messy(984, []);
    // The base, asked once the whole cover the first clone asked for is ready.
    const jobId = await wholeThenBase(984);
    await built(984, jobId, 25, 2500);
    await inRepo(984, (c) => {
      const [old, gone] = CoverSql.selectCoverByJob(c.sql, jobId)?.packs ?? [];
      if (old === undefined || gone === undefined) throw new Error("no packs");
      // Two rewrites' swaps: one pack replaced by its output and an extra, another by nothing.
      const out = "r984/1-rewritten.pack";
      const extra = "r984/1-extra.pack";
      PacksSql.replaceInPlace(c.sql, old, {
        key: out,
        objects: 3,
        bytes: 300,
        deduplicated: 0,
      });
      CoverOps.replaced(c.sql, [old], [out, extra], Date.now(), "rewrite");
      PacksSql.deletePack(c.sql, gone);
      CoverOps.replaced(c.sql, [gone], [], Date.now(), "rewrite");
      const cover = CoverSql.selectCoverByJob(c.sql, jobId);
      expect(cover?.state).toBe("ready");
      expect(cover?.packs).toEqual([out, extra]);
      // It still serves, and the rewrite's output isn't listed since it.
      const served = c.storage.transactionSync(() =>
        CoverOps.covered(c.sql, PacksSql.select(c.sql), [MAIN], Date.now()),
      );
      expect(served).toBeDefined();
      expect(served?.since.map((p) => p.key)).not.toContain(out);
    });
  });

  it("substitutes a merge in every cover built from all of it, and keeps a rest built from only part, built from the merge's output", async () => {
    const started: JobRequest[] = [];
    await messy(983, started);
    await baseAndRest(983);
    await inRepo(983, (c) => {
      for (let k = 3; k <= 12; k++)
        listPack(c.sql, pack(983, k, { bottom: [MAIN], heads: [NEXT] }), k);
      // One hidden pack (a kept tip's): a clone never streams it, and no merge takes it in.
      c.sql.exec(
        "UPDATE packs SET hidden = 1 WHERE key = ?",
        pack(983, 5, null).key,
      );
    });
    const ready = await built(983, (await asked(983)).jobId, 6, 200);
    expect(ready.packs).toContain(pack(983, 5, null).key);
    // More pushes, then a ref moves away: a second rest is building beside the ready one.
    await inRepo(983, (c) => {
      for (let k = 13; k <= 14; k++)
        listPack(c.sql, pack(983, k, { bottom: [MAIN], heads: [NEXT] }), k);
    });
    const building = await inRepo(983, (c) => {
      CoverSql.endCover(
        c.sql,
        ready.id,
        "dropped",
        "test: let a second rest be asked",
      );
      const asking = CoverOps.ask(c, Date.now(), []);
      c.sql.exec(
        "UPDATE pack_covers SET state = 'ready' WHERE id = ?",
        ready.id,
      );
      return CoverSql.selectCoverByJob(c.sql, asking?.jobId ?? "");
    });
    if (building === undefined) throw new Error("no rest building");
    expect(building.packs).toHaveLength(14);
    // The plan merges within what both were built from, never the hidden pack.
    const merge = await repacked(983, started);
    if (merge === undefined) throw new Error("no repack");
    expect(merge).not.toContain(pack(983, 5, null).key);
    expect(merge.every((k) => ready.packs.includes(k))).toBe(true);
    await inRepo(983, (c) => {
      const output = PacksSql.select(c.sql).at(-1)?.key ?? "";
      for (const id of [ready.id, building.id]) {
        const cover = c.sql
          .exec<{ state: string; packs: string }>(
            "SELECT state, packs FROM pack_covers WHERE id = ?",
            id,
          )
          .one();
        expect(cover.state).not.toBe("dropped");
        const packs = JSON.parse(cover.packs) as string[];
        expect(packs).toContain(output);
        expect(packs).toContain(pack(983, 5, null).key);
        expect(packs.some((k) => merge.includes(k))).toBe(false);
      }
      // A merge spanning the ready rest's packs and those listed after it: both rests stay, each
      // built from the output now. What it holds past the ready one is never a pack since beside it,
      // so a clone of it takes a tail for that (restCovered).
      const spanning = [
        output,
        pack(983, 13, null).key,
        pack(983, 14, null).key,
      ];
      c.storage.transactionSync(() =>
        CoverOps.replaced(
          c.sql,
          spanning,
          ["r983/spanned.pack"],
          Date.now(),
          "merge",
        ),
      );
      for (const jobId of [ready.jobId, building.jobId]) {
        const cover = CoverSql.selectCoverByJob(c.sql, jobId);
        expect(cover?.state).not.toBe("dropped");
        expect(cover?.packs).toContain("r983/spanned.pack");
        expect(cover?.packs.some((k) => spanning.includes(k))).toBe(false);
      }
    });
  });

  it("tells a waiting clone why the rest wasn't built, and has the engine build its pack", async () => {
    await messy(954, []);
    await built(954, await wholeThenBase(954), 20, 2000);
    const res = await fetchPlan(954, cloneHead(954), true);
    const next = lineReader(res);
    expect(await next()).toEqual({ wait: { stream: NEGOTIATED } });
    const jobId = await inRepo(
      954,
      (c) => CoverSql.selectCoverBuilding(c.sql, "rest")?.jobId ?? "",
    );
    await finish(954, jobId, { ok: false, error: "out of disk" });
    // The engine builds this clone's pack instead, under the negotiation already sent.
    const { said, line } = await pastProgress(next);
    expect(said.at(-1)).toBe(
      "githost: the clone pack couldn't be built (engine: out of disk); building this clone's pack instead\n",
    );
    expect(line).toMatchObject({ engine: {}, affinity: "r954" });
    await inRepo(954, (c) => {
      expect(CoverSql.selectCoverByJob(c.sql, jobId)?.state).toBe("failed");
      const key = CoverSql.selectCoverByJob(c.sql, jobId)?.key;
      expect(
        c.sql
          .exec("SELECT reason FROM pack_garbage WHERE key = ?", key)
          .toArray(),
      ).toEqual([{ reason: "a cover that failed" }]);
    });
  });

  it("never sends a clone larger than any engine's disk to the engine: it waits for the cover or is told why not", async () => {
    await messy(979, []);
    await inRepo(979, (c) => {
      c.sql.exec("UPDATE packs SET bytes = ?", 11e9);
    });
    // Clean packs: the cover is re-headed, needing no engine disk, so it comes.
    const soon = await (
      await fetchPlan(979, cloneHead(979), false)
    ).json<{ error?: string }>();
    expect(soon.error).toMatch(
      /larger than an engine's disk, so it can be cloned only from a ready cover; one is being made/,
    );
    // A caller that takes lines waits for the cover, as any clone with none ready does.
    const next = lineReader(await fetchPlan(979, cloneHead(979), true));
    expect(await next()).toMatchObject({ wait: { stream: NEGOTIATED } });
    // A stray pack: the cover would be counted, filling every pack, which no engine holds.
    await inRepo(979, (c) => {
      c.sql.exec("UPDATE packs SET stray = 'unknown'");
    });
    const never = await (
      await fetchPlan(979, cloneHead(979), false)
    ).json<{ error?: string }>();
    expect(never.error).toMatch(
      /its cover can't be made from them as they are \(2 packs are marked .*\); it can't be cloned until that clears/,
    );
  });

  it("drops every cover, ready or building, when told to, and the waiting clone gets the engine's pack", async () => {
    await messy(955, []);
    const { base, rest } = await baseAndRest(955);
    // A ref moves away, so the next clone waits on a second rest while the base is still ready.
    await inRepo(955, (c) => {
      queued(c);
    });
    const next = lineReader(await fetchPlan(955, cloneHead(955), true));
    expect(await next()).toEqual({ wait: { stream: NEGOTIATED } });
    const building = await inRepo(955, (c) =>
      CoverSql.selectCoverBuilding(c.sql, "rest"),
    );
    if (building === undefined) throw new Error("no rest building");

    await inRepo(955, (c) =>
      c.storage.transactionSync(() =>
        CoverOps.dropAll(c.sql, "a removal released", 5),
      ),
    );
    await inRepo(955, (c) => {
      for (const id of [base.jobId, building.jobId])
        expect(CoverSql.selectCoverByJob(c.sql, id)?.state).toBe("dropped");
      expect(CoverSql.selectCoverReady(c.sql, "base")).toBeUndefined();
      expect(CoverSql.selectCoverReady(c.sql, "rest")).toBeUndefined();
      expect(
        c.sql
          .exec("SELECT reason FROM pack_garbage WHERE key = ?", building.key)
          .toArray(),
      ).toEqual([{ reason: "a cover dropped: a removal released" }]);
      expect(CoverSql.selectCoverByJob(c.sql, rest.jobId)?.state).toBe(
        "dropped",
      );
    });
    // The dropped build's late report is refused. With no base, the waiting clone waits on a whole
    // cover built as a flight, asked for as it woke, and streams it from its parts once it's stored.
    await finish(955, building.jobId, {
      ok: true,
      kind: "cover",
      value: { key: building.key, objects: 5, bytes: 150 },
    });
    const whole = await (async () => {
      for (let i = 0; i < 100; i++) {
        const w = await inRepo(955, (c) =>
          CoverSql.selectCoverBuilding(c.sql, "rest"),
        );
        if (w !== undefined && w.jobId !== building.jobId) return w;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("no whole cover asked for");
    })();
    expect(whole).toMatchObject({ baseId: null, flightSize: 8 << 20 });
    await built(955, whole.jobId, 30, 3000);
    let line = await next();
    while ("progress" in Object(line)) line = await next();
    expect(line).toMatchObject({
      concat: {
        packs: [{ prefix: whole.key, parts: 1, total: 3000 }],
        objects: 30,
      },
      bytes: 3000,
    });
  });

  it("drops a rest a ref moved away from when the ref is written, and asks the next at once", async () => {
    await messy(961, []);
    const { base, rest } = await baseAndRest(961);
    // A fast-forward drops nothing: the packs it lists stream beside the rest.
    await inRepo(961, (c) => {
      c.sql.exec(
        "INSERT INTO ref_log (ref, old, new, at, replaced, act) VALUES ('refs/heads/main', ?, ?, 3, 0, 0)",
        MAIN,
        NEXT,
      );
      CoverOps.refsMoved(c, Date.now());
      expect(CoverSql.selectCoverReady(c.sql, "rest")?.id).toBe(rest.id);
      expect(CoverSql.selectCoverBuilding(c.sql, "rest")).toBeUndefined();
    });
    // A ref no clone is given going (land.ts's queue ref): the rest holds nothing of it, and stays.
    await inRepo(961, (c) => {
      c.sql.exec(
        "INSERT INTO ref_log (ref, old, new, at, replaced, act) VALUES ('refs/land/queue/1-a', ?, ?, 3, 1, 0)",
        MAIN,
        "0".repeat(40),
      );
      CoverOps.refsMoved(c, Date.now());
      expect(CoverSql.selectCoverReady(c.sql, "rest")?.id).toBe(rest.id);
    });
    // A forced update keeps its old tip, which any reader the rest serves may read by id: it stays,
    // unchecked.
    await inRepo(961, (c) => {
      forced(c, "refs/heads/base");
      CoverOps.refsMoved(c, Date.now());
      expect(CoverSql.selectCoverByJob(c.sql, rest.jobId)).toMatchObject({
        state: "ready",
        checkingSeq: null,
      });
    });
    // A merge queue ref moved away: the rest is suspended, and its tip, reached by no clone ref,
    // drops it; the next is building before any clone asks.
    await inRepo(961, (c) => {
      queued(c);
      CoverOps.refsMoved(c, Date.now());
      expect(
        CoverSql.selectCoverByJob(c.sql, rest.jobId)?.checkingSeq,
      ).not.toBeNull();
    });
    const asked: string[] = [];
    reaching(961, false, asked);
    await inRepo(961, async (c) => {
      await CoverOps.reach(c, { type: "packs/cover-reach", jobId: rest.jobId });
      expect(asked).toContain(BASE);
      expect(CoverSql.selectCoverByJob(c.sql, rest.jobId)).toMatchObject({
        state: "dropped",
        error:
          "a ref moved away from what it holds: refs/heads/gh-readonly-queue/main/pr-1 moved (a queue ref), its tip reached by no clone ref",
      });
      expect(CoverSql.selectCoverReady(c.sql, "base")?.id).toBe(base.id);
      expect(CoverSql.selectCoverBuilding(c.sql, "rest")?.baseId).toBe(base.id);
    });
  });

  it("keeps a rest through a branch deleted, unchecked, and drops every cover once its kept tip is taken out for good", async () => {
    await messy(968, []);
    const { base, rest } = await baseAndRest(968);
    const now = Date.now();
    const asked: string[] = [];
    reaching(968, true, asked);
    // refs/heads/base is deleted: its tip is kept, and any reader a cover serves may read what it
    // reaches by id (98). The rest serves on, with no check asked.
    await inRepo(968, (c) => {
      deleted(c, "refs/heads/base", BASE);
      CoverOps.refsMoved(c, now);
      expect(CoverSql.selectCoverByJob(c.sql, rest.jobId)).toMatchObject({
        state: "ready",
        checkingSeq: null,
      });
      expect(
        CoverOps.covered(c.sql, PacksSql.select(c.sql), [MAIN], now)?.rest?.id,
      ).toBe(rest.id);
    });
    expect(asked).toEqual([]);
    // Its kept tip taken out for good (rev-auth): what only it reached may be given to no one now,
    // and the covers may hold it. Every one is dropped at once, and the next clone isn't streamed
    // from them.
    await inRepo(968, (c) => {
      c.storage.transactionSync(() => ReclaimOps.noteExpired(c.sql, now));
      for (const id of [base.jobId, rest.jobId])
        expect(CoverSql.selectCoverByJob(c.sql, id)?.state).toBe("dropped");
      expect(
        CoverOps.covered(c.sql, PacksSql.select(c.sql), [MAIN], now),
      ).toBeUndefined();
    });
    const next = await (
      await fetchPlan(968, cloneHead(968, [MAIN]), false)
    ).json<{ concat?: { packs: string[] } }>();
    expect(next.concat?.packs ?? []).not.toContain(rest.key);
    expect(next.concat?.packs ?? []).not.toContain(base.key);
  });

  it("drops a rest moved away from by more refs than one check asks about, without asking the engine", async () => {
    await messy(969, []);
    const { rest } = await baseAndRest(969);
    const asked: string[] = [];
    reaching(969, true, asked);
    await inRepo(969, (c) => {
      for (let i = 0; i < 9; i++) queued(c, i);
      CoverOps.refsMoved(c, Date.now());
      expect(CoverSql.selectCoverByJob(c.sql, rest.jobId)?.state).toBe(
        "dropped",
      );
    });
    expect(asked).toEqual([]);
  });

  it("swaps a rest in while pushes land during its build, and builds again past a move away", async () => {
    await messy(962, []);
    await built(962, await wholeThenBase(962), 20, 2000);
    const r = await asked(962);
    // Fast-forwards all through the build: it still swaps in.
    await inRepo(962, (c) => {
      for (const at of [4, 5, 6])
        c.sql.exec(
          "INSERT INTO ref_log (ref, old, new, at, replaced, act) VALUES ('refs/heads/main', ?, ?, ?, 0, 0)",
          MAIN,
          NEXT,
          at,
        );
    });
    const rest = await built(962, r.jobId, 5, 150);
    expect(rest.state).toBe("ready");
    // A merge queue ref moved away, its tip reached by no clone ref after: dropped once the engine says so, and
    // another asked for at once. Another during that one's build: it never serves, and another is
    // asked for at once, which swaps in once a build passes with no move away.
    reaching(962, false, []);
    const next = await inRepo(962, async (c) => {
      queued(c);
      CoverOps.refsMoved(c, Date.now());
      await CoverOps.reach(c, { type: "packs/cover-reach", jobId: rest.jobId });
      return CoverSql.selectCoverBuilding(c.sql, "rest");
    });
    if (next === undefined) throw new Error("no rest asked for");
    await inRepo(962, (c) => {
      queued(c);
    });
    const key = await inRepo(
      962,
      (c) => CoverSql.selectCoverByJob(c.sql, next.jobId)?.key ?? "",
    );
    await finish(962, next.jobId, {
      ok: true,
      kind: "cover",
      value: { key, objects: 5, bytes: 150 },
    });
    // Built across a move away: ready but suspended, its reach checked as a ready rest's is. Not
    // reached: dropped, and the next asked for.
    const again = await inRepo(962, async (c) => {
      const swapped = CoverSql.selectCoverByJob(c.sql, next.jobId);
      expect(swapped?.state).toBe("ready");
      expect(swapped?.checkingSeq).not.toBeNull();
      await CoverOps.reach(c, { type: "packs/cover-reach", jobId: next.jobId });
      expect(CoverSql.selectCoverByJob(c.sql, next.jobId)?.state).toBe(
        "dropped",
      );
      return CoverSql.selectCoverBuilding(c.sql, "rest");
    });
    if (again === undefined) throw new Error("no rest asked for again");
    expect((await built(962, again.jobId, 5, 150)).state).toBe("ready");
  });
});

/** A waiting clone's lines past its progress: what the progress said, and the line after. */
async function pastProgress(
  next: () => Promise<unknown>,
): Promise<{ said: string[]; line: unknown }> {
  const said: string[] = [];
  for (;;) {
    const line = await next();
    if (typeof line !== "object" || line === null || !("progress" in line))
      return { said, line };
    said.push(String(line.progress));
  }
}

const encoder = new TextEncoder();

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(encoder.encode(text));
      c.close();
    },
  });
}

/** An engine whose concat answers `PACK the cover`, its requests kept in `concats`. */
function concatOnly(concats: ConcatRequest[]): EnginePort {
  const no = (): Promise<never> => Promise.reject(new Error("not a concat"));
  return {
    domain: {
      receivePack: no,
      uploadPack: no,
      tail: no,
      follow: no,
      code: no,
      importPack: no,
    },
    reader: { uploadPack: no, follow: no },
    service: {
      concat: (_, req) => {
        concats.push(req);
        return Promise.resolve(streamOf("PACK the cover"));
      },
    },
  };
}

function bytesOf(chunk: unknown): Uint8Array {
  if (!(chunk instanceof Uint8Array))
    throw new Error("a chunk that isn't bytes");
  return chunk;
}

/** RepoService's answer to git, read as it comes: its lines, then the pack's bytes as text. */
function answerReader(res: Response): {
  line: () => Promise<unknown>;
  rest: () => Promise<string>;
} {
  if (res.body === null) throw new Error("no body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    async line() {
      for (;;) {
        const at = buffered.indexOf("\n");
        if (at >= 0) {
          const line = buffered.slice(0, at);
          buffered = buffered.slice(at + 1);
          const parsed: unknown = JSON.parse(line);
          return parsed;
        }
        const read: { done: boolean; value?: unknown } = await reader.read();
        if (read.done) throw new Error("the answer ended: " + buffered);
        buffered += decoder.decode(bytesOf(read.value), { stream: true });
      }
    },
    async rest() {
      for (;;) {
        const read: { done: boolean; value?: unknown } = await reader.read();
        if (read.done) return buffered + decoder.decode();
        buffered += decoder.decode(bytesOf(read.value), { stream: true });
      }
    },
  };
}

/** git's POST /git/fetch to RepoService, for a full clone of `repoId`. */
async function relayed(
  repoId: number,
  engine: EnginePort,
  head = cloneHead(repoId),
): Promise<Response> {
  const { body } = frame(head, streamOf("the client's request"));
  return handleRepoService(
    new Request("https://repo/git/fetch", {
      method: "POST",
      headers: { authorization: "Bearer " + (await gitClaim()) },
      body: await new Response(body).arrayBuffer(),
    }),
    env,
    { engine },
  );
}

async function building(
  repoId: number,
  kind: CoverSql.CoverKind,
): Promise<{ jobId: string; key: string }> {
  const cover = await inRepo(repoId, (c) =>
    CoverSql.selectCoverBuilding(c.sql, kind),
  );
  if (cover === undefined) throw new Error("no cover asked for");
  return cover;
}

describe("a cover built for a tip that has since moved", () => {
  // Pushes since a cover bottom on the tips they built on: a branch from an older main, main's tip
  // as the pusher fetched it. The cover holds those when the ref log proves it (selectHeldTips).
  const OLD = "4".repeat(40);
  const TOPIC = "5".repeat(40);
  const ZERO = "0".repeat(40);

  /** A ref_log row of `ref` from `old` to `next`, `replaced` when it replaced its tip. */
  function logged(
    c: Repo.Context,
    ref: string,
    old: string,
    next: string,
    replaced = false,
  ): void {
    c.sql.exec(
      "INSERT INTO ref_log (ref, old, new, at, replaced, act) VALUES (?, ?, ?, 3, ?, 0)",
      ref,
      old,
      next,
      replaced ? 1 : 0,
    );
  }

  /** Branch `ref` pushed since, at `head`, in a pack of its own on `bottom`. */
  function pushed(
    c: Repo.Context,
    repoId: number,
    n: number,
    ref: string,
    bottom: string,
    head: string,
  ): Listed {
    const p = pack(repoId, n, { bottom: [bottom], heads: [head] });
    c.sql.exec(
      "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
      ref,
      head,
    );
    logged(c, ref, ZERO, head);
    listPack(c.sql, p, 2);
    return p;
  }

  it("streams a pack since whose bottom is an older tip of main beside base and rest, and the base alone", async () => {
    await messy(997, []);
    // Main was at OLD, then moved forward to MAIN, before any cover was asked.
    await inRepo(997, (c) => {
      logged(c, "refs/heads/main", ZERO, OLD);
      logged(c, "refs/heads/main", OLD, MAIN);
    });
    const base = await built(997, await wholeThenBase(997), 20, 2000);
    const topic = await inRepo(997, (c) =>
      pushed(c, 997, 3, "refs/heads/topic", OLD, TOPIC),
    );
    // The base alone: main's tip and a branch from an older main.
    await inRepo(997, (c) => {
      expect(
        CoverOps.covered(
          c.sql,
          PacksSql.select(c.sql),
          [MAIN, TOPIC],
          Date.now(),
        ),
      ).toMatchObject({
        base: { id: base.id },
        rest: undefined,
        since: [{ key: topic.key }],
      });
    });
    // Beside base and rest (asked once the base was ready, before the branch), through the clone's
    // own route: both packs since bottom on the older main.
    const r = await asked(997);
    const rest = await built(997, r.jobId, 5, 150);
    const later = await inRepo(997, (c) =>
      pushed(c, 997, 4, "refs/heads/later", OLD, NEXT),
    );
    const got = await (
      await fetchPlan(997, cloneHead(997, [MAIN, BASE, TOPIC, NEXT]), false)
    ).json<{ concat: { packs: string[] } }>();
    expect(got.concat.packs).toEqual([
      base.key,
      rest.key,
      topic.key,
      later.key,
    ]);
  });

  it("asks for the next rest while the old one serves, once the packs since are half what a clone streams beside it", async () => {
    await messy(989, []);
    const { base, rest } = await baseAndRest(989);
    const clone = async (wants: string[]) =>
      (
        await (
          await fetchPlan(989, cloneHead(989, wants), false)
        ).json<{
          concat: { packs: string[] };
        }>()
      ).concat.packs;
    // One push since: base, rest and it are 3 of a stream's 8, and nothing more is asked.
    const one = await inRepo(989, (c) =>
      pushed(c, 989, 3, "refs/heads/one", MAIN, OLD),
    );
    expect(await clone([MAIN, BASE, OLD])).toEqual([
      base.key,
      rest.key,
      one.key,
    ]);
    expect(
      await inRepo(989, (c) => CoverSql.selectCoverBuilding(c.sql, "rest")),
    ).toBeUndefined();
    // A second: 4 of 8. Within five minutes of the rest's start, nothing is asked: a rest that
    // can't serve is renewed at most that often, however many clones come.
    const two = await inRepo(989, (c) =>
      pushed(c, 989, 4, "refs/heads/two", MAIN, TOPIC),
    );
    await clone([MAIN, BASE, OLD, TOPIC]);
    expect(
      await inRepo(989, (c) => CoverSql.selectCoverBuilding(c.sql, "rest")),
    ).toBeUndefined();
    // Later, the clone streams the old rest, and the next is asked beside the base, built while
    // this one serves.
    await inRepo(989, (c) => aged(c, rest.jobId));
    expect(await clone([MAIN, BASE, OLD, TOPIC])).toEqual([
      base.key,
      rest.key,
      one.key,
      two.key,
    ]);
    const next = await inRepo(989, (c) =>
      CoverSql.selectCoverBuilding(c.sql, "rest"),
    );
    expect(next).toMatchObject({ baseId: base.id });
    // It fails: the next clone past half a stream asks for none, as a refused one still would.
    await finish(989, next?.jobId ?? "", { ok: false, error: "no room" });
    expect(
      await inRepo(989, (c) =>
        CoverSql.selectCoverByJob(c.sql, next?.jobId ?? ""),
      ),
    ).toMatchObject({ state: "failed" });
    expect(await clone([MAIN, BASE, OLD, TOPIC])).toEqual([
      base.key,
      rest.key,
      one.key,
      two.key,
    ]);
    expect(
      await inRepo(989, (c) => CoverSql.selectCoverBuilding(c.sql, "rest")),
    ).toBeUndefined();
  });

  it("serves the next rest, asked while the old one served, once it's built", async () => {
    await messy(988, []);
    const { base, rest } = await baseAndRest(988);
    await inRepo(988, (c) => {
      pushed(c, 988, 3, "refs/heads/one", MAIN, OLD);
      pushed(c, 988, 4, "refs/heads/two", MAIN, TOPIC);
      aged(c, rest.jobId);
    });
    const served = await (
      await fetchPlan(988, cloneHead(988, [MAIN, BASE, OLD, TOPIC]), false)
    ).json<{ concat: { packs: string[] } }>();
    expect(served.concat.packs.slice(0, 2)).toEqual([base.key, rest.key]);
    const next = await inRepo(988, (c) =>
      CoverSql.selectCoverBuilding(c.sql, "rest"),
    );
    expect(next).toMatchObject({ baseId: base.id });
    // Once it's built, it serves, with nothing since.
    await built(988, next?.jobId ?? "", 7, 210);
    await inRepo(988, (c) => {
      expect(
        CoverOps.covered(
          c.sql,
          PacksSql.select(c.sql),
          [MAIN, BASE, OLD, TOPIC],
          Date.now(),
        ),
      ).toMatchObject({ rest: { jobId: next?.jobId }, since: [] });
    });
  });

  it("never counts a tip its ref left by a rewrite, set by a queue ref, set after the ask, or on a ref not at a head", async () => {
    await messy(998, []);
    const GONE = "6".repeat(40);
    const QUEUED = "7".repeat(40);
    const LATE = "8".repeat(40);
    const ASIDE = "9".repeat(40);
    await inRepo(998, (c) => {
      // Set, then rewritten away: no longer an ancestor of anything the cover holds.
      logged(c, "refs/heads/old", ZERO, GONE);
      logged(c, "refs/heads/old", GONE, MAIN, true);
      // A merge queue ref's rewrites aren't marked replaced, so it proves nothing.
      logged(c, "refs/heads/gh-readonly-queue/main/pr-1", ZERO, QUEUED);
      logged(c, "refs/heads/gh-readonly-queue/main/pr-1", QUEUED, MAIN);
      // A ref, outside the clone's, moved forward to a tip the cover didn't take.
      logged(c, "refs/pull/1/head", ZERO, ASIDE);
      logged(c, "refs/pull/1/head", ASIDE, "a".repeat(40));
    });
    const { base, rest } = await baseAndRest(998);
    await inRepo(998, (c) => {
      // Main set to LATE after the ask, then moved on: the cover never held it.
      logged(c, "refs/heads/main", MAIN, LATE);
      const since = [GONE, QUEUED, ASIDE, LATE].map((bottom, i) =>
        pushed(
          c,
          998,
          3 + i,
          `refs/heads/t${String(i)}`,
          bottom,
          `b${String(i)}`.padEnd(40, "0"),
        ),
      );
      // Never streamed beside the cover: the engine's tail beyond it brings what each holds.
      for (const p of since) {
        const want = p.cut?.heads[0] ?? "";
        expect(
          CoverOps.covered(
            c.sql,
            PacksSql.select(c.sql),
            [MAIN, want],
            Date.now(),
          ),
        ).toMatchObject({ since: [], tail: { exclude: [base.key, rest.key] } });
      }
      // Not served, but kept: the cover is still what serves main.
      expect(
        CoverOps.covered(
          c.sql,
          PacksSql.select(c.sql),
          [MAIN, BASE],
          Date.now(),
        ),
      ).toMatchObject({ base: { id: base.id }, rest: { id: rest.id } });
    });
  });
});

describe("a whole cover built as a flight", () => {
  it("is never followed by a reader whose wants are checked: the engine builds its pack", async () => {
    await messy(972, []);
    // A want that's no ref's: the engine judges it, so the shared pack isn't this reader's.
    const plan = lineReader(
      await fetchPlan(972, cloneHead(972, [MAIN, "f".repeat(40)]), true),
    );
    expect(Object.keys((await plan()) as object)).toEqual([
      "engine",
      "affinity",
    ]);
    expect(
      await inRepo(972, (c) => CoverSql.selectCoverBuilding(c.sql, "rest")),
    ).toBeUndefined();
  });

  it("waits, unfollowed, when a clone's wants aren't all the cover's heads", async () => {
    await messy(973, []);
    const w = await asked(973);
    const other = await inRepo(973, (c) =>
      CoverOps.ask(c, Date.now(), [MAIN, "e".repeat(40)]),
    );
    expect(other).toEqual({ jobId: w.jobId, waits: false, flight: undefined });
  });

  it("is never followed after a ref moves away from it while it's built, and is checked at its swap", async () => {
    await messy(975, []);
    const w = await asked(975);
    expect(w.flight).toBeDefined();
    await inRepo(975, (c) => {
      forced(c, "refs/heads/base");
      CoverOps.refsMoved(c, Date.now());
    });
    // Still building, but no clone joins it now: it may hold what no ref reaches.
    const again = await asked(975);
    expect(again).toEqual({ jobId: w.jobId, waits: false, flight: undefined });
    // Stored, it's suspended until the refs as they are now are found to reach the forced tip.
    reaching(975, true, []);
    await built(975, w.jobId, 30, 3000);
    await inRepo(975, async (c) => {
      const swapped = CoverSql.selectCoverByJob(c.sql, w.jobId);
      expect(swapped?.state).toBe("ready");
      expect(swapped?.checkingSeq).not.toBeNull();
      await CoverOps.reach(c, { type: "packs/cover-reach", jobId: w.jobId });
      expect(CoverSql.selectCoverByJob(c.sql, w.jobId)?.checkingSeq).toBeNull();
    });
  });

  it("leaves each part garbage when it fails, every part a flight may have when it never said", async () => {
    await messy(974, []);
    const w = await asked(974);
    await finish(974, w.jobId, { ok: false, error: "out of disk" });
    const prefix = w.flight?.prefix ?? "";
    await inRepo(974, (c) => {
      const keys = c.sql
        .exec<{ key: string }>(
          "SELECT key FROM pack_garbage WHERE substr(key, 1, ?) = ? ORDER BY key",
          prefix.length + 1,
          prefix + "/",
        )
        .toArray()
        .map((r) => r.key);
      expect(keys).toHaveLength(40);
      expect(keys).toContain(prefix + "/0");
      expect(keys).toContain(prefix + "/39");
    });
  });
});

describe("a whole cover re-headed from the stored packs", () => {
  /** Pack `n` of the repository marked: hidden, or stray at `tip`. */
  const mark = (
    c: Repo.Context,
    repoId: number,
    n: number,
    how: { hidden?: true; stray?: string },
  ): void => {
    const key = pack(repoId, n, null).key;
    if (how.hidden === true)
      c.sql.exec("UPDATE packs SET hidden = 1 WHERE key = ?", key);
    if (how.stray !== undefined)
      c.sql.exec("UPDATE packs SET stray = ? WHERE key = ?", how.stray, key);
  };

  it("is counted, not re-headed, while a visible pack is stray or a hidden one is marked", async () => {
    await messy(991, []);
    await inRepo(991, (c) => {
      mark(c, 991, 2, { stray: NEXT });
    });
    const w = await asked(991);
    const cover = await inRepo(991, (c) =>
      CoverSql.selectCoverByJob(c.sql, w.jobId),
    );
    expect(cover?.reheaded).toBe(false);
    expect(w.flight).toBeDefined();

    await messy(992, []);
    await inRepo(992, (c) => {
      mark(c, 992, 2, { hidden: true, stray: NEXT });
    });
    const h = await asked(992);
    expect(
      (await inRepo(992, (c) => CoverSql.selectCoverByJob(c.sql, h.jobId)))
        ?.reheaded,
    ).toBe(false);
  });

  it("copies only the visible packs, the grant lending exactly those", async () => {
    const started: JobRequest[] = [];
    await messy(993, started);
    await inRepo(993, (c) => {
      mark(c, 993, 2, { hidden: true });
    });
    const w = await asked(993);
    const cover = await inRepo(993, (c) =>
      CoverSql.selectCoverByJob(c.sql, w.jobId),
    );
    expect(cover).toMatchObject({
      reheaded: true,
      packs: [pack(993, 1, null).key],
    });
    await inRepo(993, (c) =>
      CoverOps.start(c, { type: "packs/cover", jobId: w.jobId }),
    );
    const [job] = started;
    expect(job?.job).toMatchObject({
      flight: { sources: [{ key: pack(993, 1, null).key, bytes: 1000 }] },
    });
  });

  it("is never made ready once a pack it copied is hidden while it's built, and isn't re-headed again after a failed one", async () => {
    await messy(994, []);
    const w = await asked(994);
    await inRepo(994, (c) => {
      mark(c, 994, 2, { hidden: true });
    });
    await finish(994, w.jobId, {
      ok: true,
      kind: "cover",
      value: {
        key: w.flight?.prefix ?? "",
        objects: 30,
        bytes: 3000,
        parted: { prefix: w.flight?.prefix ?? "", parts: 1, total: 3000 },
      },
    });
    const after = await inRepo(994, (c) =>
      CoverSql.selectCoverByJob(c.sql, w.jobId),
    );
    expect(after?.state).toBe("failed");
    expect(after?.error).toContain("is hidden");
    // The next whole cover is counted: a re-head that fails isn't tried on every clone.
    const next = await asked(994);
    expect(next.jobId).not.toBe(w.jobId);
    expect(
      (await inRepo(994, (c) => CoverSql.selectCoverByJob(c.sql, next.jobId)))
        ?.reheaded,
    ).toBe(false);
  });

  it("answers to every ref's move away, not only a clone ref's, checked against every advertised tip", async () => {
    await messy(995, []);
    await inRepo(995, (c) => {
      c.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/for/x', ?, NULL)",
        NEXT,
      );
    });
    const w = await asked(995);
    await inRepo(995, (c) => {
      forced(c, "refs/for/y");
      CoverOps.refsMoved(c, Date.now());
    });
    // No clone joins it now, and stored, it's suspended for the reach check.
    expect(await asked(995)).toEqual({
      jobId: w.jobId,
      waits: false,
      flight: undefined,
    });
    reaching(995, true, []);
    await built(995, w.jobId, 30, 3000);
    await inRepo(995, async (c) => {
      expect(
        CoverSql.selectCoverByJob(c.sql, w.jobId)?.checkingSeq,
      ).not.toBeNull();
      await CoverOps.reach(c, { type: "packs/cover-reach", jobId: w.jobId });
      expect(CoverSql.selectCoverByJob(c.sql, w.jobId)?.checkingSeq).toBeNull();
    });
    expect(reaches.get(995)?.asked).toEqual([BASE]);
  });

  it("is kept through a merge of a pack it copied, its packs the merge's output, and dropped by a rewrite or a hidden output", async () => {
    await messy(996, []);
    const w = await asked(996);
    await built(996, w.jobId, 30, 3000);
    const out = pack(996, 9, null).key;
    await inRepo(996, (c) => {
      // A merge (a duplicate pack's, seconds after a push): it holds nothing the packs don't.
      c.storage.transactionSync(() => {
        listPack(c.sql, pack(996, 9, null), 9);
        CoverOps.replaced(
          c.sql,
          [pack(996, 1, null).key],
          [out],
          Date.now(),
          "merge",
        );
      });
      const kept = CoverSql.selectCoverByJob(c.sql, w.jobId);
      expect(kept?.state).toBe("ready");
      expect(kept?.packs).toContain(out);
      expect(kept?.packs).not.toContain(pack(996, 1, null).key);
      // A rewrite may leave out what nothing reaches: dropped.
      c.storage.transactionSync(() =>
        CoverOps.replaced(
          c.sql,
          [out],
          ["r996/1700000000010-p10.pack"],
          Date.now(),
          "rewrite",
        ),
      );
      expect(CoverSql.selectCoverByJob(c.sql, w.jobId)?.state).toBe("dropped");
    });
    // A merge whose output is hidden: dropped too.
    await messy(940, []);
    const h = await asked(940);
    await built(940, h.jobId, 30, 3000);
    await inRepo(940, (c) => {
      const hid = pack(940, 9, null).key;
      c.storage.transactionSync(() => {
        listPack(c.sql, pack(940, 9, null), 9);
        c.sql.exec("UPDATE packs SET hidden = 1 WHERE key = ?", hid);
        CoverOps.replaced(
          c.sql,
          [pack(940, 1, null).key],
          [hid],
          Date.now(),
          "merge",
        );
      });
      expect(CoverSql.selectCoverByJob(c.sql, h.jobId)?.state).toBe("dropped");
    });
  });
});

describe("RepoService, a clone whose cover the packs since don't stream from", () => {
  it("streams the cover with the engine's tail spliced after it, and the engine's build of the clone when the tail is refused", async () => {
    await messy(978, []);
    const { base, rest } = await baseAndRest(978);
    await inRepo(978, (c) => {
      c.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
        NEXT,
      );
      listPack(c.sql, pack(978, 3, null, 1), 2);
    });
    const concats: ConcatRequest[] = [];
    const tails: (readonly Uint8Array[] | undefined)[] = [];
    const asked: TailRequest[] = [];
    const uploads: unknown[] = [];
    let refuse = false;
    let unanswered = false;
    // As the engine's answer came: in chunks, never joined.
    const TAIL = [new Uint8Array(30), new Uint8Array(10)];
    const engine: EnginePort = {
      ...concatOnly(concats),
      domain: {
        ...concatOnly(concats).domain,
        tail: (_, req) => {
          asked.push(req);
          return refuse
            ? Promise.reject(
                new HttpError({
                  status: 413,
                  type: "tail-too-large",
                  message: "the tail is past 32 MiB",
                }),
              )
            : Promise.resolve(TAIL);
        },
        uploadPack: (_, head) => {
          uploads.push(head);
          return Promise.resolve({
            kind: "stream",
            lines: new TextEncoder().encode("000dpackfile\n"),
            pack: streamOf("PACK the engine's"),
            sideband: 2,
            forgotten: [],
          });
        },
      },
      service: {
        concat: (_, req, tail) => {
          concats.push(req);
          tails.push(tail);
          return unanswered
            ? Promise.reject(
                new Error("no answer to a concat with a tail in 30000 ms"),
              )
            : Promise.resolve(streamOf("PACK the cover and its tail"));
        },
      },
    };
    const head = cloneHead(978, [NEXT, BASE]);
    const answer = answerReader(await relayed(978, engine, head));
    expect(await answer.line()).toEqual({ stream: NEGOTIATED });
    // The length grows by the tail's entries: 40 bytes less its header and trailer.
    expect(await answer.line()).toEqual({
      pack: true,
      bytes: 12 + (2000 - 32) + (150 - 32) + 20 + (40 - 32),
    });
    expect(await answer.rest()).toBe("PACK the cover and its tail");
    expect(concats.map((c) => c.packs)).toEqual([[base.key, rest.key]]);
    expect(tails).toEqual([TAIL]);
    expect(asked.map((a) => a.exclude)).toEqual([[base.key, rest.key]]);
    expect(uploads).toEqual([]);

    // Refused (too large, the engine busy or failing): nothing of the pack has gone, so the
    // engine's build of the clone goes instead, under the negotiation already sent.
    refuse = true;
    const refused = answerReader(await relayed(978, engine, head));
    expect(await refused.line()).toEqual({ stream: NEGOTIATED });
    expect(await refused.line()).toEqual({ pack: true });
    expect(await refused.rest()).toBe("PACK the engine's");
    expect(uploads).toHaveLength(1);
    expect(concats).toHaveLength(1);

    // The tail had, but the concat never answering (past its deadline): the engine's build too.
    refuse = false;
    unanswered = true;
    const late = answerReader(await relayed(978, engine, head));
    expect(await late.line()).toEqual({ stream: NEGOTIATED });
    expect(await late.line()).toEqual({ pack: true });
    expect(await late.rest()).toBe("PACK the engine's");
    expect(uploads).toHaveLength(2);
    expect(concats).toHaveLength(2);
  });
});

describe("RepoService, a clone with no cover ready", () => {
  it("waits for a whole cover with no base, planned again when its follow fails, then for the rest beside the base", async () => {
    await messy(971, []);
    const concats: ConcatRequest[] = [];
    const engine = concatOnly(concats);
    const uploads: unknown[] = [];
    const withUpload: EnginePort = {
      ...engine,
      domain: {
        ...engine.domain,
        uploadPack: (_, head) => {
          uploads.push(head);
          return Promise.resolve({
            kind: "stream",
            lines: new TextEncoder().encode("000dpackfile\n"),
            pack: streamOf("PACK the engine's"),
            sideband: 2,
            forgotten: [],
          });
        },
      },
    };
    // With no base ready, the clone waits on a whole cover built as a flight. Its follow fails
    // before a byte (this engine follows nothing, as one restarted since would), so RepoService
    // asks RepoDomain again, without lines, and serves the engine's pack under the negotiation sent.
    const answer = answerReader(await relayed(971, withUpload));
    expect(await answer.line()).toEqual({ stream: NEGOTIATED });
    let first = await answer.line();
    while ("progress" in Object(first)) first = await answer.line();
    expect(first).toEqual({ pack: true });
    expect(await answer.rest()).toBe("PACK the engine's");
    expect(uploads).toHaveLength(1);
    expect(concats).toEqual([]);
    const whole = await building(971, "rest");
    await built(971, whole.jobId, 30, 3000);
    concats.length = 0;
    const base = await building(971, "base");
    await built(971, base.jobId, 20, 2000);
    // A base ready asks for its rest at once, a fetch's work: RepoService takes lines, so the next
    // clone waits for it, told so, and streams both.
    const rest = await building(971, "rest");
    const next = answerReader(await relayed(971, withUpload));
    expect(await next.line()).toEqual({ stream: NEGOTIATED });
    await built(971, rest.jobId, 5, 150);
    let line = await next.line();
    while ("progress" in Object(line)) line = await next.line();
    expect(line).toEqual({
      pack: true,
      bytes: 12 + (2000 - 32) + (150 - 32) + 20,
    });
    expect(await next.rest()).toBe("PACK the cover");
    expect(concats.map((c) => c.packs)).toEqual([[base.key, rest.key]]);
    expect(uploads).toHaveLength(1);
  });
});
