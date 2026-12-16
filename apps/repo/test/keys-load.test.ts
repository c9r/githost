// A repository's keys, end to end in the Workers runtime: a person saves one and lets an agent use it, the
// engine asks before each request, and every way of being cut off reaches the next one. The Tenants are
// real, and hear of agents as auth's Account stream tells them. Every key here is made up.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import * as KeyPlace from "@githost/lib/key-place";
import { openBox } from "@githost/lib/sealed-box";
import type * as Keys from "../src/keys/keys.ts";
import type { KeysDomain } from "../src/keys/keys-domain.ts";
import { handleRepoService } from "../src/service.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OWNER = 4701;
const ORG = 4702;
const WRITER = 4703;
let nextAgent = 2 ** 40 + 4701;

const VALUE = "made-up-" + "k".repeat(32);
const HOST = "api.example.com";
const BEARER: KeyPlace.Header = { header: "authorization", how: "bearer" };
const WHERE: KeyPlace.Place = {
  hosts: [HOST],
  headers: [BEARER],
  calls: [{ name: "deploy", method: "PUT", path: "/sites/*" }],
};
/** What auth tells a home of an agent that was revoked or retired (agents-ops.ts NO_GRANT). */
const NO_GRANT: Reach.AgentGrant = {
  scopes: {},
  repos: [],
  refs: null,
  paths: null,
  expiresAt: null,
};
const grantOn = (
  repos: readonly number[] | "all",
  expiresAt: number | null = null,
): Reach.AgentGrant => ({
  ...NO_GRANT,
  scopes: { contents: "write" },
  repos,
  expiresAt,
});

const person = (
  id: number,
  credential: Principal["credential"] = { kind: "signed-in" },
): Principal => ({
  kind: "user",
  id,
  login: "p" + String(id),
  owner: null,
  chain: [],
  token: null,
  session: null,
  credential,
  grantVersion: null,
});

interface Agent {
  readonly id: number;
  readonly ownerId: number;
  readonly chain: readonly number[];
}

const sealOf = (who: Principal): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: who });

interface Answered<T> {
  readonly status: number;
  readonly body: T;
}

async function call<T>(
  stub: { fetch(url: string, init: RequestInit): Promise<Response> },
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answered<T>> {
  const res = await stub.fetch("https://do.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const answered: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: answered as T };
}

const tenantOf = (id: number) =>
  env.TenantDomain.getByName("t" + String(id)) as never;
const repoOf = (id: number) =>
  env.RepoDomain.getByName("r" + String(id)) as never;
const keysOf = (id: number) =>
  env.KeysDomain.getByName("r" + String(id)) as never;

async function ok<T>(answer: Promise<Answered<T>>): Promise<T> {
  const { status, body } = await answer;
  if (status >= 300)
    throw new Error(String(status) + " " + JSON.stringify(body));
  return body;
}

/** auth's call to a Tenant. */
async function fromAuth(
  tenantId: number,
  path: string,
  purpose: string,
  body: unknown,
): Promise<void> {
  const token = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });
  await ok(call(tenantOf(tenantId), token, "POST", path, body));
}

/** The next events of an account's stream, at its home. */
const seqs = new Map<number, number>();
async function tell(
  id: number,
  homeId: number,
  ...events: readonly Record<string, unknown>[]
): Promise<void> {
  const from = seqs.get(id) ?? 0;
  seqs.set(id, from + events.length);
  await fromAuth(homeId, "/replication/deliver", "replication", {
    stream: { kind: "account", id },
    events: events.map((e, i) => ({
      ...e,
      accountId: id,
      seq: from + i + 1,
      at: 0,
    })) as unknown as Ingest.StreamEvent[],
  });
}

const versions = new Map<number, number>();
async function setGrant(
  agent: Agent,
  grant: Reach.AgentGrant | null,
  stopped: Reach.AgentStop | null = null,
): Promise<void> {
  const version = (versions.get(agent.id) ?? -1) + 1;
  versions.set(agent.id, version);
  await tell(agent.id, agent.ownerId, {
    type: "account/grant",
    version,
    grant,
    stopped,
  });
}

async function asOwner(
  tenantId: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  return ok(
    call(tenantOf(tenantId), await sealOf(person(OWNER)), method, path, body),
  );
}

