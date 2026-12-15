// The surfaces' code reads on repo, end to end in the Workers runtime, through the typed client:
// RepoService checks the surface's claim, resolves the name and forwards to the repository's
// RepoDomain, which authorizes the reader, resolves refs by name, fills in Repo state and calls
// the engine under a code grant (a fake on its port, recording each call); for a blob it plans
// the call and RepoService makes it (a fake on the service's port).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  Fetcher,
} from "@cloudflare/workers-types";
import { beforeAll, describe, expect, it } from "vitest";
import type {
  CodeAction,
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
import type { EnginePort } from "../src/packs/engine-port.ts";
import type { CodeBytes, SurfaceAccess } from "../src/packs/packs.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ProtectionSql from "../src/protection/protection-sql.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { addRepo } from "./directory.ts";
import { expectFixtureAnswer } from "./domain-replay.ts";
import { CODE_FILES, CODE_FIXTURES, CODE_MAIN } from "./fixtures/code.ts";
import { ACCOUNTS, type Caller } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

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
  readonly granted: Granted;
  readonly action: CodeAction;
  readonly params: Engine.Params;
}

type Answering = (
  action: CodeAction,
  params: Engine.Params,
) => Engine.Answer<unknown>;

/** Who owns a repository: its id and login. */
interface Owner {
  readonly id: number;
  readonly login: string;
}

const ACME: Owner = { id: 11, login: "acme" };

/** The Tenant's answer for anyone it's asked about: no role of their own, an unrestricted agent. */
const NO_ROLE: Reach.RoleAnswer = {
  role: null,
  epoch: 0,
  refs: [],
  paths: [],
  grantVersion: 0,
  grant: null,
  teams: [],
};

/**
 * A repository in the directory and its RepoDomain, with refs, a pack, and the engine faked; its
 * Tenant gives no one a role of their own (NO_ROLE).
 */
async function repository(
  repoId: number,
  name: string,
  visibility: Repo.Visibility,
  refs: readonly (readonly [string, string, string | null])[],
  answering: Answering,
  owner: Owner = ACME,
): Promise<DomainCall[]> {
  const calls: DomainCall[] = [];
  await addRepo(env.directory, {
    ownerId: owner.id,
    owner: owner.login,
    repoId,
    name,
  });
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    const ports = instance.portsOf();
    instance.ports = {
      ...ports,
      tenant: { ...ports.tenant, role: () => Promise.resolve(NO_ROLE) },
      engine: {
        code<T>(granted: Granted, action: CodeAction, params: Engine.Params) {
          calls.push({ granted, action, params });
          // The fake's answers are the engine's JSON, which the caller types.
          return Promise.resolve(answering(action, params) as Engine.Answer<T>);
        },
        listPacks: () => Promise.reject(new Error("not a code read")),
        deletePacks: () => Promise.reject(new Error("not a code read")),
        putPack: () => Promise.reject(new Error("not a code read")),
        startJob: () => Promise.reject(new Error("not a code read")),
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
      ownerId: owner.id,
      tenantId: owner.id,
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
      PacksSql.insert(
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
        null,
        1,
      );
      ProtectionSql.put(sql, "main", null, owner.id, 1);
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
      uploadPack: unused,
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
    service: { concat: unused, tmp: unused },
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

  it("resolves a tag by its short name, peeled, and joins each commit's provenance", async () => {
    const calls = await repository(3102, "log", "public", REFS, () => ({
      ok: true,
      value: [engineCommit(TAGGED, ["https://example.com/s/1"])],
    }));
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
          pushedBy: null,
          provenance: {
            pushed_by: null,
            on_behalf_of: null,
            chain: [],
            sessions: [{ url: "https://example.com/s/1", via: "trailer" }],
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
    ]);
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

// ---- auth's reads of a session's files: the fixtures' world, replayed through RepoService.

/** The fixtures' agent, as auth seals it: person's, no chain, its grant at version 0. */
const AGENT: Principal = {
  kind: "agent",
  id: ACCOUNTS.agent,
  login: "mona/scout",
  owner: ACCOUNTS.person,
  chain: [],
  token: null,
  session: null,
  grantVersion: 0,
};

/** A fixture's caller as auth signs it: its session claim on the agent's seal, or for its id. */
async function authClaim(caller: Caller): Promise<string> {
  if (
    caller.kind !== "service" ||
    (caller.on !== "agent" && caller.for !== "agent")
  )
    throw new Error("the code fixtures' callers are auth's, for the agent");
  const acting =
    caller.on === "agent"
      ? {
          on: await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: AGENT,
          }),
        }
      : { for: AGENT.id };
  return testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose: caller.purpose, ...acting },
  });
}

