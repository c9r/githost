// Deployments, their statuses and environments over HTTP, in the Workers runtime: the Repo object's
// routes with fake ports (the Tenant's role from a map). Covers a deployment of a branch, a tag and a
// commit by id, required contexts' 409, statuses moving their deployment, auto_inactive, the delete
// rule, environments made by a deployment and by PUT, and who may.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { Principal, Sub } from "@githost/lib/claims";
import * as Acts from "../src/acts/acts.ts";
import type * as Deployments from "../src/deployments/deployments.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { unusedForks } from "./fixtures/forks-port.ts";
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
        approvers: () => Promise.resolve([]),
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
        liveRepos: async (ids: readonly number[]) => new Set(ids),
        wikiOf: async () => null,
        settle: () => Promise.reject(new Error("unused")),
        restore: async () => undefined,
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

const deployment = (a: Answer): Deployments.Val => a.body as Deployments.Val;
const status = (a: Answer): Deployments.StatusVal =>
  a.body as Deployments.StatusVal;

function sqlOf<T>(
  stub: Stub,
  fn: (sql: DurableObjectState["storage"]["sql"]) => T,
): Promise<T> {
  return runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
    fn(state.storage.sql),
  );
}

/** A commit status at `oid` as ci keeps its newest: rank 0 failing, 1 pending, 2 passing. */
const statusAt = (stub: Stub, oid: string, context: string, rank: number) =>
  sqlOf(stub, (sql) => {
    sql.exec(
      "INSERT OR REPLACE INTO ci_status_latest (oid, context, status_id, rank) VALUES (?, ?, ?, ?)",
      oid,
      context,
      1,
      rank,
    );
  });

let nextRepo = 7600;

