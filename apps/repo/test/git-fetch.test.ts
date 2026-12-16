// git's fetch on repo, end to end in the Workers runtime: RepoService reads the framed head, checks
// git's claim, resolves the name, has the repository's RepoDomain plan the fetch and grant it, and
// carries the plan out against the engine's clients: here fakes that answer as
// apps/engine/test/fixtures do.
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { beforeAll, describe, expect, it } from "vitest";
import type {
  ConcatRequest,
  Granted,
  UploadPackHead,
  UploadPackResult,
} from "@githost/engine/contract";
import {
  importIssuerKeys,
  openClaims,
  packsDigest,
  type Principal,
} from "@githost/lib/claims";
import * as ForksSql from "../src/forks/forks-sql.ts";
import { readPrefixes } from "../src/git/git-fetch.ts";
import * as GitSql from "../src/git/git-sql.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type { EnginePort } from "../src/packs/engine-port.ts";
import { frame } from "../src/packs/packs-client.ts";
import type { FetchHead } from "../src/packs/packs.ts";
import type * as PacksSql from "../src/packs/packs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { unusedForks } from "./fixtures/forks-port.ts";
import { TEST_KEYS } from "./keys.ts";
import { type Listed, listPack } from "./fixtures/packs.ts";
import { testSeal } from "./seal.ts";

/** Whatever packs the fixture lists: what a check is made against, beside the ids it names. */
const ANY_KEYS: unknown = expect.any(Array);

const BASE = "1".repeat(40);
const MAIN = "2".repeat(40);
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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

/** A repository in the directory and its RepoDomain, with refs, stored packs and a forget list. */
async function repository(
  repoId: number,
  name: string,
  visibility: Repo.Visibility,
  refs: readonly (readonly [string, string, string | null])[],
  packs: readonly Listed[],
  forget: readonly string[] = [],
): Promise<void> {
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
      for (const p of packs) listPack(sql, p, 1);
      if (forget.length > 0)
        sql.exec(
          "INSERT INTO pack_work (name, due_at, cursor) VALUES ('forget', 0, ?)",
          JSON.stringify(forget),
        );
    },
  );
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

/** git's service claim for a fetch, on the owner's seal or for no one. */
async function gitClaim(signedIn: boolean): Promise<string> {
  if (!signedIn)
    return testSeal({
      iss: "git",
      key: TEST_KEYS.gitPrivate,
      sub: { kind: "service", purpose: "fetch", anonymous: true },
    });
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

function fetchHead(name: string, more: Partial<FetchHead> = {}): FetchHead {
  return {
    repo: { owner: "acme", name },
    protocol: 2,
    wants: [MAIN],
    haves: [],
    shallow: [],
    deepen: null,
    deepenSince: null,
    deepenNot: [],
    filter: null,
    done: true,
    caps: ["ofs-delta"],
    ...more,
  };
}

/** The engine's calls, and fakes answering as the engine's fixtures do. */
interface EngineCalls {
  concat: ConcatRequest[];
  uploadPack: { head: UploadPackHead; request: string }[];
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(encoder.encode(text));
      c.close();
    },
  });
}

function fakeEngine(built: "stream" | "whole" = "stream"): {
  engine: EnginePort;
  calls: EngineCalls;
} {
  const calls: EngineCalls = { concat: [], uploadPack: [] };
  const engine: EnginePort = {
    domain: {
      receivePack: () => Promise.reject(new Error("not a fetch")),
      importPack: () => Promise.reject(new Error("not a fetch")),
      code: () => Promise.reject(new Error("not a fetch")),
      uploadPack: async (_, head, request) => {
        calls.uploadPack.push({
          head,
          request: await new Response(request).text(),
        });
        const answer: UploadPackResult =
          built === "whole"
            ? { kind: "whole", body: streamOf("the engine's whole answer") }
            : {
                kind: "stream",
                lines: encoder.encode("000dpackfile\n"),
                pack: streamOf("PACK the engine's"),
                sideband: 2,
              };
        return { ...answer, forgotten: [] };
      },
    },
    service: {
      concat: async (_, req) => {
        calls.concat.push(req);
        return streamOf("PACK streamed");
      },
    },
  };
  return { engine, calls };
}