/** An agent of `ownerId`, made by `maker` (the owner person by default), with a role on `repoId`. */
async function makeAgent(
  repoId: number,
  given: {
    ownerId?: number;
    maker?: Agent;
    grant?: Reach.AgentGrant | null;
    role?: "write" | null;
  } = {},
): Promise<Agent> {
  const id = nextAgent++;
  const ownerId = given.ownerId ?? OWNER;
  const chain =
    given.maker === undefined
      ? [OWNER]
      : [given.maker.id, ...given.maker.chain];
  const agent: Agent = { id, ownerId, chain };
  await tell(
    id,
    ownerId,
    {
      type: "account/created",
      login: "a" + String(id),
      kind: "Bot",
      ownerId,
      name: "",
    },
    { type: "account/chain", chain },
  );
  await setGrant(agent, given.grant === undefined ? null : given.grant);
  await addAccount(env.directory, { id, login: "a" + String(id) });
  await env.directory
    .prepare(
      "INSERT INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, ?, ?)",
    )
    .bind(id, ownerId, "a" + String(id), "a" + String(id))
    .run();
  const tenantId = tenantsOf.get(repoId) ?? OWNER;
  if (given.role === null) return agent;
  if (tenantId !== ownerId) {
    // Another owner's agent is invited, and its person accepts.
    const invited = await asOwner(tenantId, "POST", "/reach/invitations", {
      kind: "repo",
      repoId,
      inviteeId: id,
      role: "write",
    });
    const inviteId = String(Reflect.get(Object(invited), "inviteId"));
    await asOwner(
      tenantId,
      "POST",
      "/reach/invitations/" + inviteId + "/accept",
    );
  } else
    await asOwner(
      tenantId,
      "PUT",
      "/reach/access/" + String(repoId) + "/" + String(id),
      {
        role: "write",
        homeId: ownerId,
      },
    );
  return agent;
}

const tenantsOf = new Map<number, number>();
let names = 0;
async function makeRepo(
  ownerId = OWNER,
  visibility = "private",
): Promise<number> {
  const token = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: {
      kind: "service",
      purpose: "create",
      on: await sealOf(person(OWNER)),
    },
  });
  const res = await handleRepoService(
    new Request("https://repo/repos", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        owner: { id: ownerId },
        name: "keys-" + String(names++),
        visibility,
      }),
    }),
    env,
  );
  const made: unknown = await res.json();
  if (res.status !== 201) throw new Error(JSON.stringify(made));
  const repoId = Number(Reflect.get(Object(made), "repoId"));
  tenantsOf.set(repoId, ownerId);
  return repoId;
}

const asPerson = async <T>(
  repoId: number,
  method: string,
  path: string,
  body?: unknown,
  who = person(OWNER),
) => call<T>(repoOf(repoId), await sealOf(who), method, path, body);

const save = (
  repoId: number,
  part: Record<string, unknown> = {},
): Promise<Keys.View> =>
  ok(
    asPerson<Keys.View>(repoId, "POST", "/keys", {
      name: "SITE_TOKEN",
      value: VALUE,
      where: WHERE,
      ...part,
    }),
  );

const give = (
  repoId: number,
  key: Keys.View,
  agent: Agent,
  until: number | null = null,
) =>
  asPerson<Keys.View>(
    repoId,
    "PUT",
    "/keys/" + String(key.number) + "/users/" + String(agent.id),
    {
      ownerId: agent.ownerId,
      until,
    },
  );

/** The engine's question for one of its containers' requests. */
async function use(
  key: Keys.View,
  agent: Agent,
  part: Partial<Keys.UseBody> = {},
): Promise<Keys.UseAnswer> {
  const token = await testSeal({
    iss: "engine",
    key: TEST_KEYS.enginePrivate,
    sub: { kind: "service", purpose: "key", for: agent.id },
  });
  const repoId = Number(key.id.slice(1).split(".")[0]);
  return ok(
    call<Keys.UseAnswer>(keysOf(repoId), token, "POST", "/use", {
      key: key.id,
      host: HOST,
      method: "PUT",
      path: "/sites/maps",
      headers: [BEARER],
      ...part,
    }),
  );
}

/** Repo's queue, run until nothing more is due. */
async function settleRepo(repoId: number): Promise<void> {
  for (let i = 0; i < 20; i++)
    if (!(await runDurableObjectAlarm(repoOf(repoId)))) return;
}

