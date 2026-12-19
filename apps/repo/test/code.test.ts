// The surfaces' code reads on repo, end to end in the Workers runtime, through the typed client:
// RepoService checks the surface's claim, resolves the name and forwards to the repository's
// RepoDomain, which authorizes the reader, resolves refs by name, fills in Repo state and calls
// the engine under a code grant (a fake on its port, recording each call); for a blob it plans
// the call and RepoService makes it (a fake on the service's port).
import { actOf } from "./fixtures/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  Fetcher,
} from "@cloudflare/workers-types";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { beforeAll, describe, expect, it } from "vitest";
import type {
  CodeAction,
  CodeActions,
  CodeGranted,
  CodeRequest,
  CodeResult,
  Granted,
} from "@githost/engine/contract";
import {
  importIssuerKeys,
  openClaims,
  packsDigest,
  type Principal,
} from "@githost/lib/claims";
import { codeClient } from "../src/code/code-client.ts";
import { MAX_TIPS } from "../src/code/code-ops.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import type { EnginePort } from "../src/packs/engine-port.ts";
import type { CodeBytes, SurfaceAccess } from "../src/packs/packs.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import * as Rules from "./fixtures/rules.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { unusedForks } from "./fixtures/forks-port.ts";
import { listPack } from "./fixtures/packs.ts";
import { testSeal } from "./seal.ts";

/** Whatever packs the fixture lists: what a check is made against, beside the ids it names. */
const ANY_KEYS: unknown = expect.any(Array);

const MAIN = "2".repeat(40);
const DEV = "3".repeat(40);
const TAG = "5".repeat(40);
const TAGGED = "6".repeat(40);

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

/** The engine's JSON calls from the Domain, and what it answers each action. */
interface DomainCall {
  readonly granted: CodeGranted;
  readonly action: CodeAction;
  readonly params: Engine.Params;
}

type Answering = (
  action: CodeAction,
  params: Engine.Params,
) => Engine.Answer<unknown>;

/** A repository in the directory and its RepoDomain, with refs, a pack, and the engine faked. */
async function repository(
  repoId: number,
  name: string,
  visibility: Repo.Visibility,
  refs: readonly (readonly [string, string, string | null])[],
  answering: Answering,
): Promise<DomainCall[]> {
  const calls: DomainCall[] = [];
  await addRepo(env.directory, { ownerId: 11, owner: "acme", repoId, name });
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(),
      engine: {
        code<T>(
          granted: CodeGranted,
          action: CodeAction,
          params: Engine.Params,
        ) {
          calls.push({ granted, action, params });
          // The fake's answers are the engine's JSON, which the caller types.
          return Promise.resolve(answering(action, params) as Engine.Answer<T>);
        },
        receiveNothing: () => Promise.reject(new Error("not a code read")),
        listPacks: () => Promise.reject(new Error("not a code read")),
        deletePacks: () => Promise.reject(new Error("not a code read")),
        putPack: () => Promise.reject(new Error("not a code read")),
        putRoots: () => Promise.reject(new Error("not a code read")),
        startJob: () => Promise.reject(new Error("not a code read")),
        revive: () => Promise.reject(new Error("not a code read")),
        adopt: () => Promise.reject(new Error("not a code read")),
        searchCode: () => Promise.reject(new Error("not a code read")),
        logRange: () => Promise.reject(new Error("not a code read")),
        logParts: () => Promise.reject(new Error("not a code read")),
        deleteLogs: () => Promise.reject(new Error("not a code read")),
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
      name,
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  await runInDurableObject(
    stub(repoId),
    (_: RepoDomain, state: DurableObjectState) => {
      const sql = state.storage.sql;
      for (const [ref, oid, peeled] of refs)
        sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, ?)",
          ref,
          oid,
          peeled,
        );
      listPack(
        sql,
        {
          key: `r${String(repoId)}/1700000000001-p1.pack`,
          objects: 10,
          bytes: 1000,
          duplicates: 0,
          agent: "acme",
          cut: null,
          merged: null,
        },
        1,
      );
      Rules.put(sql, "main", null, 11, 1);
    },
  );
  return calls;
}

/** api's code claim, on the owner's seal or for no one. */
async function surfaceClaim(signedIn: boolean): Promise<string> {
  if (!signedIn)
    return testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "code", anonymous: true },
    });
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: OWNER,
  });
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "code", on: seal },
  });
}

/** The service's engine: only a stream's call, recorded. */
function serviceEngine(calls: CodeRequest[]): EnginePort {
  const unused = (): Promise<never> =>
    Promise.reject(new Error("not a code read"));
  return {
    domain: {
      receivePack: unused,
      follow: async () => "unknown" as const,
      uploadPack: unused,
      tail: unused,
      importPack: unused,
      code: (_, req): Promise<CodeResult> => {
        calls.push(req);
        if (req.params.path === "missing.txt")
          return Promise.resolve({
            kind: "json",
            status: 404,
            value: { error: "file not found" },
          });
        return Promise.resolve({
          kind: "stream",
          status: 200,
          type: "application/octet-stream",
          body: new Response("hello\n").body,
          oid: "7".repeat(40),
          size: 6,
          ref: null,
        });
      },
    },
    service: { concat: unused },
    reader: {
      follow: async () => "unknown" as const,
      uploadPack: () => Promise.reject(new Error("not a reader call")),
    },
  };
}

/** RepoService as a surface's binding: the Worker's handler, with the service's engine faked. */
function access(claim: string, engine: EnginePort): SurfaceAccess {
  const RepoService: Fetcher = {
    fetch: (input: string, init?: RequestInit) =>
      handleRepoService(new Request(input, init), env, { engine }),
    connect() {
      throw new Error("RepoService takes no sockets");
    },
  };
  return { RepoService, claim };
}

/** A stream's bytes as text, read as a surface reads them. */
async function textOf(body: CodeBytes): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    if (value !== undefined) text += decoder.decode(value, { stream: true });
  }
}

async function grantOf(g: Granted): Promise<unknown> {
  const keys = await importIssuerKeys(
    TEST_KEYS.principalPublic,
    TEST_KEYS.servicePublic,
  );
  const opened = await openClaims(g.grant, {
    keys,
    self: "engine",
    now: Date.now(),
  });
  expect(opened.claims).toMatchObject({ digest: await packsDigest(g.scope) });
  return opened.claims;
}

const engineCommit = (oid: string, sessions?: string[]) => ({
  oid,
  tree: "9".repeat(40),
  parents: [],
  author: { name: "A", email: "a@example.com", at: 1 },
  committer: { name: "A", email: "a@example.com", at: 1 },
  message: "m",
  ...(sessions !== undefined ? { sessions } : {}),
});

const REFS = [
  ["refs/heads/main", MAIN, null],
  ["refs/heads/dev", DEV, null],
  ["refs/tags/v1", TAG, TAGGED],
] as const;

