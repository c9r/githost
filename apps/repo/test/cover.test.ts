// A clone's cover in the Workers runtime (packs/cover-ops.ts; program design/clone-cover.md): a full
// clone of a repository whose live packs can't be streamed asks for one, waits for it on the line
// stream, and streams it with the packs listed since; a cover is dropped once a pack it was built
// from leaves the list or a ref moves away from what it holds.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type {
  ConcatRequest,
  JobRequest,
  PackJobReport,
} from "@githost/engine/contract";
import type { Principal } from "@githost/lib/claims";
import type { EnginePort } from "../src/packs/engine-port.ts";
import { frame } from "../src/packs/packs-client.ts";
import * as CoverOps from "../src/packs/cover-ops.ts";
import * as CoverSql from "../src/packs/cover-sql.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import type { FetchHead } from "../src/packs/packs.ts";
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

describe("a clone's cover", () => {
  it("has a waiting clone told so, then streams the cover it waited for", async () => {
    const started: JobRequest[] = [];
    await messy(951, started);
    const res = await fetchPlan(951, cloneHead(951), true);
    expect(res.headers.get("content-type")).toBe(LINES);
    const next = lineReader(res);
    expect(await next()).toEqual({ wait: { stream: NEGOTIATED } });
    expect(await next()).toEqual({
      progress: "githost: building one pack for this repository's clones",
    });

    // One cover is building, of the advertised oids, and packs/cover starts its job.
    const cover = await inRepo(951, (context) =>
      CoverSql.selectCoverBuilding(context.sql),
    );
    if (cover === undefined) throw new Error("no cover asked for");
    expect(cover.key).toMatch(/^r951\/cover-\d+-[0-9a-f-]+\.pack$/);
    expect(cover.packs).toEqual([
      pack(951, 1, null).key,
      pack(951, 2, null).key,
    ]);
    expect(
      await inRepo(951, (c) => CoverSql.selectCoverHeads(c.sql, cover.id)),
    ).toEqual([BASE, MAIN]);
    await inRepo(951, (c) =>
      CoverOps.start(c, { type: "packs/cover", jobId: cover.jobId }),
    );
    expect(started.map((s) => s.job)).toMatchObject([
      { kind: "cover", key: cover.key },
    ]);

    // A second clone waits on the same job, and a JSON caller has the engine build its own.
    const second = await fetchPlan(951, cloneHead(951), true);
    const next2 = lineReader(second);
    expect(await next2()).toEqual({ wait: { stream: NEGOTIATED } });
    const old = await (
      await fetchPlan(951, cloneHead(951), false)
    ).json<object>();
    expect(Object.keys(old)).toEqual(["engine"]);
    expect(
      await inRepo(951, (c) => CoverSql.selectCoverBuilding(c.sql)?.jobId),
    ).toBe(cover.jobId);

    await finish(951, cover.jobId, {
      ok: true,
      kind: "cover",
      value: { key: cover.key, objects: 25, bytes: 2500 },
    });
    for (const read of [next, next2]) {
      let line = await read();
      while (typeof line === "object" && line !== null && "progress" in line)
        line = await read();
      expect(line).toMatchObject({
        stream: NEGOTIATED,
        concat: { packs: [cover.key], objects: 25 },
        bytes: 2500,
      });
    }
    // The cover is lent to the grant beside the live packs.
    const plan = await (
      await fetchPlan(951, cloneHead(951), false)
    ).json<{
      concat: { scope: { keys: string[] } };
    }>();
    expect(plan.concat.scope.keys).toContain(cover.key);
    expect(started).toHaveLength(1);
  });

  it("streams the packs listed since with the cover, and drops it once a ref moves away", async () => {
    const started: JobRequest[] = [];
    await messy(952, started);
    const jobId = await inRepo(952, (c) => CoverOps.ask(c, Date.now()));
    if (jobId === undefined) throw new Error("no cover");
    const key = await inRepo(
      952,
      (c) => CoverSql.selectCoverByJob(c.sql, jobId)?.key,
    );
    if (key === undefined) throw new Error("no cover");
    await finish(952, jobId, {
      ok: true,
      kind: "cover",
      value: { key, objects: 25, bytes: 2500 },
    });

    // A push since: main moved on, in a pack of its own whose bottom the cover holds.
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
    expect(got.concat).toMatchObject({ packs: [key, since.key], objects: 55 });
    expect(got.bytes).toBe(12 + (2500 - 32) + (3000 - 32) + 20);

    // A forced update: what the cover holds may be unreachable now. It goes, and another is asked.
    await inRepo(952, (c) => {
      c.sql.exec(
        "INSERT INTO ref_log (ref, old, new, at, replaced) VALUES ('refs/heads/base', ?, ?, 3, 1)",
        BASE,
        NEXT,
      );
    });
    const after = await (
      await fetchPlan(952, cloneHead(952, [NEXT, BASE]), false)
    ).json<object>();
    expect(Object.keys(after)).toEqual(["engine"]);
    await inRepo(952, (c) => {
      expect(CoverSql.selectCoverByJob(c.sql, jobId)?.state).toBe("dropped");
      expect(
        c.sql
          .exec("SELECT reason FROM pack_garbage WHERE key = ?", key)
          .toArray(),
      ).toEqual([
        { reason: "a cover dropped: a ref moved away from what it holds" },
      ]);
      expect(CoverSql.selectCoverBuilding(c.sql)?.jobId).not.toBe(jobId);
    });
  });

  it("drops a cover once a pack it was built from leaves the list", async () => {
    await messy(953, []);
    const jobId = await inRepo(953, (c) => CoverOps.ask(c, Date.now()));
    if (jobId === undefined) throw new Error("no cover");
    const key = await inRepo(
      953,
      (c) => CoverSql.selectCoverByJob(c.sql, jobId)?.key ?? "",
    );
    await finish(953, jobId, {
      ok: true,
      kind: "cover",
      value: { key, objects: 25, bytes: 2500 },
    });
    await inRepo(953, (c) => {
      c.sql.exec("DELETE FROM packs WHERE key = ?", pack(953, 1, null).key);
      const live = PacksSql.select(c.sql);
      expect(CoverOps.covered(c.sql, live, [MAIN], 4)).toBeUndefined();
      expect(CoverSql.selectCoverByJob(c.sql, jobId)?.state).toBe("dropped");
    });
  });

  it("keeps a cover when a rewrite, or a repack of its own packs alone, replaces packs it was built from", async () => {
    await messy(959, []);
    const jobId = await inRepo(959, (c) => CoverOps.ask(c, Date.now()));
    if (jobId === undefined) throw new Error("no cover");
    const key = await inRepo(
      959,
      (c) => CoverSql.selectCoverByJob(c.sql, jobId)?.key ?? "",
    );
    await finish(959, jobId, {
      ok: true,
      kind: "cover",
      value: { key, objects: 25, bytes: 2500 },
    });
    await inRepo(959, (c) => {
      const [old, gone] = CoverSql.selectCoverByJob(c.sql, jobId)?.packs ?? [];
      if (old === undefined || gone === undefined) throw new Error("no packs");
      // The rewrite's swap: one pack replaced by its output, another by nothing.
      const out = "r959/1-rewritten.pack";
      PacksSql.replaceInPlace(c.sql, old, {
        key: out,
        objects: 3,
        bytes: 300,
        deduplicated: 0,
      });
      CoverSql.replaceCoverPacks(c.sql, [old], out);
      PacksSql.deletePack(c.sql, gone);
      CoverSql.replaceCoverPacks(c.sql, [gone], null);
      const live = PacksSql.select(c.sql);
      expect(CoverOps.covered(c.sql, live, [MAIN], 4)?.cover.key).toBe(key);
      const cover = CoverSql.selectCoverByJob(c.sql, jobId);
      expect(cover?.state).toBe("ready");
      expect(cover?.packs).toEqual([out]);
      // A repack of the output and a pack listed since holds what the cover doesn't: not re-pointed,
      // and the cover is dropped when next served, as it was.
      CoverSql.replaceCoverPacks(c.sql, [out, "r959/9-since.pack"], "r959/10-merged.pack");
      expect(CoverSql.selectCoverByJob(c.sql, jobId)?.packs).toEqual([out]);
      // A repack of nothing but the cover's own packs is.
      CoverSql.replaceCoverPacks(c.sql, [out], "r959/11-merged.pack");
      expect(CoverSql.selectCoverByJob(c.sql, jobId)?.packs).toEqual([
        "r959/11-merged.pack",
      ]);
    });
  });

  it("repacks beside a cover, ready or being built, without the packs it was built from", async () => {
    for (const [repoId, ready] of [
      [957, false],
      [958, true],
    ] as const) {
      const started: JobRequest[] = [];
      await messy(repoId, started);
      const jobId = await inRepo(repoId, (c) => CoverOps.ask(c, Date.now()));
      if (jobId === undefined) throw new Error("no cover");
      const built = await inRepo(
        repoId,
        (c) => CoverSql.selectCoverByJob(c.sql, jobId)?.packs ?? [],
      );
      expect(built).toHaveLength(2);
      if (ready) {
        const key = await inRepo(
          repoId,
          (c) => CoverSql.selectCoverByJob(c.sql, jobId)?.key ?? "",
        );
        await finish(repoId, jobId, {
          ok: true,
          kind: "cover",
          value: { key, objects: 25, bytes: 2500 },
        });
      }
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
      expect(repack.job.merge.some((k) => built.includes(k))).toBe(false);
      await inRepo(repoId, (c) => {
        const cover = CoverSql.selectCoverByJob(c.sql, jobId);
        expect(cover?.state).toBe(ready ? "ready" : "running");
      });
    }
  });

  it("tells a waiting clone why when the engine couldn't build the cover", async () => {
    await messy(954, []);
    const res = await fetchPlan(954, cloneHead(954), true);
    const next = lineReader(res);
    expect(await next()).toEqual({ wait: { stream: NEGOTIATED } });
    const jobId = await inRepo(
      954,
      (c) => CoverSql.selectCoverBuilding(c.sql)?.jobId ?? "",
    );
    await finish(954, jobId, { ok: false, error: "out of disk" });
    let line = await next();
    while (typeof line === "object" && line !== null && "progress" in line)
      line = await next();
    expect(line).toEqual({
      error:
        "githost: the pack for this clone couldn't be built (engine: out of disk); try again",
    });
    await inRepo(954, (c) => {
      expect(CoverSql.selectCoverByJob(c.sql, jobId)?.state).toBe("failed");
      expect(
        c.sql
          .exec("SELECT 1 FROM pack_garbage WHERE key LIKE 'r954/cover-%'")
          .toArray(),
      ).toHaveLength(1);
    });
  });

  it("drops every cover, ready or building, when told to, and the waiting clone waits on a new one", async () => {
    await messy(955, []);
    const readyJob = await inRepo(955, (c) => CoverOps.ask(c, Date.now()));
    if (readyJob === undefined) throw new Error("no cover");
    const readyKey = await inRepo(
      955,
      (c) => CoverSql.selectCoverByJob(c.sql, readyJob)?.key ?? "",
    );
    await finish(955, readyJob, {
      ok: true,
      kind: "cover",
      value: { key: readyKey, objects: 25, bytes: 2500 },
    });
    // A ref moves away, so the next clone waits on a second cover while the first is still ready.
    await inRepo(955, (c) => {
      c.sql.exec(
        "INSERT INTO ref_log (ref, old, new, at, replaced) VALUES ('refs/heads/base', ?, ?, 3, 1)",
        BASE,
        NEXT,
      );
    });
    const next = lineReader(await fetchPlan(955, cloneHead(955), true));
    expect(await next()).toEqual({ wait: { stream: NEGOTIATED } });
    const building = await inRepo(955, (c) =>
      CoverSql.selectCoverBuilding(c.sql),
    );
    if (building === undefined) throw new Error("no cover building");

    await inRepo(955, (c) =>
      c.storage.transactionSync(() =>
        CoverOps.dropAll(c.sql, "a removal released", 5),
      ),
    );
    await inRepo(955, (c) => {
      expect(CoverSql.selectCoverByJob(c.sql, building.jobId)?.state).toBe(
        "dropped",
      );
      expect(CoverSql.selectCoverReady(c.sql)).toBeUndefined();
      expect(
        c.sql
          .exec("SELECT reason FROM pack_garbage WHERE key = ?", building.key)
          .toArray(),
      ).toEqual([{ reason: "a cover dropped: a removal released" }]);
    });
    // The dropped build's late report is refused; the waiting clone has asked for a new cover.
    await finish(955, building.jobId, {
      ok: true,
      kind: "cover",
      value: { key: building.key, objects: 25, bytes: 2500 },
    });
    await inRepo(955, (c) => {
      expect(CoverSql.selectCoverReady(c.sql)).toBeUndefined();
      expect(CoverSql.selectCoverBuilding(c.sql)?.jobId).not.toBe(
        building.jobId,
      );
    });
    expect(await next()).toEqual({
      progress: "githost: building one pack for this repository's clones",
    });
  });
});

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
    domain: { receivePack: no, uploadPack: no, code: no, importPack: no },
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
): Promise<{ jobId: string; key: string }> {
  const cover = await inRepo(repoId, (c) =>
    CoverSql.selectCoverBuilding(c.sql),
  );
  if (cover === undefined) throw new Error("no cover asked for");
  return cover;
}