async function transfer(
  repoId: number,
  from: number,
  to: number,
  generation: number,
): Promise<void> {
  const token = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: {
      kind: "service",
      purpose: "transfer",
      on: await sealOf(person(from)),
    },
  });
  await ok(
    call(repoOf(repoId), token, "POST", "/transfer", {
      from,
      to,
      toTenant: to,
      generation,
      reason: "user",
    }),
  );
  await settleRepo(repoId);
}

/** What the engine would put in the agent's container as it starts. */
async function held(
  repoId: number,
  agent: Agent,
): Promise<readonly Keys.Held[]> {
  const token = await testSeal({
    iss: "engine",
    key: TEST_KEYS.enginePrivate,
    sub: { kind: "service", purpose: "key", for: agent.id },
  });
  return (
    await ok(call<Keys.HeldAnswer>(keysOf(repoId), token, "GET", "/held"))
  ).keys;
}

/** A repository with a key that an agent may use. */
async function ready(given: Parameters<typeof makeAgent>[1] = {}) {
  const repoId = await makeRepo();
  const agent = await makeAgent(repoId, given);
  const key = await save(repoId);
  await ok(give(repoId, key, agent));
  expect(await use(key, agent)).toMatchObject({ may: true });
  return { repoId, agent, key };
}

beforeAll(async () => {
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id: OWNER, login: "p" + String(OWNER) });
  await addAccount(env.directory, { id: WRITER, login: "p" + String(WRITER) });
  await addAccount(env.directory, { id: ORG, login: "org" });
  for (const id of [OWNER, WRITER])
    await fromAuth(id, "/", "construct", {
      tenantId: id,
      kind: "User",
      firstOwner: null,
    });
  await fromAuth(ORG, "/", "construct", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: OWNER,
  });
  await tell(ORG, ORG, {
    type: "account/created",
    login: "org",
    kind: "Organization",
    ownerId: null,
    name: "",
  });
});

const pct = (xs: readonly number[], p: number): number =>
  xs[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0;

describe("load", () => {
  it("many agents, each with many requests at once, on one key", async () => {
    const repoId = await makeRepo();
    const key = await save(repoId);
    const agents: { agent: Agent; token: string }[] = [];
    for (let i = 0; i < 100; i++) {
      const agent = await makeAgent(repoId);
      await ok(give(repoId, key, agent));
      agents.push({
        agent,
        token: await testSeal({
          iss: "engine",
          key: TEST_KEYS.enginePrivate,
          sub: { kind: "service", purpose: "key", for: agent.id },
        }),
      });
    }
    const ask = (token: string) =>
      call<Keys.UseAnswer>(keysOf(repoId), token, "POST", "/use", {
        key: key.id,
        host: HOST,
        method: "PUT",
        path: "/sites/maps",
        headers: [BEARER],
      });
    for (const a of agents) expect((await ask(a.token)).body.may).toBe(true);
    const lines: string[] = [];
    // agents, at once for each, and questions for each.
    for (const [n, width, each] of [
      [1, 1, 200],
      [1, 15, 300],
      [10, 15, 60],
      [100, 1, 20],
      [100, 15, 30],
    ] as const) {
      const took: number[] = [];
      let wrong = 0;
      const began = Date.now();
      await Promise.all(
        agents.slice(0, n).flatMap(({ token }) => {
          let left = each;
          return Array.from({ length: width }, async () => {
            while (left-- > 0) {
              const at = Date.now();
              const { body } = await ask(token);
              if (!body.may) wrong++;
              took.push(Date.now() - at);
            }
          });
        }),
      );
      const all = Date.now() - began;
      took.sort((a, b) => a - b);
      lines.push(
        [
          `${n} agents x ${width} at once`,
          `${took.length} questions in ${all} ms`,
          `${Math.round((took.length / all) * 1000)}/s`,
          `p50 ${pct(took, 0.5)} p95 ${pct(took, 0.95)} p99 ${pct(took, 0.99)} max ${took.at(-1) ?? 0} ms`,
          `wrong ${wrong}`,
        ].join(" | "),
      );
    }
    // Thrown, so that the numbers reach the log.
    throw new Error("LOAD\n" + lines.join("\n"));
  }, 600_000);
});