/** RepoService's answer, read: its NDJSON lines, with the raw bytes after `engine` and `pack` as text. */
async function postFetch(
  claim: string,
  head: FetchHead,
  engine: EnginePort,
  request = "the client's upload-pack request",
): Promise<{ status: number; lines: unknown[] }> {
  const { body } = frame(head, streamOf(request));
  const res = await handleRepoService(
    new Request("https://repo/git/fetch", {
      method: "POST",
      headers: { authorization: "Bearer " + claim },
      body: await new Response(body).arrayBuffer(),
    }),
    env,
    { engine },
  );
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (res.status !== 200)
    return { status: res.status, lines: [decoder.decode(bytes)] };
  const lines: unknown[] = [];
  let at = 0;
  while (at < bytes.length) {
    const end = bytes.indexOf(10, at);
    const line: unknown = JSON.parse(decoder.decode(bytes.subarray(at, end)));
    lines.push(line);
    at = end + 1;
    if (typeof line !== "object" || line === null) continue;
    if ("engine" in line && isEngineLine(line)) {
      lines.push(decoder.decode(bytes.subarray(at, at + line.engine.bytes)));
      at += line.engine.bytes;
    } else if ("pack" in line) {
      lines.push(decoder.decode(bytes.subarray(at)));
      at = bytes.length;
    }
  }
  return { status: res.status, lines };
}

function isEngineLine(v: object): v is { engine: { bytes: number } } {
  return (
    "engine" in v &&
    typeof v.engine === "object" &&
    v.engine !== null &&
    "bytes" in v.engine &&
    typeof v.engine.bytes === "number"
  );
}

/** The grant, opened as the engine opens it, with its digest checked against the scope. */
async function openGrant(g: Granted): Promise<unknown> {
  const keys = await importIssuerKeys(
    TEST_KEYS.principalPublic,
    TEST_KEYS.servicePublic,
  );
  const opened = await openClaims(g.grant, {
    keys,
    self: "engine",
    now: Date.now(),
  });
  expect(opened.iss).toBe("repo");
  expect(opened.claims).toMatchObject({ digest: await packsDigest(g.scope) });
  return opened.claims;
}

const NEGOTIATED = {
  stream: {
    acks: [],
    ready: true,
    shallowInfo: { shallow: [], unshallow: [] },
  },
};

beforeAll(async () => {
  await repository(
    921,
    "widgets",
    "private",
    [
      ["refs/heads/main", MAIN, null],
      ["refs/heads/base", BASE, null],
      ["refs/tags/v1", TAG, TAGGED],
    ],
    [
      pack(921, 1, { bottom: [], heads: [BASE] }),
      pack(921, 2, { bottom: [BASE], heads: [MAIN] }),
    ],
    // A live key on the reclaim list is never named: the engine would retire it.
    ["r921/1600000000000-old.pack", pack(921, 1, null).key],
  );
  await repository(
    922,
    "open",
    "public",
    [["refs/heads/main", MAIN, null]],
    [pack(922, 1, { bottom: [], heads: [MAIN] })],
  );
  await repository(
    923,
    "messy",
    "private",
    [["refs/heads/main", MAIN, null]],
    [pack(923, 1, null), pack(923, 2, null, 4)],
  );
});

