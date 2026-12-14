// actions/cache in the Repo DO: scopes (no poisoning), actions/cache's lookup, immutability, the cap.

import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { isJsonObject, type JsonObject } from "../src/json";
import { CiStore } from "../src/ci/store";
import { anyString } from "./matchers";

const SHA = "a".repeat(40);
const V = "b".repeat(64);
const REPO = "acceptance/x";
let n = 0;
const fresh = async () =>
  await constructed(repoStub(env, `ci-cache-${++n}-${Date.now()}`));
type Stub = Awaited<ReturnType<typeof fresh>>;

/** The Repo DO's own tables, as a repository with these branches has them. */
async function git(stub: Stub, branches: string[], defaultBranch?: string) {
  await runInDurableObject(stub, (_: Repo, state) => {
    const sql = state.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL, peeled TEXT)",
    );
    sql.exec("INSERT OR REPLACE INTO meta VALUES ('key', 'r42')");
    if (defaultBranch !== undefined)
      sql.exec(
        "INSERT OR REPLACE INTO meta VALUES ('default_branch', ?)",
        defaultBranch,
      );
    for (const b of branches)
      sql.exec("INSERT OR REPLACE INTO refs VALUES (?, ?, NULL)", b, SHA);
  });
}

/** A running job: a push to `ref`, or a pull request (`pr`) whose head is refs/pull/<n>/head. */
async function job(
  stub: Stub,
  ref: string,
  pr?: { number: number; baseRef: string; fork?: boolean },
): Promise<number> {
  const event = pr !== undefined ? "pull_request" : "push";
  const at = pr !== undefined ? `refs/pull/${pr.number}/head` : ref;
  const dispatchId = await runInDurableObject(
    stub,
    (_: Repo, state) =>
      new CiStore(state.storage, env, REPO).newDispatch({
        repo: REPO,
        sha: SHA,
        ref: at,
        actor: "bob",
        event,
        ...(pr !== undefined
          ? {
              pr: {
                number: pr.number,
                baseRef: pr.baseRef,
                baseSha: SHA,
                headRef: "feature",
                action: "opened",
                ...(pr.fork === undefined ? {} : { fork: pr.fork }),
              },
            }
          : {}),
      }).dispatchId,
  );
  const register = (id: string, runId?: number) =>
    stub
      .ci("register", {
        repo: REPO,
        dispatchId: id,
        ...(runId !== undefined ? { runId } : {}),
        workflowPath: ".github/workflows/ci.yml",
        workflowName: "CI",
        sha: SHA,
        ref: at,
        event,
        actor: "bob",
        jobs: [{ key: "build", name: "build", needs: [] }],
      })
      .then(
        (v) =>
          v as {
            runId: number;
            jobIds: Record<string, number>;
            approval?: string;
          },
      );
  let reg = await register(dispatchId);
  if (reg.approval === "required") {
    // A fork's run from someone who can't write waits for a writer (#62): approve it, and the runner registers it again.
    const ok = (await stub.ci("approve", {
      repo: REPO,
      id: reg.runId,
      actor: { login: "alice", type: "User" },
    })) as { dispatch: { dispatchId: string } };
    reg = await register(ok.dispatch.dispatchId, reg.runId);
  }
  const { build } = reg.jobIds;
  assert(build !== undefined, "no build job registered");
  await stub.ci("jobUpdate", {
    repo: REPO,
    id: build,
    update: { status: "in_progress", steps: [] },
  });
  return build;
}

const ci = (stub: Stub, op: string, args: Record<string, unknown>) =>
  stub.ci(op, { repo: REPO, ...args }) as Promise<JsonObject>;

/** A cache entry's id: a number, or the answer isn't one. */
function idOf(entry: JsonObject): number {
  if (typeof entry.id !== "number")
    throw new Error(`no id: ${JSON.stringify(entry)}`);
  return entry.id;
}

/** A cacheList answer's entries. */
function cachesOf(out: JsonObject): JsonObject[] {
  const list = out.actions_caches;
  if (!Array.isArray(list))
    throw new Error(`no actions_caches: ${JSON.stringify(out)}`);
  return list.map((c) => {
    if (!isJsonObject(c)) throw new Error(`not a cache: ${JSON.stringify(c)}`);
    return c;
  });
}

/** Reserve and complete an entry of `size` bytes. */
async function save(
  stub: Stub,
  jobId: number,
  key: string,
  size = 10,
  version = V,
) {
  const r = await ci(stub, "cacheReserve", { jobId, key, version, size });
  if (r.$error !== undefined) return r;
  const d = await ci(stub, "cacheDone", { id: r.id, jobId, size });
  return { ...r, ...d };
}
const lookup = (stub: Stub, jobId: number, keys: string[], version = V) =>
  ci(stub, "cacheLookup", { jobId, keys, version });

