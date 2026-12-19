// Releases and their assets over HTTP, in the Workers runtime: the Repo object's routes with fake
// ports (the Tenant's role from a map), and RepoService's streams against the pool's R2. Covers a
// release's tag made at its target, the latest, a draft's visibility, an asset's reserve, upload,
// complete and download, deletes with their queued R2 deletes, and the 422s. Then the releases
// fixtures, replayed against the Domain.
import * as Acts from "../src/acts/acts.ts";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { Principal, Sub } from "@githost/lib/claims";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Releases from "../src/releases/releases.ts";
import { STALE_UPLOAD_MS } from "../src/releases/releases.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { handleRepoService } from "../src/service.ts";
import { expectFixtureAnswer } from "./domain-replay.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { ACCOUNTS, REPOS, type Caller } from "./fixtures/fixture.ts";
import { unusedForks } from "./fixtures/forks-port.ts";
import { MAIN, RELEASES_FIXTURES } from "./fixtures/releases.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OWNER = 11;
const STRANGER = 22;
const MEMBER = 33;

const A = "a".repeat(40);
const B = "b".repeat(40);

interface Fakes {
  /** The Tenant's role calls, by account. */
  readonly calls: string[];
  readonly ports: Repo.Ports;
}

function fakes(
  roles: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map(),
  room = true,
  paths: readonly string[] = [],
): Fakes {
  const calls: string[] = [];
  return {
    calls,
    ports: {
      jobs: NO_JOBS,
      planner: NO_PLANNER,
      tenant: {
        roles: () => Promise.reject(new Error("no roles batch here")),
        role: async (_t, q) => {
          calls.push("role " + String(q.accountId));
          return {
            role: roles.get(q.accountId) ?? null,
            inside: (roles.get(q.accountId) ?? null) !== null,
            epoch: 1,
            refs: [],
            paths:
              paths.length === 0
                ? []
                : [
                    {
                      accountId: q.accountId,
                      login: "u" + String(q.accountId),
                      patterns: paths,
                    },
                  ],
            countsAs: null,
            cappedBy: null,
            grantVersion: 0,
            grant: null,
            stopped: null,
            teams: [],
          };
        },
        reserve: async (_t, r) => {
          calls.push("reserve " + r.use + " " + String(r.bytes));
          return room
            ? { ok: true, reservationId: "res-1" }
            : {
                ok: false,
                reason: "over-limit",
                message: "storage would exceed the plan",
              };
        },
        chargeCi: () => Promise.resolve(),
        places: () => Promise.reject(new Error("no places here")),
        admitCi: () => Promise.resolve({ ok: true as const }),
        settle: async (_t, b) => {
          calls.push(
            "settle " +
              b.id +
              " " +
              String(b.bytes) +
              " " +
              (b.reservationId ?? "-"),
          );
        },
        usage: () =>
          Promise.resolve({
            limits: { unlimited: true as const, plan: "none" },
            usage: {
              storageBytes: 0,
              reservedBytes: 0,
              repoCount: 0,
              ciSeconds: 0,
              period: "",
              engineSeconds: 0,
            },
            warnings: [],
          }),
        teamIds: async () => [],
        expandTeams: async () => ({ members: [], next: null }),
        approvers: () => Promise.resolve([]),
        owns: async () => false,
        issueTypes: async () => [],
        deliver: async (_t, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
        removeStatus: () => Promise.resolve(),
        audit: () => Promise.resolve(),
        unlist: async () => undefined,
        grant: () => Promise.reject(new Error("no grant reads here")),
      },
      engine: noEngine,
      forks: unusedForks,
      beacon: NO_BEACON,
      crossRefs: NO_CROSS_REFS,
      projectFacts: NO_PROJECTS,
      webhooks: NO_WEBHOOKS,
      inbox: {
        deliver: async (_a, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
      },
      directory: {
        claimWiki: () => Promise.reject(new Error("unused")),
        settle: () => Promise.reject(new Error("unused")),
        restore: async () => undefined,
        liveRepos: async (ids: readonly number[]) => new Set(ids),
        wikiOf: async () => null,
        markDeleted: async () => undefined,
        release: async () => undefined,
        placeholders: () => Promise.resolve(new Map()),
        codeOwners: async () => ({ owner: null, ids: new Map() }),
        logins: async () => new Map(),
        move: async () => "moved" as const,
        ended: async () => new Set<number>(),
        siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
        askHearers: () =>
          Promise.resolve({ owner: null, saver: null, people: [] }),
        takenNames: async () => new Set<string>(),
        ids: async () => new Map<string, number>(),
        rename: () => Promise.resolve("renamed" as const),
      },
    },
  };
}

const user = (id: number, login = "u" + String(id)): Principal => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

/** A principal's seal, from auth. */
const sealOf = (id: number): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: user(id) });

/** RepoService's own claim, as it mints it. */
const repoClaim = (sub: Sub): Promise<string> =>
  testSeal({ iss: "repo", key: TEST_KEYS.repoPrivate, sub });

type Stub = DurableObjectStub<RepoDomain>;

/** Construct `r<repoId>`, OWNER's and public, with main at A and dev at B. */
/**
 * The engine's `reach` (objects-own.ts reachOf): each of `reached` is a commit the repository's tips
 * reach; any other id is a commit stored here that nothing reaches. Every call is put in `asked`.
 */
function reachFake(asked: unknown[], reached: readonly string[]) {
  return async <T>(_g: unknown, action: string, params: unknown) => {
    asked.push({ action, params });
    const { oid } = params as { readonly oid: string };
    const known = reached.includes(oid);
    return {
      ok: true as const,
      value: { kind: "commit", known, forward: null } as T,
    };
  };
}

