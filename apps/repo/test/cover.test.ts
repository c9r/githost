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
  type ConcatRequest,
  JOB_LOST,
  type JobRequest,
  type PackJobReport,
} from "@githost/engine/contract";
import type { Principal } from "@githost/lib/claims";
import type { EnginePort } from "../src/packs/engine-port.ts";
import { frame } from "../src/packs/packs-client.ts";
import * as CoverOps from "../src/packs/cover-ops.ts";
import * as CoverSql from "../src/packs/cover-sql.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import type { FetchHead } from "../src/packs/packs.ts";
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

/** The engine's report of cover job `jobId`, through the report route's ops, then its swap. */
async function finish(
  repoId: number,
  jobId: string,
  result: PackJobReport["result"],
): Promise<void> {
  await inRepo(repoId, (context) => {
    context.storage.transactionSync(() =>
      CoverOps.recordReport(context.sql, jobId, {
        repo: "r" + String(repoId),
        job_id: jobId,
        kind: "cover",
        result,
      }),
    );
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
    expect(whole).toMatchObject({ kind: "rest", baseId: null });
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
        flight: { prefix: whole.key, size: 8 << 20 },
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
      progress: "githost: building one pack for this repository's clones",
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
    expect(Object.keys(old)).toEqual(["engine", "affinity"]);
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

    // A forced update of a branch that isn't the base's: the rest may hold what no ref reaches now,
    // and goes; the base stands, and the next clone waits for a rest beside it.
    await inRepo(952, (c) => {
      forced(c, "refs/heads/base");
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
            "a cover dropped: a ref moved away from what it holds: refs/heads/base forced",
        },
      ]);
      expect(CoverSql.selectCoverReady(c.sql, "base")?.id).toBe(base.id);
      expect(CoverSql.selectCoverBuilding(c.sql, "rest")?.baseId).toBe(base.id);
      expect(CoverSql.selectCoverBuilding(c.sql, "base")).toBeUndefined();
    });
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
      "githost: the clone pack couldn't be built (engine: out of disk); building this clone's pack instead",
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

  it("drops every cover, ready or building, when told to, and the waiting clone gets the engine's pack", async () => {
    await messy(955, []);
    const { base, rest } = await baseAndRest(955);
    // A ref moves away, so the next clone waits on a second rest while the base is still ready.
    await inRepo(955, (c) => {
      forced(c, "refs/heads/base");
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
    // A forced update: the rest goes, and the next is building before any clone asks.
    await inRepo(961, (c) => {
      forced(c, "refs/heads/base");
      CoverOps.refsMoved(c, Date.now());
      expect(CoverSql.selectCoverByJob(c.sql, rest.jobId)?.state).toBe(
        "dropped",
      );
      expect(CoverSql.selectCoverReady(c.sql, "base")?.id).toBe(base.id);
      expect(CoverSql.selectCoverBuilding(c.sql, "rest")?.baseId).toBe(base.id);
    });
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
    // A deletion during the next one's build: it never serves, and another is asked for at once,
    // which swaps in once a build passes with no move away.
    const next = await inRepo(962, (c) => {
      forced(c, "refs/heads/base");
      CoverOps.refsMoved(c, Date.now());
      return CoverSql.selectCoverBuilding(c.sql, "rest");
    });
    if (next === undefined) throw new Error("no rest asked for");
    await inRepo(962, (c) => {
      forced(c, "refs/heads/base");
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
    const again = await inRepo(962, (c) => {
      expect(CoverSql.selectCoverByJob(c.sql, next.jobId)?.state).toBe(
        "failed",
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
async function relayed(repoId: number, engine: EnginePort): Promise<Response> {
  const { body } = frame(cloneHead(repoId), streamOf("the client's request"));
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

  it("is never followed after a ref moves away from it while it's built: a new one is asked", async () => {
    await messy(975, []);
    const w = await asked(975);
    expect(w.flight).toBeDefined();
    await inRepo(975, (c) => {
      forced(c, "refs/heads/base");
      CoverOps.refsMoved(c, Date.now());
      expect(CoverSql.selectCoverByJob(c.sql, w.jobId)).toMatchObject({
        state: "failed",
        error: "a ref moved away while it was built: refs/heads/base forced",
      });
    });
    const again = await asked(975);
    expect(again.jobId).not.toBe(w.jobId);
    expect(again.flight?.prefix).not.toBe(w.flight?.prefix);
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