describe("deployments", () => {
  it("deploys a branch's tip to production by default, and makes the environment", async () => {
    const f = fakes();
    const repoId = nextRepo++;
    const stub = await repo(repoId, f);
    const made = await as(stub, OWNER, "POST", "/deployments", {
      ref: "main",
      requiredContexts: [],
      payload: { web: true },
      description: "Ship it",
    });
    expect(made.status).toBe(201);
    expect(deployment(made)).toMatchObject({
      repoId,
      deploymentId: 1,
      sha: A,
      ref: "main",
      task: "deploy",
      payload: { web: true },
      environment: "production",
      originalEnvironment: "production",
      description: "Ship it",
      creator: { accountId: OWNER, ownerId: null },
      transient: false,
      production: true,
      environmentUrl: "",
    });
    expect(deployment(made).state).toBeUndefined();
    const envs = await as(stub, STRANGER, "GET", "/environments");
    expect(envs.body).toMatchObject({
      total: 1,
      items: [{ name: "production", environmentId: 1 }],
      newest: [{ deploymentId: 1 }],
    });

    // Another environment, named with another case, is the one environment.
    const staging = await as(stub, OWNER, "POST", "/deployments", {
      ref: "dev",
      environment: "Staging",
      requiredContexts: [],
      payload: "a string",
    });
    expect(deployment(staging)).toMatchObject({
      sha: B,
      environment: "Staging",
      production: false,
      payload: "a string",
    });
    const again = await as(stub, OWNER, "POST", "/deployments", {
      ref: "dev",
      environment: "staging",
      requiredContexts: [],
    });
    expect(deployment(again).environment).toBe("Staging");
    expect((await as(stub, OWNER, "GET", "/environments")).body).toMatchObject({
      total: 2,
    });

    // Lists: newest first, by environment (any case), by sha, by ref.
    const list = async (q: string): Promise<number[]> =>
      (
        (await as(stub, STRANGER, "GET", "/deployments" + q)).body as {
          items: Deployments.Val[];
        }
      ).items.map((d) => d.deploymentId);
    expect(await list("")).toEqual([3, 2, 1]);
    expect(await list("?environment=STAGING")).toEqual([3, 2]);
    expect(await list("?sha=" + A)).toEqual([1]);
    expect(await list("?ref=dev&limit=1")).toEqual([3]);
    expect(await list("?before=3&limit=1")).toEqual([2]);
    // The owner's reads and writes ask no Tenant; only the stranger's are asked.
    expect(f.calls.filter((c) => c !== "role " + String(STRANGER))).toEqual([]);
  });

  it("deploys a tag, and a commit by id the engine finds here; 422 for a ref naming nothing", async () => {
    const f = fakes();
    const asked: unknown[] = [];
    const C = "c".repeat(40);
    const ports: Repo.Ports = {
      ...f.ports,
      engine: { ...noEngine, code: reachFake(asked, [C]) },
    };
    const stub = await repo(nextRepo++, { ...f, ports });
    expect(
      (await as(stub, OWNER, "POST", "/releases", { tag: "v1" })).status,
    ).toBe(201);
    const post = (ref: string): Promise<Answer> =>
      as(stub, OWNER, "POST", "/deployments", { ref, requiredContexts: [] });
    expect(deployment(await post("v1")).sha).toBe(A);
    expect(deployment(await post("refs/tags/v1")).sha).toBe(A);
    // A branch's tip by id: no engine call.
    expect(deployment(await post(B)).sha).toBe(B);
    expect(asked).toEqual([]);
    expect(deployment(await post(C)).sha).toBe(C);
    expect(asked).toHaveLength(1);
    const none = await post("nope");
    expect(none.status).toBe(422);
    expect(none.body).toMatchObject({ message: "No ref found for: nope" });
    expect((await post("d".repeat(40))).status).toBe(422);
  });

  it("answers 409 while the commit's contexts don't pass, unless none are required", async () => {
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    await statusAt(stub, A, "ci/build", 2);
    await statusAt(stub, A, "ci/lint", 0);
    const post = (body: object): Promise<Answer> =>
      as(stub, OWNER, "POST", "/deployments", { ref: "main", ...body });
    const refused = await post({});
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      message:
        "Conflict: Commit status checks failed for main (ci/lint: failure).",
    });
    expect((await post({ requiredContexts: ["ci/build"] })).status).toBe(201);
    // A required context nothing reported is pending.
    expect(
      (await post({ requiredContexts: ["ci/build", "ci/deploy"] })).body,
    ).toMatchObject({
      message:
        "Conflict: Commit status checks failed for main (ci/deploy: pending).",
    });
    expect((await post({ requiredContexts: [] })).status).toBe(201);
    await statusAt(stub, A, "ci/lint", 2);
    expect((await post({})).status).toBe(201);
  });

  it("moves a deployment with each status, and a success marks the earlier ones inactive", async () => {
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    const deploy = async (): Promise<number> =>
      deployment(
        await as(stub, OWNER, "POST", "/deployments", {
          ref: "main",
          environment: "qa",
          requiredContexts: [],
        }),
      ).deploymentId;
    const one = await deploy();
    const report = (id: number, body: object): Promise<Answer> =>
      as(stub, OWNER, "POST", "/deployments/" + String(id) + "/statuses", body);
    const going = await report(one, { state: "in_progress" });
    expect(going.status).toBe(201);
    expect(status(going)).toMatchObject({
      deploymentId: one,
      statusId: 1,
      state: "in_progress",
      environment: "qa",
      description: "",
      targetUrl: "",
      logUrl: "",
    });
    const done = await report(one, {
      state: "success",
      logUrl: "https://ci.example/1",
      environmentUrl: "https://qa.example",
      description: "Deployed",
    });
    expect(status(done)).toMatchObject({
      state: "success",
      logUrl: "https://ci.example/1",
      targetUrl: "https://ci.example/1",
      environmentUrl: "https://qa.example",
    });
    expect(
      deployment(
        await as(stub, STRANGER, "GET", "/deployments/" + String(one)),
      ),
    ).toMatchObject({
      state: "success",
      environmentUrl: "https://qa.example",
      statusDescription: "Deployed",
      logUrl: "https://ci.example/1",
    });

    const two = await deploy();
    await report(two, { state: "success" });
    const first = deployment(
      await as(stub, OWNER, "GET", "/deployments/" + String(one)),
    );
    expect(first.state).toBe("inactive");
    const history = await as(
      stub,
      STRANGER,
      "GET",
      "/deployments/" + String(one) + "/statuses",
    );
    expect(
      (history.body as { items: Deployments.StatusVal[] }).items.map(
        (s) => s.state,
      ),
    ).toEqual(["inactive", "success", "in_progress"]);
    expect(
      status(
        await as(
          stub,
          STRANGER,
          "GET",
          "/deployments/" + String(one) + "/statuses/1",
        ),
      ).state,
    ).toBe("in_progress");

    // auto_inactive false leaves the earlier one; a status naming another environment moves it.
    const three = await deploy();
    await report(three, { state: "success", autoInactive: false });
    expect(
      deployment(await as(stub, OWNER, "GET", "/deployments/" + String(two)))
        .state,
    ).toBe("success");
    await report(three, { state: "success", environment: "qa-2" });
    expect(
      deployment(await as(stub, OWNER, "GET", "/deployments/" + String(three))),
    ).toMatchObject({ environment: "qa-2", originalEnvironment: "qa" });
    // The status's description is at most 140 characters.
    expect(
      (await report(three, { state: "error", description: "x".repeat(141) }))
        .status,
    ).toBe(422);
    // Its addresses become links, so only http and https are taken, or "" for none.
    for (const field of ["targetUrl", "logUrl", "environmentUrl"]) {
      for (const url of ["javascript:alert(1)", "data:text/html,x", "/run/1"])
        expect(
          (await report(three, { state: "error", [field]: url })).status,
        ).toBe(422);
      for (const url of ["https://example.com/run/1", ""])
        expect(
          (await report(three, { state: "error", [field]: url })).status,
        ).toBe(201);
    }
    expect((await report(99, { state: "error" })).status).toBe(404);
    expect((await report(one, { state: "done" })).status).toBe(400);
  });

  it("deletes only an inactive deployment, or its environment's only one", async () => {
    const f = fakes();
    const stub = await repo(nextRepo++, f);
    const deploy = async (): Promise<number> =>
      deployment(
        await as(stub, OWNER, "POST", "/deployments", {
          ref: "main",
          requiredContexts: [],
        }),
      ).deploymentId;
    const one = await deploy();
    await as(stub, OWNER, "POST", "/deployments/1/statuses", {
      state: "success",
    });
    const two = await deploy();
    // Its own success, without auto_inactive, leaves the first active beside it.
    await as(stub, OWNER, "POST", "/deployments/2/statuses", {
      state: "success",
      autoInactive: false,
    });
    const refused = await as(
      stub,
      OWNER,
      "DELETE",
      "/deployments/" + String(one),
    );
    expect(refused.status).toBe(422);
    await as(stub, OWNER, "POST", "/deployments/1/statuses", {
      state: "inactive",
    });
    expect(
      (await as(stub, OWNER, "DELETE", "/deployments/" + String(one))).status,
    ).toBe(204);
    expect(
      (await as(stub, OWNER, "GET", "/deployments/" + String(one))).status,
    ).toBe(404);
    // Now the only one in production: deleted though it's active.
    expect(
      (await as(stub, OWNER, "DELETE", "/deployments/" + String(two))).status,
    ).toBe(204);
  });

  it("puts and deletes environments as an administrator, and refuses a rule it can't keep", async () => {
    const f = fakes(new Map([[MEMBER, "write"]]));
    const stub = await repo(nextRepo++, f);
    const made = await as(stub, OWNER, "PUT", "/environments/staging%2Feu", {});
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ name: "staging/eu" });
    expect(
      (await as(stub, STRANGER, "GET", "/environments/STAGING%2FEU")).body,
    ).toMatchObject({ name: "staging/eu" });
    expect(
      (
        await as(stub, OWNER, "PUT", "/environments/x", {
          rules: ["wait_timer"],
        })
      ).status,
    ).toBe(422);
    expect((await as(stub, MEMBER, "PUT", "/environments/y", {})).status).toBe(
      403,
    );
    expect(
      (await as(stub, MEMBER, "DELETE", "/environments/staging%2Feu")).status,
    ).toBe(403);
    expect(
      (await as(stub, OWNER, "DELETE", "/environments/staging%2Feu")).status,
    ).toBe(204);
    expect(
      (await as(stub, OWNER, "GET", "/environments/staging%2Feu")).status,
    ).toBe(404);
  });

  it("lets a writer deploy and a reader read; a stranger reads a public repository's", async () => {
    const f = fakes(
      new Map([
        [MEMBER, "write"],
        [STRANGER, "read"],
      ]),
    );
    const stub = await repo(nextRepo++, f);
    const made = await as(stub, MEMBER, "POST", "/deployments", {
      ref: "main",
      requiredContexts: [],
    });
    expect(made.status).toBe(201);
    expect(deployment(made).creator.accountId).toBe(MEMBER);
    expect(
      (
        await as(stub, STRANGER, "POST", "/deployments", {
          ref: "main",
          requiredContexts: [],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await as(stub, STRANGER, "POST", "/deployments/1/statuses", {
          state: "success",
        })
      ).status,
    ).toBe(403);
    expect((await call(stub, null, "GET", "/deployments")).status).toBe(200);
  });
});