describe("RepoService POST /git/fetch", () => {
  it("streams a clone's stored packs back to back, granted for exactly that", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets"),
      engine,
    );
    expect(got).toEqual({
      status: 200,
      lines: [NEGOTIATED, { pack: true, bytes: 2968 }, "PACK streamed"],
    });
    expect(calls.uploadPack).toEqual([]);
    const [concat] = calls.concat;
    const keys = [pack(921, 1, null).key, pack(921, 2, null).key];
    expect(concat).toMatchObject({
      packs: keys,
      objects: 30,
      scope: {
        read: ["r921"],
        keys,
        forget: ["r921/1600000000000-old.pack"],
      },
    });
    if (concat === undefined) throw new Error("no concat");
    expect(await openGrant(concat)).toMatchObject({
      kind: "packs",
      purpose: "fetch",
      for: 11,
      repo: "r921",
      write: null,
    });
  });

  it("streams only the newest pack to a client whose haves cover its bottom", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { haves: [BASE] }),
      engine,
    );
    expect(got.lines).toEqual([
      { stream: { ...NEGOTIATED.stream, acks: [BASE] } },
      { pack: true, bytes: 2000 },
      "PACK streamed",
    ]);
    expect(calls.concat.map((c) => c.packs)).toEqual([
      [pack(921, 2, null).key],
    ]);
  });

  it("answers a v0 round before done with its acknowledgments and no pack", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", {
        protocol: 0,
        haves: [BASE],
        done: false,
        caps: ["multi_ack_detailed", "side-band-64k"],
      }),
      engine,
    );
    expect(got.lines).toEqual([
      { stream: { ...NEGOTIATED.stream, acks: [BASE] } },
    ]);
    expect(calls.concat).toEqual([]);
  });

  it("has the engine build a shallow fetch, with the client's bytes and tags, its pack streamed", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { protocol: 0, deepen: 1, deepenNot: ["base"] }),
      engine,
    );
    expect(got.lines).toEqual([
      { engine: { bytes: 13, sideband: 2 } },
      "000dpackfile\n",
      { pack: true },
      "PACK the engine's",
    ]);
    const [call] = calls.uploadPack;
    expect(call?.request).toBe("the client's upload-pack request");
    expect(call?.head).toMatchObject({
      tags: [TAG + ":" + TAGGED],
      deepenNot: [BASE],
      protocol: 0,
    });
    expect(
      calls.concat,
      "the engine's pack streams through, never read back from R2",
    ).toEqual([]);
  });

  it("has the engine check a want no ref, kept tip or pull request is at, rather than stream packs for it", async () => {
    const OTHER = "9".repeat(40);
    for (const haves of [[], [BASE]]) {
      const { engine, calls } = fakeEngine();
      await postFetch(
        await gitClaim(true),
        fetchHead("widgets", { wants: [MAIN, OTHER], haves }),
        engine,
      );
      expect(calls.concat, "no stored pack streams for it").toEqual([]);
      const [call] = calls.uploadPack;
      // Only the id nothing here is at goes to the engine's check: MAIN is a branch's.
      expect(call?.head.readable).toEqual({
        reach: null,
        fresh: ANY_KEYS,
        ids: [OTHER],
      });
    }
    // A want that is: nothing to check, and streamed as before.
    const { engine, calls } = fakeEngine();
    await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { wants: [MAIN] }),
      engine,
    );
    expect(calls.uploadPack).toEqual([]);
  });

  it("passes the engine's whole answer through, bytes unframed", async () => {
    const { engine, calls } = fakeEngine("whole");
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { deepen: 1 }),
      engine,
    );
    expect(got.lines).toEqual([
      { engine: { bytes: 0, sideband: 0 } },
      "",
      { pack: true },
      "the engine's whole answer",
    ]);
    expect(calls.concat).toEqual([]);
  });

  it("answers a deepen-not naming no ref with git's own error, and wakes no engine", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { deepenNot: ["nope"] }),
      engine,
    );
    expect(got.lines).toEqual([
      { error: "git upload-pack: deepen-not is not a ref: deepen-not nope" },
    ]);
    expect(calls.uploadPack).toEqual([]);
  });

  it("serves a public repository signed out, granted for no one", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(false),
      fetchHead("open"),
      engine,
    );
    expect(got.lines[0]).toEqual(NEGOTIATED);
    const [concat] = calls.concat;
    if (concat === undefined) throw new Error("no concat");
    expect(await openGrant(concat)).toMatchObject({ for: null, repo: "r922" });
  });

  it("refuses in one line: credentials for a signed-out reader, not-found for a missing repository", async () => {
    const { engine, calls } = fakeEngine();
    expect(
      (await postFetch(await gitClaim(false), fetchHead("widgets"), engine))
        .lines,
    ).toEqual([{ refused: "auth", message: "authentication required" }]);
    expect(
      (await postFetch(await gitClaim(true), fetchHead("nope"), engine)).lines,
    ).toEqual([{ refused: "not-found", message: "repository not found" }]);
    expect(calls).toEqual({ concat: [], uploadPack: [] });
  });

  it("refuses a body that isn't framed as a contract error", async () => {
    const res = await handleRepoService(
      new Request("https://repo/git/fetch", {
        method: "POST",
        headers: { authorization: "Bearer " + (await gitClaim(true)) },
        body: new Uint8Array([0, 0, 0, 40, 123]),
      }),
      env,
      { engine: fakeEngine().engine },
    );
    expect(res.status).toBe(400);
  });
});