describe("actions/cache scopes", () => {
  it("a branch writes its own scope and reads its own, then the default branch's", async () => {
    const stub = await fresh();
    await git(stub, [
      "refs/heads/main",
      "refs/heads/feature",
      "refs/heads/other",
    ]);
    const main = await job(stub, "refs/heads/main");
    expect((await save(stub, main, "deps-1")).scope).toBe("refs/heads/main");
    const other = await job(stub, "refs/heads/other");
    await save(stub, other, "deps-other");

    const feature = await job(stub, "refs/heads/feature");
    expect((await lookup(stub, feature, ["deps-1"])).hit).toMatchObject({
      key: "deps-1",
      scope: "refs/heads/main",
      exact: true,
    });
    // Another branch's entries are never read.
    expect((await lookup(stub, feature, ["deps-other"])).hit).toBeNull();
    // Its own entry wins over the default branch's, for the same key.
    expect((await save(stub, feature, "deps-1")).scope).toBe(
      "refs/heads/feature",
    );
    expect((await lookup(stub, feature, ["deps-1"])).hit).toMatchObject({
      scope: "refs/heads/feature",
    });
    // Another version (other paths) is another cache.
    expect(
      (await lookup(stub, feature, ["deps-1"], "c".repeat(64))).hit,
    ).toBeNull();
  });

  it("the default branch is read live: the chosen one while it exists, else main", async () => {
    const stub = await fresh();
    await git(
      stub,
      ["refs/heads/main", "refs/heads/trunk", "refs/heads/feature"],
      "refs/heads/trunk",
    );
    await save(stub, await job(stub, "refs/heads/trunk"), "k-trunk");
    await save(stub, await job(stub, "refs/heads/main"), "k-main");
    const f = await job(stub, "refs/heads/feature");
    expect((await lookup(stub, f, ["none", "k-"])).hit).toMatchObject({
      key: "k-trunk",
    });
    await runInDurableObject(stub, (_: Repo, state) =>
      state.storage.sql.exec(
        "DELETE FROM refs WHERE name = 'refs/heads/trunk'",
      ),
    );
    expect((await lookup(stub, f, ["none", "k-"])).hit).toMatchObject({
      key: "k-main",
    });
  });

  it("a pull request, fork or not, writes only refs/pull/<n>/head and reads its base and the default branch", async () => {
    for (const fork of [false, true]) {
      const stub = await fresh();
      await git(stub, [
        "refs/heads/main",
        "refs/heads/dev",
        "refs/heads/other",
      ]);
      await save(stub, await job(stub, "refs/heads/dev"), "base-1");
      await save(stub, await job(stub, "refs/heads/main"), "def-1");
      await save(stub, await job(stub, "refs/heads/other"), "other-1");
      const pr = await job(stub, "", { number: 7, baseRef: "dev", fork });
      const w = await save(stub, pr, "base-1");
      expect(w.scope).toBe("refs/pull/7/head");
      expect((await lookup(stub, pr, ["def-1"])).hit).toMatchObject({
        scope: "refs/heads/main",
      });
      expect((await lookup(stub, pr, ["other-1"])).hit).toBeNull();

      // What the pull request wrote is invisible to its base, the default branch, and other pull requests.
      for (const j of [
        await job(stub, "refs/heads/dev"),
        await job(stub, "refs/heads/main"),
        await job(stub, "", { number: 8, baseRef: "dev" }),
      ]) {
        expect((await lookup(stub, j, ["base-1"])).hit).not.toMatchObject({
          scope: "refs/pull/7/head",
        });
      }
      expect(
        cachesOf(
          await ci(stub, "cacheList", {
            ref: "refs/heads/dev",
            limit: 30,
            offset: 0,
          }),
        ).map((c) => c.key),
      ).toEqual(["base-1"]);
    }
  });

  it("restore keys match as prefixes, newest first; the primary key only exactly", async () => {
    const stub = await fresh();
    await git(stub, ["refs/heads/main"]);
    const j = await job(stub, "refs/heads/main");
    await save(stub, j, "npm-linux-aaa");
    await save(stub, j, "npm-linux-bbb");
    await save(stub, j, "npm-mac-ccc");
    expect((await lookup(stub, j, ["npm-linux"])).hit).toBeNull();
    expect(
      (await lookup(stub, j, ["npm-linux-zzz", "npm-linux-"])).hit,
    ).toMatchObject({ key: "npm-linux-bbb", exact: false });
    expect(
      (await lookup(stub, j, ["npm-linux-aaa", "npm-"])).hit,
    ).toMatchObject({ key: "npm-linux-aaa", exact: true });
    expect((await lookup(stub, j, ["x", "npm-"])).hit).toMatchObject({
      key: "npm-mac-ccc",
    });
    expect((await lookup(stub, j, ["a,b"])).$error).toBe(400);
  });

  it("entries are immutable, a finished run can't use the cache, and a short upload is refused", async () => {
    const stub = await fresh();
    await git(stub, ["refs/heads/main"]);
    const j = await job(stub, "refs/heads/main");
    await save(stub, j, "k");
    expect((await save(stub, j, "k")).$error).toBe(409);
    const r = await ci(stub, "cacheReserve", {
      jobId: j,
      key: "short",
      version: V,
      size: 100,
    });
    expect(
      (await ci(stub, "cacheDone", { id: r.id, jobId: j, size: 99 })).$error,
    ).toBe(400);
    expect((await lookup(stub, j, ["short"])).hit).toBeNull();
    // Another job can't complete this one's upload.
    const r2 = await ci(stub, "cacheReserve", {
      jobId: j,
      key: "mine",
      version: V,
      size: 5,
    });
    expect(
      (await ci(stub, "cacheDone", { id: r2.id, jobId: j + 1000, size: 5 }))
        .$error,
    ).toBe(404);

    await stub.ci("jobUpdate", {
      repo: REPO,
      id: j,
      update: { status: "completed", conclusion: "success", steps: [] },
    });
    expect((await lookup(stub, j, ["k"])).$error).toBe(409);
    expect(
      (
        await ci(stub, "cacheReserve", {
          jobId: j,
          key: "late",
          version: V,
          size: 1,
        })
      ).$error,
    ).toBe(409);
  });
});