/** The engine's blobs over the program's files: an oid per file ("a", "b", "c"), none elsewhere. */
function programBlobs(action: CodeAction, params: Engine.Params) {
  if (action !== "blobs") throw new Error("auth reads blobs only");
  const oids = ["a", "b", "c"];
  const paths = Array.isArray(params.paths) ? params.paths : [];
  return {
    ok: true as const,
    value: {
      files: paths.map((path: unknown) => {
        const at = Object.keys(CODE_FILES).indexOf(String(path));
        const text = CODE_FILES[String(path)];
        return text === undefined
          ? { path, oid: null }
          : { path, oid: (oids[at] ?? "d").repeat(40), text };
      }),
    },
  };
}

describe("RepoService /code for auth's session reads", () => {
  let program: DomainCall[] = [];
  let elsewhere: DomainCall[] = [];
  beforeAll(async () => {
    program = await repository(
      3201,
      "program",
      "private",
      [["refs/heads/main", CODE_MAIN, null]],
      programBlobs,
      { id: ACCOUNTS.person, login: "mona" },
    );
    elsewhere = await repository(
      3202,
      "elsewhere",
      "private",
      [["refs/heads/main", CODE_MAIN, null]],
      () => {
        throw new Error("a refused read asks no engine");
      },
      { id: ACCOUNTS.stranger, login: "hubot" },
    );
  });

  for (const f of Object.values(CODE_FIXTURES))
    it("answers its fixture: " + f.name, async () => {
      const claim = await authClaim(f.caller);
      const { RepoService } = access(claim, serviceEngine([]));
      const res = await RepoService.fetch("https://repo.local" + f.path, {
        method: f.method,
        headers: {
          Authorization: "Bearer " + claim,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(f.body),
      });
      await expectFixtureAnswer(f, res);
    });

  it("reads under a code grant for the agent, and only what the engine was asked", async () => {
    const before = program.length;
    const claim = await authClaim(CODE_FIXTURES.authReadsASessionsFiles.caller);
    const out = await codeClient.read(access(claim, serviceEngine([])), {
      repo: { owner: "mona", name: "program" },
      action: "blobs",
      params: { ref: CODE_MAIN, paths: ["CLAUDE.md"] },
    });
    expect(out).toMatchObject({
      ok: true,
      value: { ref: CODE_MAIN, commit: CODE_MAIN },
    });
    const call = program[before];
    if (call === undefined) throw new Error("no engine call");
    expect([call.action, call.params]).toEqual([
      "blobs",
      { commit: CODE_MAIN, paths: ["CLAUDE.md"] },
    ]);
    expect(await grantOf(call.granted)).toMatchObject({
      purpose: "code",
      for: ACCOUNTS.agent,
    });
    expect(elsewhere).toEqual([]);
  });

  it("takes 1 to 16 paths, each a name", async () => {
    const claim = await authClaim(CODE_FIXTURES.authReadsASessionsFiles.caller);
    const a = access(claim, serviceEngine([]));
    const repo = { owner: "mona", name: "program" };
    for (const paths of [
      [],
      [""],
      Array.from({ length: 17 }, (_, i) => String(i)),
    ])
      expect(
        await codeClient.read(a, { repo, action: "blobs", params: { paths } }),
      ).toEqual({
        ok: false,
        status: 400,
        value: { message: "paths: 1 to 16 paths" },
      });
  });
});