describe("RepoService /code", () => {
  let owner: string;
  let stranger: string;
  beforeAll(async () => {
    owner = await surfaceClaim(true);
    stranger = await surfaceClaim(false);
  });

  it("grants a code read its hidden packs as lazy, and none once a ref's move may reach them", async () => {
    const calls = await repository(3191, "lazy", "private", REFS, () => ({
      ok: true,
      value: {
        commit: MAIN,
        path: "",
        entries: [],
        truncated: false,
        total: 0,
      },
    }));
    const visible = "r3191/1700000000001-p1.pack";
    const hidden = "r3191/1700000000002-p2.pack";
    await runInDurableObject(
      stub(3191),
      (_: RepoDomain, state: DurableObjectState) => {
        listPack(
          state.storage.sql,
          {
            key: hidden,
            objects: 20,
            bytes: 2000,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
            hidden: true,
          },
          2,
        );
      },
    );
    // Each read at its own path: the code cache would answer a second read of the same.
    const read = async (path: string): Promise<DomainCall> => {
      calls.length = 0;
      await codeClient.read(access(owner, serviceEngine([])), {
        repo: { owner: "acme", name: "lazy" },
        action: "tree",
        params: { path },
      });
      const [call] = calls;
      if (call === undefined) throw new Error("no code call");
      return call;
    };
    // Every live pack is granted; the hidden one is filled only if the read names what it alone holds.
    const first = await read("lazy-first");
    expect(first.granted.scope.keys).toEqual([visible, hidden]);
    expect(first.granted.lazy).toEqual([hidden]);
    // An API write (a web commit, a merge, a revert) moves a ref through applyRefs, which marks the
    // hidden packs: the new tip may reach into one, so a cold read fills them all again.
    await runInDurableObject(
      stub(3191),
      (_: RepoDomain, state: DurableObjectState) => {
        ReclaimOps.noteHidden(
          state.storage.sql,
          { kept: false, moved: true },
          Date.now(),
        );
      },
    );
    const moved = await read("lazy-moved");
    expect(moved.granted.scope.keys).toEqual([visible, hidden]);
    expect(moved.granted.lazy).toEqual([]);
  });

  it("answers tree at HEAD's branch under a code grant for the reader", async () => {
    const calls = await repository(3101, "tree", "private", REFS, () => ({
      ok: true,
      value: {
        commit: MAIN,
        path: "",
        entries: [],
        truncated: false,
        total: 0,
      },
    }));
    const out = await codeClient.read(access(owner, serviceEngine([])), {
      repo: { owner: "acme", name: "tree" },
      action: "tree",
      params: {},
    });
    expect(out).toEqual({
      ok: true,
      value: {
        ref: "refs/heads/main",
        commit: MAIN,
        path: "",
        entries: [],
        truncated: false,
        total: 0,
      },
    });
    expect(calls.map((c) => [c.action, c.params])).toEqual([
      ["tree", { commit: MAIN, path: "", recursive: false, limit: 10_000 }],
    ]);
    const [call] = calls;
    if (call === undefined) throw new Error("no engine call");
    expect(call.granted.scope).toEqual({
      read: ["r3101"],
      keys: ["r3101/1700000000001-p1.pack"],
      forget: [],
    });
    expect(await grantOf(call.granted)).toMatchObject({
      kind: "packs",
      purpose: "code",
      for: 11,
      repo: "r3101",
      write: null,
    });
  });

  it("answers each entry's last commit in one bounded walk: a folder at a ref, names passed on, unreached names absent", async () => {
    const calls = await repository(3122, "rows", "public", REFS, () => ({
      ok: true,
      value: {
        entries: { "a.txt": TAGGED },
        commits: { [TAGGED]: engineCommit(TAGGED, []) },
        complete: false,
        scanned: 5_000,
        before: 1_000,
      },
    }));
    const out = await codeClient.read(access(stranger, serviceEngine([])), {
      repo: { owner: "acme", name: "rows" },
      action: "treeCommits",
      params: { path: "docs", names: ["a.txt", "b.txt"] },
    });
    expect(calls.map((c) => [c.action, c.params])).toEqual([
      [
        "tree-commits",
        { commit: MAIN, path: "docs", names: ["a.txt", "b.txt"] },
      ],
    ]);
    expect(out).toEqual({
      ok: true,
      value: {
        ref: "refs/heads/main",
        commit: MAIN,
        entries: { "a.txt": TAGGED },
        commits: {
          [TAGGED]: {
            oid: TAGGED,
            parents: [],
            author: { name: "A", email: "a@example.com", at: 1 },
            committer: { name: "A", email: "a@example.com", at: 1 },
            message: "m",
            tree: "9".repeat(40),
            pushedBy: null,
            provenance: {
              pushed_by: null,
              on_behalf_of: null,
              chain: [],
              chain_ids: [],
              sessions: [],
            },
          },
        },
        complete: false,
        scanned: 5_000,
        before: 1_000,
      },
    });
    // A names list that isn't one is the caller's 400, before the engine: sent raw, as a client
    // the typed one can't be would send it.
    const a = access(stranger, serviceEngine([]));
    const bad = await a.RepoService.fetch(
      "https://repo.local/code/treeCommits",
      {
        method: "POST",
        headers: {
          ...formatAuthorization(a.claim),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          repo: { owner: "acme", name: "rows" },
          params: { names: "a.txt" },
        }),
      },
    );
    expect(await bad.json()).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(1);
  });

  it("keeps an answer: the engine answers a read once, again after a repack's swap, and a refused reader reaches neither it nor the cache", async () => {
    const calls = await repository(3120, "cached", "private", REFS, () => ({
      ok: true,
      value: {
        commit: MAIN,
        path: "",
        entries: [],
        truncated: false,
        total: 0,
      },
    }));
    const read = (claim: string) =>
      codeClient.read(access(claim, serviceEngine([])), {
        repo: { owner: "acme", name: "cached" },
        action: "tree",
        params: {},
      });
    const first = await read(owner);
    expect(await read(owner)).toEqual(first);
    expect(calls).toHaveLength(1);
    const kept = async () =>
      (await env.reads.list({ prefix: "code/3120/" })).keys.map((k) => k.name);
    expect(await kept()).toHaveLength(1);
    // A swap dropped packs: what only they held may be gone, so the engine is asked again.
    await runInDurableObject(
      stub(3120),
      (_: RepoDomain, state: DurableObjectState) => {
        PacksSql.bumpCacheEpoch(state.storage.sql);
      },
    );
    expect(await read(owner)).toEqual(first);
    expect(calls).toHaveLength(2);
    expect(await kept()).toHaveLength(2);
    // The gate comes first: a stranger is refused before the cache or the engine.
    expect(await read(stranger)).toMatchObject({ refused: "auth" });
    expect(calls).toHaveLength(2);
    expect(await kept()).toHaveLength(2);
  });

  it("pages diff's files from the merge base, refs resolved, and keeps perPage 0 for the sums alone", async () => {
    const answer = {
      mergeBase: MAIN,
      files: [],
      totalFiles: 0,
      additions: 0,
      deletions: 0,
    };
    const calls = await repository(3110, "diff", "private", REFS, () => ({
      ok: true,
      value: answer,
    }));
    const read = (params: CodeActions["diff"]["params"]) =>
      codeClient.read(access(owner, serviceEngine([])), {
        repo: { owner: "acme", name: "diff" },
        action: "diff",
        params,
      });
    expect(
      await read({ base: "main", head: "main", page: 2, stats: true }),
    ).toEqual({ ok: true, value: answer });
    await read({ head: "main", perPage: 0, stats: true });
    await read({ head: "main", perPage: 500 });
    expect(calls.map((c) => [c.action, c.params])).toEqual([
      [
        "diff",
        {
          head: MAIN,
          base: MAIN,
          page: 2,
          perPage: 100,
          stats: true,
          hl: false,
        },
      ],
      ["diff", { head: MAIN, page: 1, perPage: 0, stats: true, hl: false }],
      ["diff", { head: MAIN, page: 1, perPage: 100, stats: false, hl: false }],
    ]);
  });

  it("never answers a diff with whitespace hidden where the ordinary one was asked, or the other way, in either order", async () => {
    // The engine's two answers differ as a re-indented block's would: 80 lines, or the one.
    const file = (lines: number) => ({
      mergeBase: MAIN,
      files: [{ path: "a.ts", additions: lines / 2, deletions: lines / 2 }],
      totalFiles: 1,
    });
    const calls = await repository(3113, "ws", "private", REFS, (action, p) => {
      const files = file(p.ignoreWhitespace === true ? 2 : 80);
      return {
        ok: true,
        value:
          action === "commit"
            ? { ...engineCommit(MAIN), tree: "9".repeat(40), ...files }
            : action === "compare"
              ? { ...files, commits: [] }
              : files,
      };
    });
    const read = (action: "diff" | "compare" | "commit", hidden: boolean) =>
      codeClient.read(access(owner, serviceEngine([])), {
        repo: { owner: "acme", name: "ws" },
        action,
        params: {
          ...(action === "commit"
            ? { oid: MAIN }
            : { base: "main", head: "main" }),
          ...(hidden ? { ignoreWhitespace: true } : {}),
        },
      });
    const lines = async (
      action: "diff" | "compare" | "commit",
      hidden: boolean,
    ) => {
      const r = await read(action, hidden);
      return "ok" in r && r.ok
        ? (r.value as ReturnType<typeof file>).files[0]!.additions
        : r;
    };
    // Each kind of diff, the ordinary one first; then, from a fresh cache, the hidden one first.
    for (const action of ["diff", "compare", "commit"] as const) {
      expect([await lines(action, false), await lines(action, true)]).toEqual([
        40, 1,
      ]);
      expect([await lines(action, false), await lines(action, true)]).toEqual([
        40, 1,
      ]);
    }
    expect(calls).toHaveLength(6);
    for (const key of (await env.reads.list({ prefix: "code/3113/" })).keys)
      await env.reads.delete(key.name);
    for (const action of ["diff", "compare", "commit"] as const) {
      expect([await lines(action, true), await lines(action, false)]).toEqual([
        1, 40,
      ]);
      expect([await lines(action, true), await lines(action, false)]).toEqual([
        1, 40,
      ]);
    }
    expect(calls).toHaveLength(12);
    // Only a diff asked with whitespace hidden carries it: an ordinary one's params are as before.
    const shownFirst = ["absent", true];
    const hiddenFirst = [true, "absent"];
    expect(calls.map((c) => c.params.ignoreWhitespace ?? "absent")).toEqual([
      ...shownFirst,
      ...shownFirst,
      ...shownFirst,
      ...hiddenFirst,
      ...hiddenFirst,
      ...hiddenFirst,
    ]);
  });

  it("resolves a tag by its short name, peeled, and joins each commit's provenance: its push and its trailers", async () => {
    const calls = await repository(3102, "log", "public", REFS, () => ({
      ok: true,
      value: [engineCommit(TAGGED, ["https://example.com/s/1"])],
    }));
    // An agent's push brought TAGGED in, with its own session (the push option).
    await runInDurableObject(stub(3102), (_o, state) => {
      ProvenanceSql.recordCommits(
        state.storage.sql,
        [TAGGED],
        {
          act: actOf(2 ** 40 + 1, 11, { login: "acme/scout" }),
          reason: "push",
          session: "https://example.com/s/0",
        },
        7,
        5_000,
      );
    });
    const out = await codeClient.read(access(stranger, serviceEngine([])), {
      repo: { owner: "acme", name: "log" },
      action: "log",
      params: { ref: "v1", limit: 900 },
    });
    expect(calls.map((c) => c.params)).toEqual([
      { start: [TAGGED], limit: 500, after: null },
    ]);
    expect(out).toEqual({
      ok: true,
      value: [
        {
          oid: TAGGED,
          parents: [],
          author: { name: "A", email: "a@example.com", at: 1 },
          committer: { name: "A", email: "a@example.com", at: 1 },
          message: "m",
          tree: "9".repeat(40),
          pushedBy: { agent: "acme/scout", at: 5_000, seq: 7, ref: null },
          provenance: {
            pushed_by: {
              login: "acme/scout",
              id: 2 ** 40 + 1,
              type: "Bot",
              kind: "agent",
            },
            on_behalf_of: { login: "acme", id: 11 },
            chain: null,
            chain_ids: [11],
            sessions: [
              { url: "https://example.com/s/0", via: "push" },
              { url: "https://example.com/s/1", via: "trailer" },
            ],
          },
        },
      ],
    });
  });

  it("names the pull request that merged as each commit's landing", async () => {
    const MERGE = "e".repeat(40);
    const OTHER = "f".repeat(40);
    const landed = (oid: string, landedIn: string) => ({
      ...engineCommit(oid, []),
      landedIn,
    });
    const calls = await repository(3178, "landed", "public", REFS, () => ({
      ok: true,
      value: [landed(TAGGED, MERGE), landed(MAIN, OTHER)],
    }));
    await runInDurableObject(stub(3178), (_o, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO issue_numbers (number, kind, at) VALUES (7, 'pull', 1)",
      );
      sql.exec(
        "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (7, 1, 't', 11, 'none', 'closed', 1, 1)",
      );
      sql.exec(
        "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, merged_oid, merged_at, act) VALUES (7, 'fix', ?, 99, 'main', ?, ?, 1, 0)",
        TAGGED,
        MAIN,
        MERGE,
      );
    });
    const out = await codeClient.read(access(stranger, serviceEngine([])), {
      repo: { owner: "acme", name: "landed" },
      action: "log",
      params: { noMerges: true },
    });
    expect(calls.map((c) => c.params)).toEqual([
      { start: [MAIN], limit: 50, after: null, noMerges: true },
    ]);
    if (!("ok" in out) || !out.ok) throw new Error("log failed");
    // A merge a pull request merged as names it; one no pull request made names only the merge.
    expect(out.value.map((c) => [c.landedIn, c.landedPull])).toEqual([
      [MERGE, 7],
      [OTHER, undefined],
    ]);
  });

  it("shows a squash's trailers as carried by the squash, and nobody else's", async () => {
    await repository(3177, "squashed", "public", REFS, () => ({
      ok: true,
      value: [engineCommit(TAGGED, ["https://example.com/s/1"])],
    }));
    // A merge squashed a pull into TAGGED: its trailers are the pull's sessions.
    await runInDurableObject(stub(3177), (_o, state) => {
      ProvenanceSql.recordCommits(
        state.storage.sql,
        [TAGGED],
        {
          act: actOf(11, null, { login: "acme" }),
          reason: "merge",
          session: null,
        },
        7,
        5_000,
      );
      ProvenanceSql.markSquashed(state.storage.sql, TAGGED);
    });
    const out = await codeClient.read(access(stranger, serviceEngine([])), {
      repo: { owner: "acme", name: "squashed" },
      action: "log",
      params: { ref: "v1", limit: 1 },
    });
    expect(out).toMatchObject({
      ok: true,
      value: [
        {
          oid: TAGGED,
          provenance: {
            sessions: [{ url: "https://example.com/s/1", via: "squash" }],
          },
        },
      ],
    });
  });

  it("fails an unknown ref, an empty log, and passes on an engine refusal whole", async () => {
    const timeout = {
      error: "the walk took too long",
      cap: "commits",
      commitsTraversed: 9,
      ms: 5,
    };
    const calls = await repository(3103, "fails", "public", REFS, () => ({
      ok: false,
      status: 422,
      message: timeout.error,
      detail: timeout,
    }));
    const a = access(owner, serviceEngine([]));
    const repo = { owner: "acme", name: "fails" };
    expect(
      await codeClient.read(a, {
        repo,
        action: "tree",
        params: { ref: "nope" },
      }),
    ).toEqual({
      ok: false,
      status: 404,
      value: { message: "unknown ref nope" },
    });
    expect(
      await codeClient.read(a, { repo, action: "log", params: {} }),
    ).toEqual({ ok: false, status: 422, value: timeout });
    expect(
      await codeClient.read(a, {
        repo,
        action: "blame",
        params: { path: "a", ranges: [[3, 1]] },
      }),
    ).toEqual({
      ok: false,
      status: 400,
      value: { message: "ranges are 1-based, start <= end" },
    });
    expect(calls).toHaveLength(1);

    const empty = await repository(3104, "empty", "public", [], () => {
      throw new Error("an empty log asks no engine");
    });
    expect(
      await codeClient.read(a, {
        repo: { owner: "acme", name: "empty" },
        action: "log",
        params: {},
      }),
    ).toEqual({ ok: true, value: [] });
    expect(
      await codeClient.read(a, {
        repo: { owner: "acme", name: "empty" },
        action: "tree",
        params: {},
      }),
    ).toEqual({
      ok: false,
      status: 404,
      value: { message: "repository is empty" },
    });
    expect(empty).toEqual([]);
  });

  it("resolves an abbreviated id in one engine lookup over every pack, as git: one commit, none, or ambiguous", async () => {
    const OLD = "7".repeat(40);
    const TWINS = ["8888888a" + "0".repeat(32), "8888888b" + "0".repeat(32)];
    const found: Record<string, string[]> = {
      "7777777": [OLD],
      "8888888": TWINS,
      "2222222": [MAIN],
    };
    const calls = await repository(
      3192,
      "short",
      "public",
      REFS,
      (action, params) =>
        action === "prefix"
          ? {
              ok: true,
              value: {
                commits: Object.fromEntries(
                  (params.prefixes as string[]).map((p) => [p, found[p] ?? []]),
                ),
              },
            }
          : action === "compare"
            ? {
                ok: true,
                value: { commits: [], files: [], totalCommits: 0 },
              }
            : {
                ok: true,
                value: {
                  commit: params.commit,
                  path: "",
                  entries: [],
                  truncated: false,
                  total: 0,
                },
              },
    );
    const a = access(owner, serviceEngine([]));
    const repo = { owner: "acme", name: "short" };
    const tree = (ref: string) =>
      codeClient.read(a, { repo, action: "tree", params: { ref } });
    // A commit no ref is at, by seven digits: the engine finds it, and the read is checked as one
    // by its id.
    expect(await tree("7777777")).toMatchObject({
      ok: true,
      value: { ref: "7777777", commit: OLD },
    });
    expect(
      calls.map((c) => [c.action, c.params.prefixes ?? c.params.commit]),
    ).toEqual([
      ["prefix", ["7777777"]],
      ["tree", OLD],
    ]);
    expect(calls[0]?.params.readable).toBeDefined();
    expect(calls[1]?.params.readable).toMatchObject({ ids: [OLD] });
    // Two commits share it: git's ambiguity, naming both.
    expect(await tree("8888888")).toEqual({
      ok: false,
      status: 422,
      value: {
        message: `short SHA 8888888 is ambiguous: it could be any of ${TWINS.join(", ")}`,
      },
    });
    // Upper case too, as git takes it.
    expect(await tree("7777777".toUpperCase())).toMatchObject({
      ok: true,
      value: { commit: OLD },
    });
    expect(await tree("9999999")).toEqual({
      ok: false,
      status: 404,
      value: { message: "unknown ref 9999999" },
    });
    // A compare's two abbreviations are one lookup; a ref's name is never one.
    calls.length = 0;
    await codeClient.read(a, {
      repo,
      action: "compare",
      params: { base: "2222222", head: "7777777" },
    });
    await tree("main");
    expect(calls.map((c) => [c.action, c.params.prefixes ?? null])).toEqual([
      ["prefix", ["2222222", "7777777"]],
      ["compare", null],
      ["tree", null],
    ]);
  });

  it("says 404 for an object the caller named that's gone, and 502 for one a ref still names", async () => {
    const gone = "5".repeat(40);
    const absent = (id: string): string =>
      `An object with id ${id} could not be found`;
    await repository(3990, "gone", "public", REFS, (action, params) => {
      const id = Object.values(params).find((v) => v === gone || v === MAIN);
      throw new HttpError({
        status: 502,
        type: "engine",
        message: `engine: ${action}: ${absent(String(id))}`,
      });
    });
    const engine = serviceEngine([]);
    const a = access(stranger, {
      ...engine,
      domain: {
        ...engine.domain,
        code: (_, req): Promise<CodeResult> =>
          Promise.resolve({
            kind: "json",
            status: 500,
            value: { error: absent(String(req.params.commit)) },
          }),
      },
    });
    const repo = { owner: "acme", name: "gone" };
    const told = {
      ok: false,
      status: 404,
      value: {
        message: `no object ${gone} in this repository: it was never pushed here, or it's gone`,
      },
    };
    const contents = (ref: string) =>
      codeClient.read(a, { repo, action: "contents", params: { ref } });
    const blob = (ref: string) =>
      codeClient.stream(a, {
        repo,
        action: "blob",
        params: { ref, path: "a.txt" },
      });
    expect(await contents(gone)).toEqual(told);
    expect(await blob(gone)).toEqual(told);
    // The repository's own tip missing is its fault, never "not found".
    await expect(contents("main")).rejects.toMatchObject({ status: 502 });
    await expect(blob("main")).rejects.toMatchObject({ status: 502 });
  });

  it("refuses a stranger a private repository, and anyone a missing one", async () => {
    const calls = await repository(3105, "secret", "private", REFS, () => {
      throw new Error("a refused read asks no engine");
    });
    const req = {
      repo: { owner: "acme", name: "secret" },
      action: "tree",
      params: {},
    } as const;
    expect(
      await codeClient.read(access(stranger, serviceEngine([])), req),
    ).toMatchObject({ refused: "auth" });
    expect(
      await codeClient.read(access(owner, serviceEngine([])), {
        ...req,
        repo: { owner: "acme", name: "nowhere" },
      }),
    ).toEqual({ refused: "not-found", message: "repository not found" });
    expect(calls).toEqual([]);
  });

  it("pages branches with the default first and protection, and tags peeled", async () => {
    const calls = await repository(
      3106,
      "branches",
      "public",
      REFS,
      (action) => ({
        ok: true,
        value: {
          total: 2,
          branches: [
            {
              name: action === "branches" ? "refs/heads/main" : "refs/tags/v1",
              oid: MAIN,
              author: { name: "A", email: "a@example.com", at: 1 },
              committedAt: 1000,
              ahead: null,
              behind: null,
              countsCapped: false,
              aheadCapped: false,
              behindCapped: false,
            },
          ],
        },
      }),
    );
    const a = access(owner, serviceEngine([]));
    const repo = { owner: "acme", name: "branches" };
    const branches = await codeClient.read(a, {
      repo,
      action: "branches",
      params: { perPage: 1 },
    });
    expect(branches).toMatchObject({
      ok: true,
      value: {
        default: "refs/heads/main",
        total: 2,
        page: 1,
        perPage: 1,
        branches: [{ name: "refs/heads/main", protected: true }],
      },
    });
    const tags = await codeClient.read(a, { repo, action: "tags", params: {} });
    expect(tags).toMatchObject({
      ok: true,
      value: { default: null, branches: [{ protected: false }] },
    });
    // A filter sends only the branches whose name past refs/heads/ contains it, ignoring case.
    await codeClient.read(a, {
      repo,
      action: "branches",
      params: { q: " DE " },
    });
    expect(calls.map((c) => [c.action, c.params])).toEqual([
      [
        "branches",
        {
          base: MAIN,
          default: "refs/heads/main",
          tips: [
            ["refs/heads/dev", DEV],
            ["refs/heads/main", MAIN],
          ],
          page: 1,
          perPage: 1,
        },
      ],
      [
        "branches",
        {
          base: null,
          default: null,
          tips: [["refs/tags/v1", TAGGED]],
          page: 1,
          perPage: 30,
        },
      ],
      [
        "branches",
        {
          base: MAIN,
          default: "refs/heads/main",
          tips: [["refs/heads/dev", DEV]],
          page: 1,
          perPage: 30,
        },
      ],
    ]);
  });

  it("sends the engine at most MAX_TIPS branches, the default and the latest pushed, and answers the true total and how many it listed", async () => {
    const many = Array.from(
      { length: MAX_TIPS + 1 },
      (_, i) =>
        ["refs/heads/b" + String(i).padStart(5, "0"), DEV, null] as const,
    );
    const calls = await repository(
      3190,
      "wide",
      "public",
      [["refs/heads/main", MAIN, null], ...many],
      (_action, params) => ({
        ok: true,
        // The engine counts what it was sent.
        value: {
          total: Array.isArray(params["tips"]) ? params["tips"].length : 0,
          branches: [],
        },
      }),
    );
    await runInDurableObject(
      stub(3190),
      (_: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO ref_log (ref, old, new, act, at) VALUES ('refs/heads/b05000', ?, ?, 0, 1)",
          MAIN,
          DEV,
        );
      },
    );
    const out = await codeClient.read(access(owner, serviceEngine([])), {
      repo: { owner: "acme", name: "wide" },
      action: "branches",
      params: {},
    });
    expect(out).toMatchObject({
      ok: true,
      value: { total: MAX_TIPS + 2, listed: MAX_TIPS },
    });
    const tips = calls[0]?.params["tips"];
    expect(Array.isArray(tips) ? tips.length : -1).toBe(MAX_TIPS);
    // main and the last pushed, b05000, are kept, though both come past the cut by name.
    expect(tips).toContainEqual(["refs/heads/main", MAIN]);
    expect(tips).toContainEqual(["refs/heads/b05000", DEV]);
    expect(tips).not.toContainEqual(["refs/heads/b04999", DEV]);
  });

  it("routes markdown with the repository's name for its references", async () => {
    const calls = await repository(3107, "md", "public", REFS, () => ({
      ok: true,
      value: { html: ["<p>hi</p>\n"] },
    }));
    const out = await codeClient.read(access(owner, serviceEngine([])), {
      repo: { owner: "acme", name: "md" },
      action: "markdown",
      params: { docs: ["hi"], refs: { issues: { "1": false }, accounts: {} } },
    });
    expect(out).toEqual({ ok: true, value: { html: ["<p>hi</p>\n"] } });
    expect(calls.map((c) => c.params)).toEqual([
      {
        docs: ["hi"],
        shas: [],
        refs: { issues: { "1": false }, accounts: {}, full: "acme/md" },
      },
    ]);
  });

  it("answers contents at a ref, at most CONTENTS_DIR_MAX entries, and git/trees by a tree's id or a ref's commit", async () => {
    const calls = await repository(
      3130,
      "contents",
      "private",
      REFS,
      (action) => ({
        ok: true,
        value:
          action === "contents"
            ? {
                type: "dir",
                name: "",
                path: "docs",
                oid: "d".repeat(40),
                entries: [],
                truncated: false,
                total: 0,
              }
            : { sha: "d".repeat(40), url: "u", tree: [], truncated: false },
      }),
    );
    const a = access(owner, serviceEngine([]));
    const repo = { owner: "acme", name: "contents" };
    const listed = await codeClient.read(a, {
      repo,
      action: "contents",
      params: { ref: "dev", path: "docs", limit: 5000 },
    });
    expect(listed).toMatchObject({
      ok: true,
      value: { type: "dir", ref: "refs/heads/dev", commit: DEV },
    });
    await codeClient.read(a, {
      repo,
      action: "gitTree",
      params: { sha: "d".repeat(40), recursive: true, api: "https://h/api" },
    });
    await codeClient.read(a, {
      repo,
      action: "gitTree",
      params: { sha: "dev", api: "https://h/api" },
    });
    expect(calls.map((c) => [c.action, c.params])).toEqual([
      ["contents", { commit: DEV, path: "docs", limit: 1000 }],
      [
        "object",
        {
          oid: "d".repeat(40),
          kind: "tree",
          recursive: true,
          api: "https://h/api",
          // A tree by its id: checked. A ref's commit isn't.
          readable: {
            reach: null,
            fresh: ANY_KEYS,
            ids: ["d".repeat(40)],
          },
        },
      ],
      [
        "object",
        { oid: DEV, kind: "tree", recursive: false, api: "https://h/api" },
      ],
    ]);
  });

  it("answers several files' text at a ref in one engine read, and refuses a list it can't send", async () => {
    const calls = await repository(3140, "blobs", "private", REFS, () => ({
      ok: true,
      value: { files: [{ path: "a.md", oid: "b".repeat(40), text: "hi" }] },
    }));
    const a = access(owner, serviceEngine([]));
    const repo = { owner: "acme", name: "blobs" };
    const read = (params: { commit: string; paths: string[] }) =>
      codeClient.read(a, { repo, action: "blobs", params });
    expect(
      await read({ commit: "dev", paths: ["a.md", "a.md", "b.md"] }),
    ).toMatchObject({
      ok: true,
      value: { files: [{ path: "a.md", text: "hi" }] },
    });
    // Each path once, at the ref's commit.
    expect(calls.map((c) => [c.action, c.params])).toEqual([
      ["blobs", { commit: DEV, paths: ["a.md", "b.md"] }],
    ]);
    for (const paths of [
      [],
      [""],
      Array.from({ length: 101 }, (_, i) => String(i)),
    ])
      expect(await read({ commit: "dev", paths })).toMatchObject({
        ok: false,
        status: 400,
      });
    expect(calls).toHaveLength(1);
  });

  it("reads HEAD as the default branch wherever a ref is taken, as git and GitHub do", async () => {
    const calls = await repository(3131, "head", "public", REFS, () => ({
      ok: true,
      value: {
        type: "dir",
        name: "",
        path: "",
        oid: "d".repeat(40),
        entries: [],
        truncated: false,
        total: 0,
      },
    }));
    const listed = await codeClient.read(access(owner, serviceEngine([])), {
      repo: { owner: "acme", name: "head" },
      action: "contents",
      params: { ref: "HEAD", path: "" },
    });
    expect(listed).toMatchObject({
      ok: true,
      value: { ref: "refs/heads/main", commit: MAIN },
    });
    expect(calls.map((c) => c.params["commit"])).toEqual([MAIN]);
  });

  it("reads a pull request's head as refs/pull/<n>/head, as git fetch and GitHub name it", async () => {
    const calls = await repository(3132, "pullhead", "public", REFS, () => ({
      ok: true,
      value: {
        type: "dir",
        name: "",
        path: "",
        oid: "d".repeat(40),
        entries: [],
        truncated: false,
        total: 0,
      },
    }));
    const HEAD7 = "e".repeat(40);
    // #7's head is here; #8's is in a fork, whose objects this repository doesn't hold.
    await runInDurableObject(
      stub(3132),
      (_: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        for (const [n, headRepo] of [
          [7, 3132],
          [8, 9999],
        ]) {
          sql.exec(
            "INSERT INTO issue_numbers (number, kind, at) VALUES (?, 'pull', 1)",
            n,
          );
          sql.exec(
            "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (?, 1, 't', 11, 'owner', 'open', 1, 1)",
            n,
          );
          sql.exec(
            "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act) VALUES (?, 'dev', ?, ?, 'main', ?, 0)",
            n,
            HEAD7,
            headRepo,
            MAIN,
          );
        }
      },
    );
    const read = (ref: string) =>
      codeClient.read(access(owner, serviceEngine([])), {
        repo: { owner: "acme", name: "pullhead" },
        action: "contents",
        params: { ref, path: "" },
      });
    expect(await read("refs/pull/7/head")).toMatchObject({
      ok: true,
      value: { ref: "refs/pull/7/head", commit: HEAD7 },
    });
    expect(calls.map((c) => c.params["commit"])).toEqual([HEAD7]);
    expect(await read("refs/pull/8/head")).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it("tells what the code index holds from its own manifest: nothing before the first build, then its sums", async () => {
    await repository(3133, "indexed", "public", REFS, () => {
      throw new Error("the index's status needs no engine");
    });
    const status = () =>
      codeClient.read(access(stranger, serviceEngine([])), {
        repo: { owner: "acme", name: "indexed" },
        action: "searchIndex",
        params: {},
      });
    expect(await status()).toEqual({
      ok: true,
      value: {
        indexed: null,
        updatedAt: null,
        segments: 0,
        documents: 0,
        bytes: 0,
        stats: null,
      },
    });
    await runInDurableObject(
      stub(3133),
      (_: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "INSERT INTO code_index (id, indexed, segments, updated_at, stats) VALUES (1, ?, ?, ?, ?)",
          MAIN,
          JSON.stringify([
            { key: "a", docs: 3, bytes: 100 },
            { key: "b", docs: 2, bytes: 50 },
          ]),
          1_700_000_000_000,
          JSON.stringify({ files: 5 }),
        );
      },
    );
    expect(await status()).toEqual({
      ok: true,
      value: {
        indexed: MAIN,
        updatedAt: 1_700_000_000_000,
        segments: 2,
        documents: 5,
        bytes: 150,
        stats: { files: 5 },
      },
    });
  });

  it("streams a blob by its id as the engine's object, base64 when asked, and refuses a malformed one", async () => {
    await repository(3112, "object", "public", REFS, () => {
      throw new Error("a blob's bytes skip the Domain's engine");
    });
    const streamed: CodeRequest[] = [];
    const a = access(stranger, serviceEngine(streamed));
    const repo = { owner: "acme", name: "object" };
    const out = await codeClient.stream(a, {
      repo,
      action: "blob",
      params: { oid: "7".repeat(40), encoding: "base64" },
    });
    expect(out).toMatchObject({ ok: true, oid: "7".repeat(40), ref: null });
    // Named by its id, so checked: no scan yet, so every listed pack is what it's checked against.
    expect(streamed.map((c) => [c.action, c.params])).toEqual([
      [
        "object",
        {
          oid: "7".repeat(40),
          kind: "blob",
          encoding: "base64",
          readable: {
            reach: null,
            fresh: ANY_KEYS,
            ids: ["7".repeat(40)],
          },
        },
      ],
    ]);
    expect(
      await codeClient.stream(a, {
        repo,
        action: "blob",
        params: { oid: "abc" },
      }),
    ).toEqual({ ok: false, status: 404, value: { message: "blob not found" } });
  });

  it("streams a blob from the engine through RepoService, and passes on its refusal", async () => {
    const domain = await repository(3108, "blob", "public", REFS, () => {
      throw new Error("a blob's bytes skip the Domain's engine");
    });
    const streamed: CodeRequest[] = [];
    const a = access(stranger, serviceEngine(streamed));
    const repo = { owner: "acme", name: "blob" };
    const out = await codeClient.stream(a, {
      repo,
      action: "blob",
      params: { ref: "dev", path: "a.txt", head: 10 },
    });
    if (!("ok" in out) || !out.ok || out.body === null)
      throw new Error("no bytes: " + JSON.stringify(out));
    expect(await textOf(out.body)).toBe("hello\n");
    expect({ ...out, body: null }).toEqual({
      ok: true,
      status: 200,
      type: "application/octet-stream",
      body: null,
      oid: "7".repeat(40),
      size: 6,
      ref: "refs/heads/dev",
    });
    const [call] = streamed;
    if (call === undefined) throw new Error("no engine call");
    expect([call.action, call.params]).toEqual([
      "blob",
      { commit: DEV, path: "a.txt", head: 10 },
    ]);
    expect(await grantOf(call)).toMatchObject({ purpose: "code", for: null });
    expect(
      await codeClient.stream(a, {
        repo,
        action: "blob",
        params: { path: "missing.txt" },
      }),
    ).toEqual({ ok: false, status: 404, value: { error: "file not found" } });
    expect(domain).toEqual([]);
  });

  it("keeps a small blob's bytes: the engine streams it once, again after a repack's swap, and a refused reader reaches neither", async () => {
    await repository(3121, "kept", "private", REFS, () => {
      throw new Error("a blob's bytes skip the Domain's engine");
    });
    const streamed: CodeRequest[] = [];
    const read = async (claim: string) => {
      const out = await codeClient.stream(
        access(claim, serviceEngine(streamed)),
        {
          repo: { owner: "acme", name: "kept" },
          action: "blob",
          params: { ref: "main", path: "a.txt" },
        },
      );
      if (!("ok" in out) || !out.ok || out.body === null) return out;
      return { ...out, body: await textOf(out.body) };
    };
    const first = await read(owner);
    expect(first).toEqual({
      ok: true,
      status: 200,
      type: "application/octet-stream",
      body: "hello\n",
      oid: "7".repeat(40),
      size: 6,
      ref: "refs/heads/main",
    });
    expect(await read(owner)).toEqual(first);
    expect(streamed).toHaveLength(1);
    const kept = async () =>
      (await env.reads.list({ prefix: "blob/3121/" })).keys.length;
    expect(await kept()).toBe(1);
    await runInDurableObject(
      stub(3121),
      (_: RepoDomain, state: DurableObjectState) => {
        PacksSql.bumpCacheEpoch(state.storage.sql);
      },
    );
    expect(await read(owner)).toEqual(first);
    expect(streamed).toHaveLength(2);
    // The Repo DO's plan is the gate: a stranger is refused before the cache or the engine.
    expect(await read(stranger)).toMatchObject({ refused: "auth" });
    expect(streamed).toHaveLength(2);
    expect(await kept()).toBe(2);
  });

  it("reads a commit of a fork's pull with the fork's packs, and no other commit of the fork's", async () => {
    const FORK = "r5555/f1.pack";
    const OWN = "r3187/1700000000001-p1.pack";
    const FIX = "7".repeat(40);
    const SECRET = "8".repeat(40);
    let lent = true;
    const calls = await repository(
      3187,
      "forked",
      "public",
      REFS,
      (action, params) =>
        action === "compare"
          ? { ok: true, value: { commits: [engineCommit(FIX)] } }
          : {
              ok: true,
              value: {
                ...engineCommit(String(params.oid)),
                tree: "9".repeat(40),
              },
            },
    );
    await runInDurableObject(
      stub(3187),
      (instance: RepoDomain, state: DurableObjectState) => {
        instance.ports = {
          ...instance.portsOf(),
          forks: {
            ...unusedForks,
            lend: () =>
              Promise.resolve(
                lent ? { keys: [FORK] } : ("unreadable" as const),
              ),
          },
        };
        instance.context = undefined;
        const sql = state.storage.sql;
        ForksSql.setNetwork(sql, 3187);
        for (const [n, head] of [
          [1, 5555],
          [2, 3187],
        ] as const) {
          sql.exec(
            "INSERT INTO issue_numbers (number, kind, at) VALUES (?, 'pull', 1)",
            n,
          );
          sql.exec(
            "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (?, 1, 't', 11, 'owner', 'open', 1, 1)",
            n,
          );
          sql.exec(
            "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act) VALUES (?, 'fix', ?, ?, 'main', ?, 0)",
            n,
            FIX,
            head,
            MAIN,
          );
        }
      },
    );
    /** The packs each engine call of one commit's read was granted. */
    const read = async (oid: string, pull?: number) => {
      const from = calls.length;
      const r = await codeClient.read(access(owner, serviceEngine([])), {
        repo: { owner: "acme", name: "forked" },
        action: "commit",
        params: { oid },
        ...(pull === undefined ? {} : { pull }),
      });
      expect(r).toMatchObject({ ok: true, value: { oid } });
      return calls
        .slice(from)
        .map((c) => [c.action, [...c.granted.scope.keys]]);
    };
    // Not the pull's: read here alone, whoever names the pull, and first, before anything is kept.
    const asked = ["compare", [OWN, FORK]];
    expect(await read(SECRET, 1)).toEqual([asked, ["commit", [OWN]]]);
    // The pull's own (its commits are kept from the read above).
    expect(await read(FIX, 1)).toEqual([["commit", [OWN, FORK]]]);
    // A pull from this repository borrows nothing and asks nothing more.
    expect(await read(TAGGED, 2)).toEqual([["commit", [OWN]]]);
    // A fork that lends nothing: what this repository holds.
    lent = false;
    await runInDurableObject(
      stub(3187),
      (_: RepoDomain, state: DurableObjectState) => {
        // Its head moved, so the comparison is a new one.
        state.storage.sql.exec(
          "UPDATE pulls SET head_oid = ? WHERE number = 1",
          DEV,
        );
      },
    );
    expect(await read(DEV, 1)).toEqual([["commit", [OWN]]]);
  });

  it("reads a pull's own files, commits and text from its sides, under GitHub's caps", async () => {
    const OLD = "4".repeat(40);
    const calls = await repository(
      3111,
      "pulls",
      "public",
      REFS,
      (action, params) => {
        const per = typeof params.perPage === "number" ? params.perPage : 0;
        if (action === "diff")
          return {
            ok: true,
            value: {
              mergeBase: OLD,
              files: Array.from({ length: per }, (_, i) => ({
                path: "f" + String(i),
              })),
              totalFiles: 3005,
            },
          };
        return {
          ok: true,
          value: {
            base: OLD,
            head: DEV,
            mergeBase: OLD,
            status: "ahead",
            aheadBy: 260,
            behindBy: 0,
            countsCapped: false,
            totalCommits: 260,
            page: params.page,
            perPage: per,
            commits: Array.from({ length: per }, () => engineCommit(DEV)),
            files: null,
            filesTruncated: false,
            totalFiles: null,
          },
        };
      },
    );
    // #1 open, its base recorded at OLD (main has moved on to MAIN); #2 closed at OLD.
    await runInDurableObject(
      stub(3111),
      (_: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        for (const [n, open] of [
          [1, true],
          [2, false],
        ] as const) {
          sql.exec(
            "INSERT INTO issue_numbers (number, kind, at) VALUES (?, 'pull', 1)",
            n,
          );
          sql.exec(
            "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (?, 1, 't', 11, 'owner', ?, 1, 1)",
            n,
            open ? "open" : "closed",
          );
          sql.exec(
            "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act) VALUES (?, 'dev', ?, 3111, 'main', ?, 0)",
            n,
            DEV,
            OLD,
          );
        }
      },
    );
    const repo = { owner: "acme", name: "pulls" };
    const a = access(owner, serviceEngine([]));
    const files = (pull: number, params: CodeActions["diff"]["params"]) =>
      codeClient.read(a, { repo, action: "diff", pull, params });
    const first = await files(1, {});
    expect(first).toMatchObject({
      ok: true,
      value: { totalFiles: 3005, truncated: true },
    });
    // Page 100 of 30 ends at 3000; page 101 is past it: the sums alone, no files.
    const last = await files(1, { page: 100 });
    const past = await files(1, { page: 101 });
    await files(2, {});
    const commits = await codeClient.read(a, {
      repo,
      action: "compare",
      pull: 1,
      params: { page: 9 },
    });
    const missing = await files(9, {});
    // #2's commits let go by a removal: no engine read, and words that say why.
    await runInDurableObject(
      stub(3111),
      (_: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE pulls SET let_go_at = 1 WHERE number = 2",
        );
      },
    );
    const letGo = await files(2, {});
    await runInDurableObject(
      stub(3111),
      (_: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE pulls SET let_go_at = NULL WHERE number = 2",
        );
      },
    );
    expect(letGo).toMatchObject({
      ok: false,
      status: 410,
      value: {
        message:
          "this pull request's commits were removed from the repository for good, so its changes can't be shown",
      },
    });
    expect(
      [last, past].map((r) => ("ok" in r && r.ok ? r.value.files.length : -1)),
    ).toEqual([30, 0]);
    // Page 9 of 30 holds commits 241 to 270: only the first ten are within 250.
    expect(commits).toMatchObject({
      ok: true,
      value: { totalCommits: 260, truncated: true, headRef: "refs/heads/dev" },
    });
    expect(
      "ok" in commits && commits.ok ? commits.value.commits.length : -1,
    ).toBe(10);
    expect(missing).toMatchObject({ ok: false, status: 404 });
    const sides = { head: DEV, stats: false, hl: false };
    expect(calls.map((c) => [c.action, c.params])).toEqual([
      // Open: the base branch's tip now, not the one recorded.
      ["diff", { ...sides, base: MAIN, page: 1, perPage: 30 }],
      ["diff", { ...sides, base: MAIN, page: 100, perPage: 30 }],
      ["diff", { ...sides, base: MAIN, page: 1, perPage: 0 }],
      // Closed: the base it was compared against when it closed.
      ["diff", { ...sides, base: OLD, page: 1, perPage: 30 }],
      [
        "compare",
        {
          base: MAIN,
          head: DEV,
          page: 9,
          perPage: 30,
          files: false,
          hl: false,
        },
      ],
    ]);
    // The text: planned here with the caps fixed, streamed by RepoService; past them, the engine's
    // counts passed on whole.
    const streamed: CodeRequest[] = [];
    const text = access(owner, {
      ...serviceEngine([]),
      domain: {
        ...serviceEngine([]).domain,
        code: (_, req): Promise<CodeResult> => {
          streamed.push(req);
          return Promise.resolve(
            req.params.format === "patch"
              ? {
                  kind: "json",
                  status: 406,
                  value: {
                    error: "too_large",
                    files: 301,
                    maxFiles: 300,
                    maxBytes: 3 << 20,
                  },
                }
              : {
                  kind: "stream",
                  status: 200,
                  type: "application/octet-stream",
                  body: new Response("diff --git a/x b/x\n").body,
                  oid: DEV,
                  size: null,
                  ref: null,
                },
          );
        },
      },
    });
    const diff = await codeClient.stream(text, {
      repo,
      action: "rawdiff",
      pull: 1,
      params: { format: "diff" },
    });
    const patch = await codeClient.stream(text, {
      repo,
      action: "rawdiff",
      pull: 1,
      params: { format: "patch" },
    });
    expect(
      "ok" in diff && diff.ok && diff.body !== null
        ? await textOf(diff.body)
        : null,
    ).toBe("diff --git a/x b/x\n");
    expect(patch).toEqual({
      ok: false,
      status: 406,
      value: {
        error: "too_large",
        files: 301,
        maxFiles: 300,
        maxBytes: 3 << 20,
      },
    });
    expect(streamed.map((c) => [c.action, c.params])).toEqual(
      (["diff", "patch"] as const).map((format) => [
        "rawdiff",
        { base: MAIN, head: DEV, format, maxFiles: 300, maxBytes: 3 << 20 },
      ]),
    );
  });

  it("plans an archive under the gateway's name, and answers its size alone for head", async () => {
    await repository(3109, "arch", "public", REFS, () => {
      throw new Error("an archive's bytes skip the Domain's engine");
    });
    const streamed: CodeRequest[] = [];
    const a = access(owner, serviceEngine(streamed));
    const repo = { owner: "acme", name: "arch" };
    const out = await codeClient.stream(a, {
      repo,
      action: "archive",
      params: { ref: "v1", format: "zip", head: true },
    });
    expect(out).toMatchObject({ ok: true, body: null, ref: "refs/tags/v1" });
    expect(streamed.map((c) => [c.action, c.params])).toEqual([
      [
        "archive",
        { commit: TAGGED, format: "zip", prefix: "acme-arch-v1/", head: true },
      ],
    ]);
  });
});