describe("RepoService, relaying a clone that waits for its cover", () => {
  it("sends the negotiation at once, then the cover's pack with its length", async () => {
    await messy(971, []);
    const concats: ConcatRequest[] = [];
    const read = answerReader(await relayed(971, concatOnly(concats)));
    expect(await read.line()).toEqual({ stream: NEGOTIATED });
    const cover = await building(971);
    expect(concats).toEqual([]);
    await finish(971, cover.jobId, {
      ok: true,
      kind: "cover",
      value: { key: cover.key, objects: 25, bytes: 2500 },
    });
    let line = await read.line();
    while (typeof line === "object" && line !== null && "progress" in line)
      line = await read.line();
    expect(line).toEqual({ pack: true, bytes: 2500 });
    expect(await read.rest()).toBe("PACK the cover");
    expect(concats.map((c) => c.packs)).toEqual([[cover.key]]);
  });

  it("relays the error when the cover couldn't be built, and asks no engine for a pack", async () => {
    await messy(972, []);
    const concats: ConcatRequest[] = [];
    const read = answerReader(await relayed(972, concatOnly(concats)));
    expect(await read.line()).toEqual({ stream: NEGOTIATED });
    const cover = await building(972);
    await finish(972, cover.jobId, { ok: false, error: "out of disk" });
    let line = await read.line();
    while (typeof line === "object" && line !== null && "progress" in line)
      line = await read.line();
    expect(line).toEqual({
      error:
        "githost: the pack for this clone couldn't be built (engine: out of disk); try again",
    });
    expect(await read.rest()).toBe("");
    expect(concats).toEqual([]);
  });
});