async function repo(repoId: number, f: Fakes, ownerId = OWNER): Promise<Stub> {
  const stub = env.RepoDomain.getByName("r" + String(repoId)) as Stub;
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = f.ports;
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " +
        (await repoClaim({
          kind: "service",
          purpose: "construct",
          anonymous: true,
        })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId,
      tenantId: ownerId,
      name: "web",
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  await runInDurableObject(
    stub,
    (_i: RepoDomain, state: DurableObjectState) => {
      RefsSql.apply(
        state.storage.sql,
        [
          {
            name: "refs/heads/main",
            old: "0".repeat(40),
            new: A,
            forced: false,
          },
          {
            name: "refs/heads/dev",
            old: "0".repeat(40),
            new: B,
            forced: false,
          },
        ],
        {
          act: Acts.nobody,
          reason: "push",
          session: null,
        },
        Date.now(),
        true,
      );
    },
  );
  return stub;
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** One call to the object, with `auth` as the bearer (none when null). */
async function call(
  stub: Stub,
  auth: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const res = await stub.fetch("https://repo" + path, {
    method,
    headers: {
      ...(auth === null ? {} : { Authorization: "Bearer " + auth }),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

const as = async (
  stub: Stub,
  who: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> => call(stub, await sealOf(who), method, path, body);

const release = (a: Answer): Releases.Val => a.body as Releases.Val;

function sqlOf<T>(
  stub: Stub,
  fn: (sql: DurableObjectState["storage"]["sql"]) => T,
): Promise<T> {
  return runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
    fn(state.storage.sql),
  );
}

const tagOid = (stub: Stub, tag: string): Promise<string | null> =>
  sqlOf(stub, (sql) => RefsSql.select(sql, "refs/tags/" + tag)?.oid ?? null);

const queuedDeletes = (stub: Stub): Promise<string[][]> =>
  sqlOf(stub, (sql) =>
    sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = 'releases/delete-objects' ORDER BY messageId",
      )
      .toArray()
      .map((r) => (JSON.parse(r.payload) as { keys: string[] }).keys),
  );

/** A RepoService request with the caller's seal. */
async function service(
  who: number,
  method: string,
  path: string,
  init: {
    readonly body?: Uint8Array;
    readonly headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  return handleRepoService(
    new Request("https://repo" + path, {
      method,
      headers: {
        Authorization: "Bearer " + (await sealOf(who)),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: init.body }),
    }),
    env,
  );
}

/**
 * Run the Domain's alarm until its queued deletes are done, a few times at most: the Domain keeps
 * an alarm of its own scheduled, so "until no alarm ran" would never end.
 */
async function drainDeletes(stub: Stub): Promise<void> {
  for (let i = 0; i < 5; i++) {
    if ((await queuedDeletes(stub)).length === 0) return;
    await runDurableObjectAlarm(stub);
  }
}

let nextRepo = 7000;

describe("releases", () => {
  it("creates a release with its tag at the target: a branch by name or by tip", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const made = await as(stub, OWNER, "POST", "/releases", {
      tag: "v1",
      name: "One",
    });
    expect(made.status).toBe(201);
    expect(release(made)).toMatchObject({
      repoId,
      releaseId: 1,
      tag: "v1",
      target: "main",
      draft: false,
      author: { accountId: OWNER, ownerId: null },
      assets: [],
    });
    expect(release(made).publishedAt).not.toBeNull();
    expect(await tagOid(stub, "v1")).toBe(A);
    // The ref write is the release's, recorded as a push of the tag is.
    expect(
      await sqlOf(stub, (sql) =>
        sql
          .exec<{ reason: string }>(
            "SELECT reason FROM ref_log WHERE ref = 'refs/tags/v1'",
          )
          .toArray()
          .map((r) => r.reason),
      ),
    ).toEqual(["release"]);
    const events = await as(stub, OWNER, "GET", "/events");
    expect(
      (events.body as { items: { type: string }[] }).items.map((e) => e.type),
    ).toEqual(
      expect.arrayContaining([
        "refs.pushed",
        "releases.created",
        "releases.published",
      ]),
    );

    // By a branch's tip; and a tag that already exists is used as it is.
    const byTip = await as(stub, OWNER, "POST", "/releases", {
      tag: "v1.1",
      target: B,
    });
    expect(byTip.status).toBe(201);
    expect(await tagOid(stub, "v1.1")).toBe(B);
    // The owner reads its repository's releases with no Tenant call.
    expect(f.calls).toEqual([]);
  });

  it("answers the latest: the newest published, never a draft or a prerelease", async () => {
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    expect(
      (await call(stub, await sealOf(STRANGER), "GET", "/releases/latest"))
        .status,
    ).toBe(404);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1" });
    await as(stub, OWNER, "POST", "/releases", { tag: "v2", prerelease: true });
    await as(stub, OWNER, "POST", "/releases", { tag: "v3", draft: true });
    const latest = await as(stub, STRANGER, "GET", "/releases/latest");
    expect(latest.status).toBe(200);
    expect(release(latest).tag).toBe("v1");
    // Publishing the draft makes it the latest, and makes its tag.
    expect(await tagOid(stub, "v3")).toBeNull();
    const published = await as(stub, OWNER, "PATCH", "/releases/3", {
      draft: false,
    });
    expect(published.status).toBe(200);
    expect(release(published).publishedAt).not.toBeNull();
    expect(await tagOid(stub, "v3")).toBe(A);
    expect(
      release(await as(stub, STRANGER, "GET", "/releases/latest")).tag,
    ).toBe("v3");
  });

  it("says beside an edit that it unpublished a release, or made a published prerelease a release", async () => {
    const stub = await repo(nextRepo++, fakes());
    await as(stub, OWNER, "POST", "/releases", { tag: "v1", prerelease: true });
    await as(stub, OWNER, "PATCH", "/releases/1", { prerelease: false });
    await as(stub, OWNER, "PATCH", "/releases/1", { name: "One" });
    await as(stub, OWNER, "PATCH", "/releases/1", { draft: true });
    const edits = await sqlOf(stub, (sql) =>
      sql
        .exec<{ payload: string }>(
          "SELECT payload FROM repo_events WHERE type = 'releases.edited' ORDER BY rowid",
        )
        .toArray()
        .map((r) => {
          const p = JSON.parse(r.payload) as Record<string, unknown>;
          return [p["released"] ?? null, p["unpublished"] ?? null];
        }),
    );
    expect(edits).toEqual([
      [true, null],
      [null, null],
      [null, true],
    ]);
  });

  it("refuses an edit to a field someone changed since it was opened, and says which release is never the latest", async () => {
    const stub = await repo(nextRepo++, fakes());
    const made = release(
      await as(stub, OWNER, "POST", "/releases", {
        tag: "v1",
        body: "First.\n\nMore.",
        draft: true,
        makeLatest: "false",
      }),
    );
    expect(made.neverLatest).toBe(true);
    const edit = (body: unknown): Promise<Answer> =>
      as(stub, OWNER, "PATCH", "/releases/1", body);
    // As opened, whatever its line endings.
    const opened = "First.\r\n\r\nMore.";
    expect(release(await edit({ body: "Theirs.", bodyWas: opened })).body).toBe(
      "Theirs.",
    );
    const late = await edit({ body: "Mine.", bodyWas: opened, draft: false });
    expect(late.status).toBe(409);
    const now = release(await as(stub, OWNER, "GET", "/releases/1"));
    expect(now).toMatchObject({ body: "Theirs.", draft: true });
    // What's asked is there already; and another field, as it was opened, with no name then.
    expect((await edit({ body: "Theirs.", bodyWas: opened })).status).toBe(200);
    expect(release(await edit({ name: "One", nameWas: null })).name).toBe(
      "One",
    );
    expect((await edit({ name: "Two", nameWas: "" })).status).toBe(409);
    // Without it, as GitHub's API edits: over whatever's there.
    expect(
      release(await edit({ body: "Mine.", makeLatest: "legacy" })),
    ).toMatchObject({ body: "Mine.", neverLatest: false });
  });

  it("makes the latest what make_latest asks: until a later one is published, or never", async () => {
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    const latest = async (): Promise<string> =>
      release(await as(stub, STRANGER, "GET", "/releases/latest")).tag;
    const edit = (id: number, body: unknown): Promise<Answer> =>
      as(stub, OWNER, "PATCH", "/releases/" + String(id), body);
    await as(stub, OWNER, "POST", "/releases", { tag: "v2" });
    // A fix to the old line: published later, and not the latest.
    await as(stub, OWNER, "POST", "/releases", {
      tag: "v1.1",
      makeLatest: "false",
    });
    expect(await latest()).toBe("v2");
    const listed = await as(stub, STRANGER, "GET", "/releases?limit=1");
    expect(listed.body).toMatchObject({
      items: [{ tag: "v1.1" }],
      latest: 1,
    });
    await edit(2, { makeLatest: "true" });
    expect(await latest()).toBe("v1.1");
    // Another edit leaves it, and the next release published takes over.
    await edit(2, { name: "Fixes" });
    expect(await latest()).toBe("v1.1");
    await edit(1, { makeLatest: "true" });
    expect(await latest()).toBe("v2");
    await edit(1, { makeLatest: "false" });
    expect(await latest()).toBe("v1.1");
    await edit(1, { makeLatest: "legacy" });
    await edit(2, { makeLatest: "legacy" });
    expect(await latest()).toBe("v1.1");
    // A draft asked to be the latest is once it's published, as gh makes one with assets.
    await as(stub, OWNER, "POST", "/releases", {
      tag: "v3",
      draft: true,
      makeLatest: "true",
    });
    expect(await latest()).toBe("v1.1");
    await edit(3, { draft: false });
    expect(await latest()).toBe("v3");
    expect(
      await as(stub, OWNER, "POST", "/releases", {
        tag: "v4",
        prerelease: true,
        makeLatest: "true",
      }),
    ).toMatchObject({ status: 422 });
    expect((await edit(3, { makeLatest: "yes" })).status).toBe(400);
  });

  it("makes a release's tag at a tag's commit or an older commit, asking the engine only for the last", async () => {
    const f = fakes();
    const asked: unknown[] = [];
    const OLD = "c".repeat(40);
    const SOME_OLD: unknown = expect.objectContaining({ oid: OLD });
    const ports: Repo.Ports = {
      ...f.ports,
      engine: { ...noEngine, code: reachFake(asked, [OLD]) },
    };
    const stub = await repo(nextRepo++, { ...f, ports });
    const post = (body: unknown): Promise<Answer> =>
      as(stub, OWNER, "POST", "/releases", body);
    expect((await post({ tag: "v1", target: "dev" })).status).toBe(201);
    expect((await post({ tag: "v1-again", target: "v1" })).status).toBe(201);
    expect(await tagOid(stub, "v1-again")).toBe(B);
    expect(
      (await post({ tag: "v1-full", target: "refs/tags/v1" })).status,
    ).toBe(201);
    expect(asked).toEqual([]);
    expect((await post({ tag: "v0", target: OLD })).status).toBe(201);
    expect(await tagOid(stub, "v0")).toBe(OLD);
    expect(asked).toEqual([{ action: "reach", params: SOME_OLD }]);
    // A commit that isn't here; and one nobody asks the engine about without the right to write.
    expect(await post({ tag: "v9", target: "d".repeat(40) })).toMatchObject({
      status: 422,
    });
    expect(asked).toHaveLength(2);
    expect(
      (
        await as(stub, STRANGER, "POST", "/releases", {
          tag: "v9",
          target: OLD,
        })
      ).status,
    ).toBe(403);
    expect(asked).toHaveLength(2);
  });

  it("a release's target is a commit here", async () => {
    const f = fakes();
    const asked: unknown[] = [];
    // Stored, as a commit a force push took back is, and reached by nothing here.
    const STORED = "e".repeat(40);
    const ports: Repo.Ports = {
      ...f.ports,
      engine: { ...noEngine, code: reachFake(asked, []) },
    };
    const stub = await repo(nextRepo++, { ...f, ports });
    const post = (body: unknown): Promise<Answer> =>
      as(stub, OWNER, "POST", "/releases", body);
    const refused = await post({ tag: "v0", target: STORED });
    const never = await post({ tag: "v0", target: "d".repeat(40) });
    expect(refused).toMatchObject({ status: 422 });
    // Answered as one never pushed, word for word but the id.
    expect(JSON.stringify(refused.body).replaceAll(STORED, "X")).toBe(
      JSON.stringify(never.body).replaceAll("d".repeat(40), "X"),
    );
    expect(await tagOid(stub, "v0")).toBeNull();
    // Nor as a draft's target.
    const draft = await post({ tag: "v0", target: STORED, draft: true });
    expect(draft.status).toBe(422);
    expect(asked.length).toBeGreaterThan(0);
  });

  it("tags only what a branch or a tag has been at, for a writer limited to some paths", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]), true, ["docs/"]);
    const OLD = "c".repeat(40);
    const ports: Repo.Ports = {
      ...f.ports,
      engine: { ...noEngine, code: reachFake([], [OLD]) },
    };
    const stub = await repo(nextRepo++, { ...f, ports });
    const post = (body: unknown): Promise<Answer> =>
      as(stub, MEMBER, "POST", "/releases", body);
    expect((await post({ tag: "v1", target: "dev" })).status).toBe(201);
    // Stored, as a proposal's or a job's commit is, and no branch's or tag's yet.
    expect(await post({ tag: "v0", target: OLD })).toMatchObject({
      status: 403,
    });
    expect(await tagOid(stub, "v0")).toBeNull();
    // A draft makes no tag; publishing it does, so that's refused.
    const draft = await post({ tag: "v0", target: OLD, draft: true });
    expect(draft.status).toBe(201);
    expect(
      (
        await as(
          stub,
          MEMBER,
          "PATCH",
          "/releases/" + String(release(draft).releaseId),
          { draft: false },
        )
      ).status,
    ).toBe(403);
    expect(await tagOid(stub, "v0")).toBeNull();
    // A full writer's release makes it a tag's, for everyone after.
    expect(
      (await as(stub, OWNER, "POST", "/releases", { tag: "v2", target: OLD }))
        .status,
    ).toBe(201);
    expect((await post({ tag: "v3", target: OLD })).status).toBe(201);
  });

  it("shows a draft only to a caller who may write, in one Tenant call", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const stub = await repo(nextRepo++, f);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1" });
    const draft = await as(stub, OWNER, "POST", "/releases", {
      tag: "v2",
      draft: true,
    });
    expect(release(draft).publishedAt).toBeNull();

    const tags = (a: Answer): string[] =>
      (a.body as { items: Releases.Val[] }).items.map((r) => r.tag);
    expect(tags(await as(stub, OWNER, "GET", "/releases"))).toEqual([
      "v2",
      "v1",
    ]);
    f.calls.length = 0;
    expect(tags(await as(stub, MEMBER, "GET", "/releases"))).toEqual([
      "v2",
      "v1",
    ]);
    expect(f.calls).toEqual(["role " + String(MEMBER)]);
    expect(tags(await as(stub, STRANGER, "GET", "/releases"))).toEqual(["v1"]);
    // A signed-out reader, through api.
    const anonymous = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "collab", anonymous: true },
    });
    expect(tags(await call(stub, anonymous, "GET", "/releases"))).toEqual([
      "v1",
    ]);
    expect((await as(stub, STRANGER, "GET", "/releases/2")).status).toBe(404);
    expect((await as(stub, STRANGER, "GET", "/releases/tags/v2")).status).toBe(
      404,
    );
    expect((await as(stub, MEMBER, "GET", "/releases/tags/v2")).status).toBe(
      200,
    );
    // A stranger's write to a draft learns nothing of it either.
    expect(
      (await as(stub, STRANGER, "PATCH", "/releases/2", { name: "x" })).status,
    ).toBe(404);
    expect(
      (await as(stub, STRANGER, "PATCH", "/releases/1", { name: "x" })).status,
    ).toBe(403);

    // Pages: newest first, `next` the last id when full.
    const page = await as(stub, OWNER, "GET", "/releases?limit=1");
    expect(page.body).toMatchObject({ next: "2" });
    const rest = await as(stub, OWNER, "GET", "/releases?limit=1&before=2");
    expect(tags(rest)).toEqual(["v1"]);
  });

  it("answers a tags page's published releases in one read, never a draft, and at most 100 tags", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const stub = await repo(nextRepo++, f);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1", name: "One" });
    await as(stub, OWNER, "POST", "/releases", { tag: "v2", prerelease: true });
    await as(stub, OWNER, "POST", "/releases", { tag: "v3", draft: true });
    const ofTags = async (who: number, tags: readonly string[]) => {
      const q = new URLSearchParams(tags.map((t) => ["tag", t]));
      return as(stub, who, "GET", "/releases/tags?" + q.toString());
    };
    const answer = await ofTags(MEMBER, ["v1", "v2", "v3", "nope", "v1/rc"]);
    expect(answer.status).toBe(200);
    const items = [...(answer.body as { items: Releases.OfTag[] }).items].sort(
      (a, b) => a.tag.localeCompare(b.tag),
    );
    // The draft is left out even for a writer: a tags page shows published releases.
    expect(items).toEqual([
      { tag: "v1", releaseId: 1, name: "One", prerelease: false },
      { tag: "v2", releaseId: 2, name: null, prerelease: true },
    ]);
    expect((await ofTags(MEMBER, [])).body).toEqual({ items: [] });
    const many = Array.from({ length: 101 }, (_, i) => "t" + String(i));
    expect((await ofTags(MEMBER, many)).status).toBe(422);
    expect((await ofTags(MEMBER, many.slice(1))).status).toBe(200);
  });

  it("lets a signed-out reader, who calls with no claims, read a public repository's releases", async () => {
    // web calls on the viewer's own seal, so a stranger's read comes with none: the tags page and
    // the releases page read as GitHub's do for anyone, drafts and writes still refused.
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1", name: "One" });
    await as(stub, OWNER, "POST", "/releases", { tag: "v2", draft: true });
    // toMatchObject holds an array to its length: v1 alone, the draft left out.
    expect((await call(stub, null, "GET", "/releases")).body).toMatchObject({
      items: [{ tag: "v1" }],
    });
    const ofTags = await call(
      stub,
      null,
      "GET",
      "/releases/tags?tag=v1&tag=v2&tag=deployed%2Fx%2F1",
    );
    expect(ofTags.body).toEqual({
      items: [{ tag: "v1", releaseId: 1, name: "One", prerelease: false }],
    });
    expect((await call(stub, null, "GET", "/releases/tags/v1")).status).toBe(
      200,
    );
    expect((await call(stub, null, "GET", "/releases/latest")).status).toBe(
      200,
    );
    expect((await call(stub, null, "GET", "/releases/1/assets")).status).toBe(
      200,
    );
    expect((await call(stub, null, "GET", "/releases/2")).status).toBe(404);
    expect(
      (await call(stub, null, "POST", "/releases", { tag: "v3" })).status,
    ).toBe(401);
  });

  it("uploads an asset through RepoService to R2, completes it, and downloads it", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1" });
    const bytes = new TextEncoder().encode("hello, release");
    const up = await service(
      OWNER,
      "POST",
      "/repos/" +
        String(repoId) +
        "/releases/1/assets?name=app.tar.gz&label=App",
      {
        body: bytes,
        headers: {
          "Content-Type": "application/gzip",
          "Content-Length": String(bytes.length),
        },
      },
    );
    expect(up.status).toBe(201);
    const asset = await up.json<Releases.AssetVal>();
    expect(asset).toMatchObject({
      repoId,
      releaseId: 1,
      name: "app.tar.gz",
      label: "App",
      contentType: "application/gzip",
      bytes: bytes.length,
      state: "uploaded",
      uploader: { accountId: OWNER, ownerId: null },
      downloads: 0,
    });
    const key = "releases/" + String(repoId) + "/" + String(asset.assetId);
    expect((await env.packs.head(key))?.size).toBe(bytes.length);
    expect(
      release(await as(stub, STRANGER, "GET", "/releases/1")).assets.map(
        (a) => a.name,
      ),
    ).toEqual(["app.tar.gz"]);
    expect(
      (
        (await as(stub, STRANGER, "GET", "/releases/1/assets"))
          .body as unknown[]
      ).length,
    ).toBe(1);

    const down = await service(
      STRANGER,
      "GET",
      "/repos/" + String(repoId) + "/releases/assets/" + String(asset.assetId),
    );
    expect(down.status).toBe(200);
    expect(down.headers.get("Content-Type")).toBe("application/gzip");
    expect(down.headers.get("Content-Length")).toBe(String(bytes.length));
    expect(down.headers.get("Content-Disposition")).toBe(
      "attachment; filename=\"app.tar.gz\"; filename*=UTF-8''app.tar.gz",
    );
    expect(down.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await down.text()).toBe("hello, release");
    const read = await as(
      stub,
      STRANGER,
      "GET",
      "/releases/assets/" + String(asset.assetId),
    );
    expect((read.body as Releases.AssetVal).downloads).toBe(1);

    // No length: 411. A stranger: refused at the reserve, nothing stored.
    const noLength = await service(
      OWNER,
      "POST",
      "/repos/" + String(repoId) + "/releases/1/assets?name=x",
      { headers: { "Content-Type": "text/plain" } },
    );
    expect(noLength.status).toBe(411);
    await noLength.body?.cancel();
    const stranger = await service(
      STRANGER,
      "POST",
      "/repos/" + String(repoId) + "/releases/1/assets?name=y",
      {
        body: bytes,
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": String(bytes.length),
        },
      },
    );
    expect(stranger.status).toBe(403);
    await stranger.body?.cancel();
  });

  it("takes reserve and complete from RepoService's own claim only, and checks the bytes", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1" });
    const reserve = {
      name: "a.bin",
      contentType: "application/octet-stream",
      bytes: 5,
    };
    // A principal (or a front) can't reserve itself.
    expect(
      (await as(stub, OWNER, "POST", "/releases/1/assets/reserve", reserve))
        .status,
    ).toBe(401);
    const onOwner = await repoClaim({
      kind: "service",
      purpose: "assets",
      on: await sealOf(OWNER),
    });
    const reserved = await call(
      stub,
      onOwner,
      "POST",
      "/releases/1/assets/reserve",
      reserve,
    );
    expect(reserved.status).toBe(201);
    const r = reserved.body as Releases.AssetReserved;
    expect(r.asset.state).toBe("uploading");
    expect(r.key).toBe(
      "releases/" + String(repoId) + "/" + String(r.asset.assetId),
    );
    // Uploading: listed to a writer, as uploading (the release and the page), and neither listed
    // to nor readable by a reader.
    expect(
      release(await as(stub, OWNER, "GET", "/releases/1")).assets.map(
        (a) => a.state,
      ),
    ).toEqual(["uploading"]);
    const page = (await as(stub, OWNER, "GET", "/releases")).body as {
      readonly items: readonly Releases.Val[];
    };
    expect(page.items[0]?.assets.map((a) => a.name)).toEqual(["a.bin"]);
    expect(
      release(await as(stub, STRANGER, "GET", "/releases/1")).assets,
    ).toEqual([]);
    const strangers = (await as(stub, STRANGER, "GET", "/releases")).body as {
      readonly items: readonly Releases.Val[];
    };
    expect(strangers.items[0]?.assets).toEqual([]);
    expect(
      (
        await as(
          stub,
          STRANGER,
          "GET",
          "/releases/assets/" + String(r.asset.assetId),
        )
      ).status,
    ).toBe(404);

    const forOwner = await repoClaim({
      kind: "service",
      purpose: "assets",
      for: OWNER,
    });
    const completePath =
      "/releases/assets/" + String(r.asset.assetId) + "/complete";
    const wrong = await call(stub, forOwner, "POST", completePath, {
      bytes: 4,
    });
    expect(wrong.status).toBe(422);
    const done = await call(stub, forOwner, "POST", completePath, { bytes: 5 });
    expect(done.status).toBe(200);
    expect((done.body as Releases.AssetVal).state).toBe("uploaded");

    // The 422s: a name the release has, bytes outside 1 to 2 GiB.
    const again = async (body: unknown): Promise<Answer> =>
      call(
        stub,
        await repoClaim({
          kind: "service",
          purpose: "assets",
          on: await sealOf(OWNER),
        }),
        "POST",
        "/releases/1/assets/reserve",
        body,
      );
    expect(await again(reserve)).toMatchObject({
      status: 422,
      body: { type: "validation", message: "already_exists" },
    });
    expect((await again({ ...reserve, name: "b", bytes: 0 })).status).toBe(422);
    expect(
      (await again({ ...reserve, name: "b", bytes: 2 * 1024 ** 3 + 1 })).status,
    ).toBe(422);
  });

  it("deletes a release and an asset, leaving the tag, their bytes deleted by the queue", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1" });
    const upload = async (name: string): Promise<Releases.AssetVal> => {
      const res = await service(
        OWNER,
        "POST",
        "/repos/" + String(repoId) + "/releases/1/assets?name=" + name,
        {
          body: new TextEncoder().encode(name),
          headers: {
            "Content-Type": "text/plain",
            "Content-Length": String(name.length),
          },
        },
      );
      expect(res.status).toBe(201);
      return await res.json<Releases.AssetVal>();
    };
    const one = await upload("one.txt");
    const two = await upload("two.txt");
    const keyOf = (a: Releases.AssetVal): string =>
      "releases/" + String(repoId) + "/" + String(a.assetId);

    // A rename to a name the release has is refused; a free one is taken.
    const rename = (name: string): Promise<Answer> =>
      as(stub, OWNER, "PATCH", "/releases/assets/" + String(one.assetId), {
        name,
      });
    expect((await rename("two.txt")).status).toBe(422);
    expect(((await rename("uno.txt")).body as Releases.AssetVal).name).toBe(
      "uno.txt",
    );

    expect(
      (
        await as(
          stub,
          OWNER,
          "DELETE",
          "/releases/assets/" + String(one.assetId),
        )
      ).status,
    ).toBe(204);
    expect(await queuedDeletes(stub)).toEqual([[keyOf(one)]]);
    await drainDeletes(stub);
    expect(await env.packs.head(keyOf(one))).toBeNull();
    expect(await env.packs.head(keyOf(two))).not.toBeNull();

    expect((await as(stub, OWNER, "DELETE", "/releases/1")).status).toBe(204);
    expect((await as(stub, OWNER, "GET", "/releases/1")).status).toBe(404);
    expect(await tagOid(stub, "v1")).toBe(A);
    expect(await queuedDeletes(stub)).toEqual([[keyOf(two)]]);
    await drainDeletes(stub);
    expect(await env.packs.head(keyOf(two))).toBeNull();
    expect(await queuedDeletes(stub)).toEqual([]);
  });

  it("frees a failed upload's name at once, and removes an upload left unfinished once it's stale", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1" });
    const upload = (body: string, length: number): Promise<Response> =>
      service(
        OWNER,
        "POST",
        "/repos/" + String(repoId) + "/releases/1/assets?name=a.txt",
        {
          body: new TextEncoder().encode(body),
          headers: {
            "Content-Type": "text/plain",
            "Content-Length": String(length),
          },
        },
      );
    // A body shorter than its length fails, and its name is free for the retry, not for an hour.
    expect((await upload("abc", 10)).status).toBe(400);
    expect((await upload("abcdefghij", 10)).status).toBe(201);

    // A reserve whose upload never comes back: gone STALE_UPLOAD_MS later, its bytes uncounted.
    const onOwner = await repoClaim({
      kind: "service",
      purpose: "assets",
      on: await sealOf(OWNER),
    });
    const reserved = await call(
      stub,
      onOwner,
      "POST",
      "/releases/1/assets/reserve",
      { name: "b.bin", contentType: "application/octet-stream", bytes: 7 },
    );
    expect(reserved.status).toBe(201);
    const { asset } = reserved.body as Releases.AssetReserved;
    await sqlOf(stub, (sql) => {
      // As if the hour had passed: the asset untouched since, its expiry due.
      sql.exec(
        "UPDATE release_assets SET updated_at = updated_at - ? WHERE asset_id = ?",
        STALE_UPLOAD_MS + 1,
        asset.assetId,
      );
      sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'releases/expire-upload' AND payload LIKE ?",
        '%"assetId":' + String(asset.assetId) + "%",
      );
    });
    for (let i = 0; i < 3; i++) await runDurableObjectAlarm(stub);
    const left = await sqlOf(stub, (sql) =>
      sql
        .exec<{ name: string }>(
          "SELECT name FROM release_assets WHERE release_id = 1 ORDER BY asset_id",
        )
        .toArray()
        .map((r) => r.name),
    );
    expect(left).toEqual(["a.txt"]);
    expect(f.calls).toContain(
      "settle asset-gone:" + String(asset.assetId) + " -7 -",
    );
  });

  it("uploads an asset in parts: begun and completed at the object, each part through RepoService", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1" });
    const first = new Uint8Array(5 * 1024 ** 2).fill(97);
    const last = new TextEncoder().encode("the end");
    const size = first.length + last.length;
    const begun = await as(stub, OWNER, "POST", "/releases/1/assets/uploads", {
      name: "big.bin",
      label: "Big",
      contentType: "application/octet-stream",
      bytes: size,
    });
    expect(begun.status).toBe(201);
    const { asset, partSize } = begun.body as Releases.AssetBegun;
    expect(partSize).toBe(64 * 1024 ** 2);
    expect(asset).toMatchObject({
      name: "big.bin",
      label: "Big",
      bytes: size,
      state: "uploading",
      uploader: { accountId: OWNER, ownerId: null },
    });
    // The upload's id stays in the object: not in the answer, but on the row.
    expect(JSON.stringify(begun.body)).not.toContain("uploadId");
    expect(
      await sqlOf(
        stub,
        (sql) =>
          sql
            .exec<{ uploadId: string | null }>(
              "SELECT upload_id AS uploadId FROM release_assets WHERE asset_id = ?",
              asset.assetId,
            )
            .one().uploadId,
      ),
    ).toEqual(expect.any(String));
    expect(f.calls).toContain("reserve release-asset " + String(size));

    const partPath = (n: number): string =>
      "/repos/" +
      String(repoId) +
      "/releases/assets/" +
      String(asset.assetId) +
      "/parts/" +
      String(n);
    const put = (who: number, n: number, body: Uint8Array): Promise<Response> =>
      service(who, "PUT", partPath(n), {
        body,
        headers: { "Content-Length": String(body.length) },
      });
    const updatedAt = async (): Promise<number> =>
      await sqlOf(
        stub,
        (sql) =>
          sql
            .exec<{ t: number }>(
              "SELECT updated_at AS t FROM release_assets WHERE asset_id = ?",
              asset.assetId,
            )
            .one().t,
      );
    await sqlOf(stub, (sql) =>
      sql.exec(
        "UPDATE release_assets SET updated_at = 1 WHERE asset_id = ?",
        asset.assetId,
      ),
    );
    const one = await put(OWNER, 1, first);
    expect(one.status).toBe(200);
    const p1 = await one.json<Releases.AssetPart>();
    expect(p1.partNumber).toBe(1);
    // A part keeps the upload alive.
    expect(await updatedAt()).toBeGreaterThan(1);

    // Another writer, a stranger, a part number past 10000, no length, a part past 64 MiB.
    const member = await put(MEMBER, 2, last);
    expect(member.status).toBe(403);
    await member.body?.cancel();
    const stranger = await put(STRANGER, 2, last);
    expect(stranger.status).toBe(403);
    await stranger.body?.cancel();
    const past = await put(OWNER, 10_001, last);
    expect(past.status).toBe(422);
    await past.body?.cancel();
    const noLength = await service(OWNER, "PUT", partPath(2));
    expect(noLength.status).toBe(411);
    await noLength.body?.cancel();
    const tooLarge = await service(OWNER, "PUT", partPath(2), {
      body: last,
      headers: { "Content-Length": String(64 * 1024 ** 2 + 1) },
    });
    expect(tooLarge.status).toBe(413);
    await tooLarge.body?.cancel();

    const two = await put(OWNER, 2, last);
    expect(two.status).toBe(200);
    const p2 = await two.json<Releases.AssetPart>();

    const completePath =
      "/releases/assets/" + String(asset.assetId) + "/parts/complete";
    // Another writer can't complete it; parts R2 refuses leave the upload for a retry.
    expect(
      (await as(stub, MEMBER, "POST", completePath, { parts: [p1, p2] }))
        .status,
    ).toBe(403);
    expect(
      (
        await as(stub, OWNER, "POST", completePath, {
          parts: [p1, { ...p2, etag: "nope" }],
        })
      ).status,
    ).toBe(400);
    expect(
      (await as(stub, OWNER, "POST", completePath, { parts: [] })).status,
    ).toBe(422);
    const done = await as(stub, OWNER, "POST", completePath, {
      parts: [p1, p2],
    });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ state: "uploaded", bytes: size });
    const key = "releases/" + String(repoId) + "/" + String(asset.assetId);
    expect((await env.packs.head(key))?.size).toBe(size);
    // Completing again answers it again; a part after the complete is refused.
    expect(
      (await as(stub, OWNER, "POST", completePath, { parts: [p1, p2] })).body,
    ).toMatchObject({ state: "uploaded" });
    const late = await put(OWNER, 3, last);
    expect(late.status).toBe(409);
    await late.body?.cancel();

    const down = await service(
      STRANGER,
      "GET",
      "/repos/" + String(repoId) + "/releases/assets/" + String(asset.assetId),
    );
    expect(down.status).toBe(200);
    const got = new Uint8Array(await down.arrayBuffer());
    expect(got.length).toBe(size);
    expect(new TextDecoder().decode(got.slice(first.length))).toBe("the end");
  });

  it("removes an upload in parts whose size isn't the one reserved, and refuses one begun whole", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1" });
    const begun = await as(stub, OWNER, "POST", "/releases/1/assets/uploads", {
      name: "short.bin",
      contentType: "application/octet-stream",
      bytes: 7,
    });
    expect(begun.status).toBe(201);
    const { asset } = begun.body as Releases.AssetBegun;
    const bytes = new TextEncoder().encode("abcde");
    const part = await service(
      OWNER,
      "PUT",
      "/repos/" +
        String(repoId) +
        "/releases/assets/" +
        String(asset.assetId) +
        "/parts/1",
      { body: bytes, headers: { "Content-Length": String(bytes.length) } },
    );
    expect(part.status).toBe(200);
    const p1 = await part.json<Releases.AssetPart>();
    const done = await as(
      stub,
      OWNER,
      "POST",
      "/releases/assets/" + String(asset.assetId) + "/parts/complete",
      { parts: [p1] },
    );
    expect(done).toMatchObject({
      status: 422,
      body: { message: "the upload has 5 bytes, not the 7 reserved" },
    });
    // Gone at once, its bytes uncounted and its R2 object's delete queued; its name free again.
    expect(
      (
        await as(
          stub,
          OWNER,
          "GET",
          "/releases/assets/" + String(asset.assetId),
        )
      ).status,
    ).toBe(404);
    const key = "releases/" + String(repoId) + "/" + String(asset.assetId);
    expect(await queuedDeletes(stub)).toEqual([[key]]);
    await drainDeletes(stub);
    expect(await env.packs.head(key)).toBeNull();
    expect(f.calls).toContain(
      "settle asset-gone:" + String(asset.assetId) + " -7 -",
    );

    // An asset reserved for one request has no upload in parts: its parts and complete are 409.
    const reserved = await call(
      stub,
      await repoClaim({
        kind: "service",
        purpose: "assets",
        on: await sealOf(OWNER),
      }),
      "POST",
      "/releases/1/assets/reserve",
      { name: "short.bin", contentType: "text/plain", bytes: 3 },
    );
    expect(reserved.status).toBe(201);
    const whole = (reserved.body as Releases.AssetReserved).asset;
    expect(
      (
        await as(
          stub,
          OWNER,
          "POST",
          "/releases/assets/" + String(whole.assetId) + "/parts/complete",
          { parts: [p1] },
        )
      ).status,
    ).toBe(409);
    // The part's place is RepoService's alone.
    expect(
      (
        await as(
          stub,
          OWNER,
          "POST",
          "/releases/assets/" + String(whole.assetId) + "/parts",
          {},
        )
      ).status,
    ).toBe(401);
  });

  it("counts an asset's bytes to the owner's storage while its row exists, and refuses one past the plan", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    await as(stub, OWNER, "POST", "/releases", { tag: "v1" });
    const upload = async (name: string): Promise<Response> =>
      await service(
        OWNER,
        "POST",
        "/repos/" + String(repoId) + "/releases/1/assets?name=" + name,
        {
          body: new TextEncoder().encode(name),
          headers: {
            "Content-Type": "text/plain",
            "Content-Length": String(name.length),
          },
        },
      );
    const settled = async (): Promise<string[]> => {
      for (let i = 0; i < 3; i++) await runDurableObjectAlarm(stub);
      return f.calls.filter((c) => c.startsWith("settle "));
    };
    const one = await (await upload("one.txt")).json<Releases.AssetVal>();
    const two = await (await upload("two.txt")).json<Releases.AssetVal>();
    expect(f.calls.filter((c) => c.startsWith("reserve "))).toEqual([
      "reserve release-asset 7",
      "reserve release-asset 7",
    ]);
    expect(await settled()).toEqual([
      "settle asset:" + String(one.assetId) + " 7 res-1",
      "settle asset:" + String(two.assetId) + " 7 res-1",
    ]);
    f.calls.length = 0;
    await as(stub, OWNER, "DELETE", "/releases/assets/" + String(one.assetId));
    expect(await settled()).toEqual([
      "settle asset-gone:" + String(one.assetId) + " -7 -",
    ]);
    f.calls.length = 0;
    await as(stub, OWNER, "DELETE", "/releases/1");
    expect(await settled()).toEqual(["settle release-gone:1 -7 -"]);

    // Past the plan: 403, and nothing stored or counted.
    const full = fakes(new Map(), false);
    const fullRepo = nextRepo++;
    const fullStub = await repo(fullRepo, full);
    await as(fullStub, OWNER, "POST", "/releases", { tag: "v1" });
    const refused = await service(
      OWNER,
      "POST",
      "/repos/" + String(fullRepo) + "/releases/1/assets?name=big.bin",
      {
        body: new TextEncoder().encode("big"),
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": "3",
        },
      },
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toMatch(/exceed the plan/);
    for (let i = 0; i < 3; i++) await runDurableObjectAlarm(fullStub);
    expect(full.calls.filter((c) => c.startsWith("settle "))).toEqual([]);
    expect(
      (
        (await as(fullStub, OWNER, "GET", "/releases/1/assets"))
          .body as unknown[]
      ).length,
    ).toBe(0);
  });

  it("refuses a bad tag, a taken tag and a target that names nothing here with 422", async () => {
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    const post = (body: unknown): Promise<Answer> =>
      as(stub, OWNER, "POST", "/releases", body);
    expect(await post({ tag: "bad..tag" })).toMatchObject({
      status: 422,
      body: { type: "validation" },
    });
    expect((await post({ tag: "" })).status).toBe(422);
    expect((await post({ tag: "v1" })).status).toBe(201);
    expect(await post({ tag: "v1" })).toMatchObject({
      status: 422,
      body: { message: "already_exists" },
    });
    const badTarget = {
      status: 422,
      body: {
        type: "validation",
        message: "target_commitish must be a branch, a tag or a commit here",
      },
    };
    expect(await post({ tag: "v2", target: "nowhere" })).toMatchObject(
      badTarget,
    );
    // A draft's target is checked too, though its tag waits.
    expect(
      await post({ tag: "v2", target: "nowhere", draft: true }),
    ).toMatchObject(badTarget);
    // Renaming a release's tag to one with a release.
    await post({ tag: "v2" });
    expect(
      (await as(stub, OWNER, "PATCH", "/releases/2", { tag: "v1" })).status,
    ).toBe(422);
    expect((await post({ tag: 3 })).status).toBe(400);
  });

  it("bounds a release's text as main did: name 1,000 characters, body 125,000, tag and target 250", async () => {
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    const post = (body: unknown): Promise<Answer> =>
      as(stub, OWNER, "POST", "/releases", body);
    for (const [body, field] of [
      [{ tag: "v1", name: "n".repeat(1001) }, "name"],
      [{ tag: "v1", body: "b".repeat(125_001) }, "body"],
      [{ tag: "t".repeat(251) }, "tag_name"],
      [{ tag: "v1", target: "m".repeat(251) }, "target_commitish"],
    ] as const) {
      const r = await post(body);
      expect(r.status, field).toBe(422);
      expect(String(Reflect.get(Object(r.body), "message"))).toMatch(
        new RegExp("^" + field + " "),
      );
    }
    expect(
      (
        await post({
          tag: "v1",
          name: "n".repeat(1000),
          body: "b".repeat(125_000),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await as(stub, OWNER, "PATCH", "/releases/1", {
          body: "b".repeat(125_001),
        })
      ).status,
    ).toBe(422);
  });
});