describe("actions/cache's size cap", () => {
  it("is checked at reservation: the least recently used entries are evicted, or it's refused", async () => {
    const stub = await fresh();
    await git(stub, ["refs/heads/main"]);
    expect(await ci(stub, "cachePolicy", { bytes: 100 })).toMatchObject({
      repo_cache_size_limit_in_bytes: 100,
    });
    const j = await job(stub, "refs/heads/main");
    const a = await save(stub, j, "a", 40);
    const b = await save(stub, j, "b", 40);
    await lookup(stub, j, ["a"]); // a is now the more recently used
    await new Promise((r) => setTimeout(r, 5));
    const c = await save(stub, j, "c", 40);
    expect(c.evicted).toEqual([`ci/r42/cache/${idOf(b)}`]);
    expect((await lookup(stub, j, ["b"])).hit).toBeNull();
    expect((await lookup(stub, j, ["a"])).hit).toMatchObject({ id: a.id });
    expect((await ci(stub, "cacheUsage", {})).active_caches_size_in_bytes).toBe(
      80,
    );
    expect(
      (
        await ci(stub, "cacheReserve", {
          jobId: j,
          key: "huge",
          version: V,
          size: 101,
        })
      ).$error,
    ).toBe(413);
    // An upload in progress holds its space: two at once can't both fit.
    await ci(stub, "cacheReserve", {
      jobId: j,
      key: "p1",
      version: V,
      size: 100,
    });
    expect(
      (
        await ci(stub, "cacheReserve", {
          jobId: j,
          key: "p2",
          version: V,
          size: 1,
        })
      ).$error,
    ).toBe(413);
    expect((await ci(stub, "cachePolicy", { bytes: 0 })).$error).toBe(422);
  });

  it("the API lists, filters, and deletes (handing back the R2 keys)", async () => {
    const stub = await fresh();
    await git(stub, ["refs/heads/main", "refs/heads/dev"]);
    await save(stub, await job(stub, "refs/heads/main"), "k-1");
    const d = await save(stub, await job(stub, "refs/heads/dev"), "k-1");
    const all = await ci(stub, "cacheList", { limit: 30, offset: 0 });
    expect(all.total_count).toBe(2);
    expect(cachesOf(all)[0]).toMatchObject({
      ref: anyString,
      key: "k-1",
      version: V,
      size_in_bytes: 10,
    });
    const gone = await ci(stub, "cacheDelete", {
      key: "k-1",
      ref: "refs/heads/dev",
    });
    expect(gone.keys).toEqual([`ci/r42/cache/${idOf(d)}`]);
    expect(
      (await ci(stub, "cacheList", { limit: 30, offset: 0 })).total_count,
    ).toBe(1);
    expect((await ci(stub, "cacheDelete", { id: d.id })).$error).toBe(404);
  });

  it("a delete by key takes at most 1000 a call and says how many remain", async () => {
    const stub = await fresh();
    await git(stub, ["refs/heads/main"]);
    const d = await save(stub, await job(stub, "refs/heads/main"), "many");
    // 1004 entries under one key: the saved one, cloned in SQL (saving each would take minutes).
    await runInDurableObject(stub, (_: Repo, state) => {
      const cols = state.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(ci_caches)")
        .toArray()
        .map((c) => c.name)
        .filter((c) => c !== "id")
        .join(", ");
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1003)
         INSERT INTO ci_caches (${cols}) SELECT ${cols} FROM ci_caches, n WHERE id = ?`,
        d.id,
      );
    });
    const first = await ci(stub, "cacheDelete", { key: "many" });
    expect([(first.keys as unknown[]).length, first.remaining]).toEqual([
      1000, 4,
    ]);
    const rest = await ci(stub, "cacheDelete", { key: "many" });
    expect([(rest.keys as unknown[]).length, rest.remaining]).toEqual([4, 0]);
    expect((await ci(stub, "cacheDelete", { key: "many" })).$error).toBe(404);
  });
});