describe("a fork pull's head on its base", () => {
  const FORK = 5555;
  const FORK_PACK = "r5555/f1.pack";
  const forked = (n: number): string => (0xa0 + n).toString(16).repeat(20);

  /** Pulls 1..count from the fork, each at its own head; the last one's head repository deleted. */
  async function based(
    repoId: number,
    count: number,
  ): Promise<{ loans: number[] }> {
    await repository(
      repoId,
      "based" + String(repoId),
      "private",
      [["refs/heads/main", MAIN, null]],
      [pack(repoId, 1, { bottom: [], heads: [MAIN] })],
    );
    const loans: number[] = [];
    await runInDurableObject(
      stub(repoId),
      (instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        ForksSql.setNetwork(sql, repoId);
        instance.ports = {
          ...instance.portsOf(),
          forks: {
            ...unusedForks,
            lend: (head) => {
              loans.push(head);
              return Promise.resolve({ keys: [FORK_PACK] });
            },
          },
        };
        instance.context = undefined;
        instance.initContext();
        state.storage.transactionSync(() => {
          for (let i = 1; i <= count; i++) {
            const n = IssuesSql.allocateNumber(sql, "pull", null, 1);
            IssuesSql.insert(sql, {
              repoId,
              number: n,
              title: "From a fork",
              body: "",
              author: { accountId: 11, ownerId: null },
              isPull: true,
              authorRelation: "owner",
              milestone: null,
              createdAt: 1,
            });
            PullsSql.insert(sql, {
              number: n,
              head: { ref: "refs/heads/fix", oid: forked(n), repoId: FORK },
              base: { ref: "refs/heads/main", oid: MAIN, repoId },
              draft: false,
              maintainerCanModify: true,
              waitingOn: { kind: "reviewers", accounts: [] },
              authorChain: [],
              topic: null,
              countsAs: null,
            });
          }
          sql.exec("UPDATE pulls SET head_gone_at = 1 WHERE number = ?", count);
        });
      },
    );
    return { loans };
  }

  it("is advertised to a fetch while its head repository lends it, and never to a push", async () => {
    await based(931, 2);
    const names = await runInDurableObject(
      stub(931),
      (_: RepoDomain, state: DurableObjectState) =>
        [true, false].map((forks) =>
          GitSql.selectAdvertised(
            state.storage.sql,
            931,
            undefined,
            false,
            forks,
          ).map((r) => r.name + " " + r.oid),
        ),
    );
    expect(names).toEqual([
      ["refs/heads/main " + MAIN, "refs/pull/1/head " + forked(1)],
      ["refs/heads/main " + MAIN],
    ]);
  });

  it("is fetched with its head's packs lent for the call, other wants still checked", async () => {
    const { loans } = await based(932, 2);
    const OTHER = "9".repeat(40);
    const { engine, calls } = fakeEngine();
    await postFetch(
      await gitClaim(true),
      fetchHead("based932", { wants: [forked(1), OTHER] }),
      engine,
    );
    expect(loans).toEqual([FORK]);
    expect(
      calls.concat,
      "this repository's packs lack the fork's commit",
    ).toEqual([]);
    const [call] = calls.uploadPack;
    expect(call?.head.scope.keys).toEqual([pack(932, 1, null).key, FORK_PACK]);
    expect(call?.head.readable).toEqual({
      reach: null,
      fresh: ANY_KEYS,
      ids: [OTHER],
    });
  });

  it("refuses, in git's ERR line, a fetch of more fork heads than it borrows at once", async () => {
    const { loans } = await based(933, 10);
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("based933", {
        wants: Array.from({ length: 9 }, (_, i) => forked(i + 1)),
      }),
      engine,
    );
    expect(got.lines).toEqual([
      {
        error:
          "githost: a fetch borrows the heads of at most 8 pull requests from forks; fetch fewer refs/pull/*/head at a time",
      },
    ]);
    expect(loans).toEqual([]);
    expect(calls.uploadPack).toEqual([]);
  });
});

describe("readPrefixes", () => {
  it("reads each prefix the live keys sit under, a fork's ancestors first, then its own, once each", () => {
    expect(
      readPrefixes(
        ["r3/1-a.pack", "r5/2-b.pack", "r3/3-c.pack", "r9/4-d.pack"],
        "r9",
      ),
    ).toEqual(["r3", "r5", "r9"]);
    expect(readPrefixes([], "r9")).toEqual(["r9"]);
  });
});