describe("the releases fixtures, replayed against the Domain", () => {
  const W = ACCOUNTS;
  const authOf = async (caller: Caller): Promise<string | null> => {
    if (caller.kind !== "seal") return null;
    return sealOf(W[caller.as]);
  };

  /** personRepo, public and person's, main at MAIN; built once, the fixtures in order over it. */
  let built: Promise<Stub> | undefined;
  const world = (): Promise<Stub> => (built ??= build());

  async function build(): Promise<Stub> {
    const stub = await repo(REPOS.personRepo, fakes(), W.person);
    expect(
      await sqlOf(stub, (sql) => RefsSql.select(sql, "refs/heads/main")?.oid),
    ).toBe(MAIN);
    return stub;
  }

  for (const f of Object.values(RELEASES_FIXTURES)) {
    it(f.name, async () => {
      const stub = await world();
      const auth = await authOf(f.caller);
      await expectFixtureAnswer(
        f,
        await stub.fetch("https://repo" + f.path, {
          method: f.method,
          headers: {
            ...(auth === null ? {} : { Authorization: "Bearer " + auth }),
            ...(f.body === null ? {} : { "Content-Type": "application/json" }),
          },
          ...(f.body === null ? {} : { body: JSON.stringify(f.body) }),
        }),
      );
    });
  }
});
