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
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import * as KeyPlace from "@githost/lib/key-place";
import { KNOWN_KEYS } from "@githost/lib/known-keys";
import { STANDARD_NAMES } from "@githost/lib/secret-names";
import { openBox } from "@githost/lib/sealed-box";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import type * as Keys from "../src/keys/keys.ts";
import type { KeysDomain } from "../src/keys/keys-domain.ts";
import { handleRepoService } from "../src/service.ts";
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
  makesRepos: false,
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
    })),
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
    /** The person who made it, in the directory (its `maker_id`): who its asks reach first. */
    madeBy?: number;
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
      "INSERT INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      ownerId,
      "a" + String(id),
      "a" + String(id),
      given.madeBy ?? given.maker?.id ?? null,
    )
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
const namesOf = new Map<number, string>();
const nameOf = (repoId: number): string => namesOf.get(repoId) ?? "";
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
        name: "keys-" + String(names),
        visibility,
      }),
    }),
    env,
  );
  const made: unknown = await res.json();
  if (res.status !== 201) throw new Error(JSON.stringify(made));
  const repoId = Number(Reflect.get(Object(made), "repoId"));
  tenantsOf.set(repoId, ownerId);
  namesOf.set(repoId, "keys-" + String(names++));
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

/** One of a container's requests that would carry `key`. */
const useOf = (key: Keys.View, part: Partial<Keys.Use> = {}): Keys.Use => ({
  key: key.id,
  host: HOST,
  method: "PUT",
  path: "/sites/maps",
  headers: [BEARER],
  ...part,
});

/** The engine's question for several of them at once. */
async function ask(
  repoId: number,
  agent: Agent,
  uses: readonly Keys.Use[],
): Promise<Answered<Keys.UseAnswer>> {
  const token = await testSeal({
    iss: "engine",
    key: TEST_KEYS.enginePrivate,
    sub: { kind: "service", purpose: "key", for: agent.id },
  });
  return call(keysOf(repoId), token, "POST", "/use", { uses });
}

/** Its question for one. */
async function use(
  key: Keys.View,
  agent: Agent,
  part: Partial<Keys.Use> = {},
): Promise<Keys.UseVerdict> {
  const repoId = Number(key.id.slice(1).split(".")[0]);
  const { answers } = await ok(ask(repoId, agent, [useOf(key, part)]));
  const [answer] = answers;
  if (answer === undefined || answers.length !== 1)
    throw new Error("one answer for one use");
  return answer;
}

/** Who Repo says is acting, for a call made to the keys object itself. */
const actorFor = (id: number): Audit.Actor => ({
  by: { kind: "user", id, owner: null, chain: [] },
  through: { kind: "signed-in", id: null, session: null },
  login: "p" + String(id),
});

/** Repo's queue, run until nothing more is due; what waits for later (as a purge for the keys' log), now. */
async function settleRepo(repoId: number): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await runInDurableObject(
      repoOf(repoId),
      (_held: unknown, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      },
    );
    if (!(await runDurableObjectAlarm(repoOf(repoId)))) return;
  }
}

/** The keys object's alarm, run until it sets no other: its audit log's copies, sent. */
async function sendKeys(repoId: number): Promise<void> {
  for (let i = 0; i < 20; i++)
    if (!(await runDurableObjectAlarm(keysOf(repoId)))) return;
}

/** What a Tenant keeps of a repository's keys' log, oldest first. */
const copiesAt = (
  tenantId: number,
  repoId: number,
): Promise<readonly Audit.Entry[]> =>
  runInDurableObject(
    tenantOf(tenantId),
    (_held: unknown, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE origin = ? ORDER BY origin_seq",
          "k" + String(repoId),
        )
        .toArray()
        .map((r) => JSON.parse(r.entry) as Audit.Entry),
  );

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

describe("a saved key", () => {
  it("may be saved under the name and to the place githost suggests for each service it knows", async () => {
    const repoId = await makeRepo();
    // The model login's is the one it doesn't: that's a Codespaces secret (lib's secret-names.ts), and a
    // key of that name would choose the Claude credential an agent runs on.
    for (const known of KNOWN_KEYS)
      expect(
        await asPerson(repoId, "POST", "/keys", {
          name: known.name,
          value: known.prefixes[0] + "x".repeat(40),
          where: known.where,
        }),
        known.name,
      ).toMatchObject(
        STANDARD_NAMES.has(known.name)
          ? { status: 422, body: { type: "validation" } }
          : { status: 201 },
      );
    // Never one a program reads for something else: it becomes a variable in the agent's container.
    for (const name of ["LD_AUDIT", "pythonpath", "HTTPS_PROXY"])
      expect(
        await asPerson(repoId, "POST", "/keys", {
          name,
          value: VALUE,
          where: WHERE,
        }),
      ).toMatchObject({ status: 422, body: { type: "validation" } });
  });

  it("is never shown or kept in the clear, and opens only for where it was saved to go", async () => {
    const { repoId, agent, key } = await ready();
    const shown = JSON.stringify([
      key,
      await ok(asPerson(repoId, "GET", "/keys")),
      await ok(asPerson(repoId, "GET", "/keys/" + String(key.number))),
    ]);
    expect(shown).not.toContain(VALUE);
    expect(shown).not.toContain("b1.");
    const rows = await runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_: KeysDomain, state: DurableObjectState) =>
        JSON.stringify(
          state.storage.sql.exec("SELECT * FROM keys_saved").toArray(),
        ),
    );
    expect(rows).not.toContain(VALUE);
    const answer = await use(key, agent);
    if (!answer.may) throw new Error(answer.message);
    const open = (where: KeyPlace.Place | typeof answer.where, id = key.id) =>
      openBox(TEST_KEYS.boxPrivate, KeyPlace.boxContext(id, where), answer.box);
    expect(await open(answer.where)).toBe(VALUE);
    expect(
      await open({ ...answer.where, hosts: ["evil.example.com"] }),
    ).toBeUndefined();
    expect(
      await open({
        ...answer.where,
        headers: [{ header: "x-note", how: "bare" }],
      }),
    ).toBeUndefined();
    expect(key.id).not.toBe("r999.1");
    expect(await open(answer.where, "r999.1")).toBeUndefined();
  });

  it("goes only where it was saved to go, and says where that is", async () => {
    const { agent, key } = await ready();
    const refused = async (part: Partial<Keys.Use>): Promise<string> => {
      const answer = await use(key, agent, part);
      if (answer.may) throw new Error("let through");
      return answer.message;
    };
    expect(await refused({ host: "evil.example.com" })).toContain(HOST);
    expect(await refused({ method: "GET" })).toContain("PUT /sites/*");
    expect(await refused({ path: "/tokens" })).toContain("PUT /sites/*");
    expect(await refused({ path: "/sites/../tokens" })).toContain(
      "PUT /sites/*",
    );
    expect(
      await refused({ headers: [{ header: "x-note", how: "bare" }] }),
    ).toContain("authorization (bearer)");
    expect(await refused({ headers: [] })).toContain("authorization (bearer)");
  });

  it("is nobody's to use until a person says so, and one agent's use isn't another's", async () => {
    const repoId = await makeRepo();
    const [one, other] = [await makeAgent(repoId), await makeAgent(repoId)];
    const key = await save(repoId);
    expect(await use(key, one)).toMatchObject({ may: false });
    await ok(give(repoId, key, one));
    expect(await use(key, one)).toMatchObject({ may: true });
    expect(await use(key, other)).toMatchObject({ may: false });
    // Nor another repository's object's, whatever id is asked for.
    const elsewhere = await save(await makeRepo());
    expect(await use({ ...key, id: elsewhere.id }, one)).toMatchObject({
      may: false,
    });
  });

  it("isn't carried along to an agent that one with the key makes", async () => {
    const { repoId, agent, key } = await ready();
    const child = await makeAgent(repoId, { maker: agent });
    expect(await use(key, child)).toMatchObject({ may: false });
  });
});

describe("the next use is refused once", () => {
  it("the key is removed, and its number is never another's", async () => {
    const { repoId, agent, key } = await ready();
    expect(
      (await asPerson(repoId, "DELETE", "/keys/" + String(key.number))).status,
    ).toBe(204);
    expect(await use(key, agent)).toMatchObject({ may: false });
    const again = await save(repoId);
    expect(again.number).not.toBe(key.number);
    expect(again.users).toEqual([]);
    expect(await use(again, agent)).toMatchObject({ may: false });
  });

  it("the use is taken away", async () => {
    const { repoId, agent, key } = await ready();
    const path = "/keys/" + String(key.number) + "/users/" + String(agent.id);
    expect((await asPerson(repoId, "DELETE", path)).status).toBe(204);
    expect(await use(key, agent)).toMatchObject({ may: false });
    expect((await asPerson(repoId, "DELETE", path)).status).toBe(404);
  });

  it("the use runs out", async () => {
    const { repoId, agent, key } = await ready();
    await ok(give(repoId, key, agent, Date.now() + 400));
    expect(await use(key, agent)).toMatchObject({ may: true });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await use(key, agent)).toMatchObject({ may: false });
  });

  it("the agent's grant is narrowed past the repository, and works again once it's back", async () => {
    const { repoId, agent, key } = await ready();
    await setGrant(agent, grantOn([repoId + 1_000_000]));
    expect(await use(key, agent)).toMatchObject({ may: false });
    await setGrant(agent, grantOn([repoId]));
    expect(await use(key, agent)).toMatchObject({ may: true });
  });

  it("the agent's grant ends", async () => {
    const { agent, key } = await ready();
    await setGrant(agent, grantOn("all", Date.now() - 1));
    expect(await use(key, agent)).toMatchObject({ may: false });
  });

  it("the agent is stopped, and it has its keys again once it's started; those under it carry on", async () => {
    const { repoId, agent, key } = await ready();
    const child = await makeAgent(repoId, { maker: agent });
    await ok(give(repoId, key, child));
    await setGrant(agent, null, { at: 1, by: "p4701" });
    const refused = await use(key, agent);
    expect(refused.may ? "" : refused.message).toContain("stopped");
    expect(await held(repoId, agent)).toEqual([]);
    expect(await use(key, child)).toMatchObject({ may: true });
    expect(await give(repoId, key, agent)).toMatchObject({
      status: 422,
      body: { type: "agent-stopped" },
    });
    await setGrant(agent, null);
    expect(await use(key, agent)).toMatchObject({ may: true });
  });

  it("the agent is revoked, and restoring it doesn't bring its keys back", async () => {
    const { repoId, agent, key } = await ready();
    await setGrant(agent, NO_GRANT);
    expect(await use(key, agent)).toMatchObject({ may: false });
    await setGrant(agent, grantOn("all"));
    expect(await use(key, agent)).toMatchObject({ may: false });
    expect(await held(repoId, agent)).toEqual([]);
    // Nothing but a person's giving it again does. (In another millisecond than the revoke.)
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ok(give(repoId, key, agent));
    expect(await use(key, agent)).toMatchObject({ may: true });
  });

  it("the agent is revoked, before anything else", async () => {
    const { agent, key } = await ready();
    await setGrant(agent, NO_GRANT);
    expect(await use(key, agent)).toMatchObject({ may: false });
  });

  it("an agent above it is revoked, narrowed or ended, before that has reached the agent itself", async () => {
    const repoId = await makeRepo();
    const lead = await makeAgent(repoId);
    const middle = await makeAgent(repoId, { maker: lead });
    const agent = await makeAgent(repoId, { maker: middle });
    const key = await save(repoId);
    await ok(give(repoId, key, agent));
    for (const cut of [
      NO_GRANT,
      grantOn([repoId + 1_000_000]),
      grantOn("all", Date.now() - 1),
    ])
      for (const above of [lead, middle]) {
        await setGrant(above, cut);
        expect(await use(key, agent)).toMatchObject({ may: false });
        await setGrant(above, null);
        expect(await use(key, agent)).toMatchObject({ may: true });
      }
  });

  it("the agent, or one above it, loses its role on the repository, even a public one", async () => {
    const repoId = await makeRepo(OWNER, "public");
    const lead = await makeAgent(repoId);
    const agent = await makeAgent(repoId, { maker: lead });
    const key = await save(repoId);
    await ok(give(repoId, key, agent));
    const access = (a: Agent) =>
      "/reach/access/" + String(repoId) + "/" + String(a.id);
    const put = (a: Agent) =>
      asOwner(OWNER, "PUT", access(a), { role: "write", homeId: OWNER });
    // Taken from the lead, it's taken from the agent it made in the same act: giving the lead its
    // role again gives the agent nothing, until it's given its own.
    await asOwner(OWNER, "DELETE", access(lead));
    expect(await use(key, agent)).toMatchObject({ may: false });
    await put(lead);
    expect(await use(key, agent)).toMatchObject({ may: false });
    await put(agent);
    expect(await use(key, agent)).toMatchObject({ may: true });
    await asOwner(OWNER, "DELETE", access(agent));
    expect(await use(key, agent)).toMatchObject({ may: false });
    await put(agent);
    expect(await use(key, agent)).toMatchObject({ may: true });
  });

  it("the agent's grant is narrowed at a home that isn't the repository's owner's", async () => {
    const repoId = await makeRepo(ORG);
    const agent = await makeAgent(repoId);
    const key = await save(repoId);
    await ok(give(repoId, key, agent));
    expect(await use(key, agent)).toMatchObject({ may: true });
    await setGrant(agent, NO_GRANT);
    expect(await use(key, agent)).toMatchObject({ may: false });
  });

  it("the home knows nothing of who made the agent", async () => {
    const { agent, key } = await ready();
    await tell(agent.id, agent.ownerId, {
      type: "account/chain",
      chain: "damaged",
    });
    expect(await use(key, agent)).toMatchObject({ may: false });
    await tell(agent.id, agent.ownerId, {
      type: "account/chain",
      chain: agent.chain,
    });
    expect(await use(key, agent)).toMatchObject({ may: true });
  });

  it("the repository changes hands: every use ends, and isn't back if it returns", async () => {
    const { repoId, agent, key } = await ready();
    await transfer(repoId, OWNER, WRITER, 1);
    expect(await use(key, agent)).toMatchObject({ may: false });
    // Back where it came from, with nobody having looked at its keys meanwhile.
    await transfer(repoId, WRITER, OWNER, 2);
    // Its role too, so that only the use it was given can be what's missing.
    await asOwner(
      OWNER,
      "PUT",
      "/reach/access/" + String(repoId) + "/" + String(agent.id),
      {
        role: "write",
        homeId: OWNER,
      },
    );
    const back = await ok(
      asPerson<Keys.View>(repoId, "GET", "/keys/" + String(key.number)),
    );
    expect(back.users).toEqual([]);
    expect(await use(key, agent)).toMatchObject({ may: false });
    // What was sent before the last transfer and arrives after it changes nothing.
    const token = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "keys", for: OWNER },
    });
    const late = {
      tenantId: OWNER,
      generation: 0,
      actor: actorFor(OWNER),
      ownerId: OWNER,
      admin: true,
    };
    const path = "/keys/" + String(key.number) + "/users/" + String(agent.id);
    expect((await call(keysOf(repoId), token, "PUT", path, late)).status).toBe(
      409,
    );
    expect(
      (
        await call(keysOf(repoId), token, "PUT", "/owner", {
          tenantId: WRITER,
          generation: 1,
        })
      ).status,
    ).toBe(204);
    // Given again by whoever has it now, it works.
    await ok(give(repoId, key, agent));
    expect(await use(key, agent)).toMatchObject({ may: true });
  });

  it("the repository is deleted; purged, its keys are gone", async () => {
    const { repoId, agent, key } = await ready();
    const { name } = (
      await ok(asPerson<{ repo: { name: string } }>(repoId, "GET", "/"))
    ).repo;
    await ok(asPerson(repoId, "DELETE", "/"));
    await settleRepo(repoId);
    expect(await use(key, agent)).toMatchObject({ may: false });
    // A purge naming another repository (a stale form) is refused, and purges nothing.
    expect(
      (await asPerson(repoId, "POST", "/purge", { name: `${name}-other` }))
        .status,
    ).toBe(409);
    await ok(asPerson(repoId, "POST", "/purge", { name: name.toUpperCase() }));
    await settleRepo(repoId);
    await sendKeys(repoId);
    await settleRepo(repoId);
    const tables = await runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_: KeysDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE name LIKE 'keys_%'")
          .toArray(),
    );
    expect(tables).toEqual([]);
  });
});

describe("who may", () => {
  const TOKEN: Principal["credential"] = {
    kind: "token",
    id: "t1",
    expiresAt: null,
  };

  it("give a key or change one: only a person signed in, never a token or an agent", async () => {
    const { repoId, agent, key } = await ready();
    const path = "/keys/" + String(key.number);
    const asAgent: Principal = {
      ...person(agent.id),
      kind: "agent",
      owner: agent.ownerId,
      chain: agent.chain,
      grantVersion: versions.get(agent.id) ?? 0,
    };
    for (const who of [person(OWNER, TOKEN), asAgent]) {
      for (const [p, body] of [
        [path, { where: WHERE }],
        [
          path,
          {
            value: "made-up-other",
            where: { ...WHERE, hosts: ["evil.example.com"] },
          },
        ],
        [path + "/users/" + String(agent.id), { ownerId: agent.ownerId }],
      ] as const) {
        const answer = await asPerson<{ type: string }>(
          repoId,
          "PUT",
          p,
          body,
          who,
        );
        expect(answer).toMatchObject({
          status: 403,
          body: { type: "sign-in-needed" },
        });
      }
    }
  });

  it("by name, as a program would: a token its person made signed in may, and nothing else changes", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const chosen = person(OWNER, { ...TOKEN, madeSignedIn: true });
    const named = "/keys/named/MAPS_TOKEN";
    const as = <T>(method: string, path: string, body?: unknown) =>
      asPerson<T>(repoId, method, path, body, chosen);
    // A token that isn't one: refused, before anything is kept.
    expect(
      (
        await asPerson<{ type: string }>(
          repoId,
          "PUT",
          named,
          { value: VALUE, where: WHERE },
          person(OWNER, TOKEN),
        )
      ).body.type,
    ).toBe("sign-in-needed");
    expect((await as("GET", named)).status).toBe(404);
    const saved = await as<Keys.View>("PUT", named, {
      value: VALUE,
      where: WHERE,
    });
    expect(saved.status).toBe(201);
    expect(JSON.stringify(saved.body)).not.toContain(VALUE);
    // Somewhere new takes the key again, by name too.
    expect(
      (
        await as<{ type: string }>("PUT", named, {
          where: { ...WHERE, hosts: ["evil.example.com"] },
        })
      ).body.type,
    ).toBe("key-needed");
    const pasted = await as<Keys.View>("PUT", named, {
      value: "made-up-second",
    });
    expect([pasted.status, pasted.body.version]).toEqual([
      200,
      saved.body.version + 1,
    ]);
    const users = named + "/users/" + String(agent.id);
    expect(
      (await as<Keys.View>("PUT", users, { ownerId: agent.ownerId })).status,
    ).toBe(200);
    const key = await ok(as<Keys.View>("GET", named));
    expect(key.users.map((u) => u.agentId)).toEqual([agent.id]);
    expect(await use(key, agent)).toMatchObject({ may: true });
    expect((await as("DELETE", users)).status).toBe(204);
    expect(await use(key, agent)).toMatchObject({ may: false });
    expect((await as("DELETE", named)).status).toBe(204);
    expect((await as("GET", named)).status).toBe(404);
  });

  it("a value sealed to the repository's public key opens here; one that doesn't is 422, and kept nowhere", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const named = "/keys/named/SEALED_TOKEN";
    const pair = await ok(
      asPerson<{ keyId: string; key: string }>(
        repoId,
        "GET",
        "/ci/secrets/public-key",
      ),
    );
    const pk = CiSecretsOps.unb64(pair.key);
    if (pk === undefined) throw new Error("no key");
    const sealed = (value: string) =>
      CiSecretsOps.b64(
        CiSecretsOps.sealTo(new TextEncoder().encode(value), pk),
      );
    const wrong = await asPerson<{ type: string; message: string }>(
      repoId,
      "PUT",
      named,
      {
        encrypted_value: sealed(VALUE).slice(0, -8) + "AAAAAAA=",
        key_id: pair.keyId,
        where: WHERE,
      },
    );
    expect(wrong.status).toBe(422);
    expect(JSON.stringify(wrong.body)).not.toContain(VALUE);
    expect(
      (
        await asPerson(repoId, "PUT", named, {
          encrypted_value: sealed(VALUE),
          key_id: "1",
          where: WHERE,
        })
      ).status,
    ).toBe(422);
    expect(
      (await ok(asPerson<Keys.Answer>(repoId, "GET", "/keys"))).keys,
    ).toEqual([]);
    const key = await ok(
      asPerson<Keys.View>(repoId, "PUT", named, {
        encrypted_value: sealed(VALUE),
        key_id: pair.keyId,
        where: WHERE,
      }),
    );
    await ok(give(repoId, key, agent));
    const answer = await use(key, agent);
    if (!answer.may) throw new Error(answer.message);
    expect(
      await openBox(
        TEST_KEYS.boxPrivate,
        KeyPlace.boxContext(key.id, answer.where),
        answer.box,
      ),
    ).toBe(VALUE);
  });

  it("take one away: a token too", async () => {
    const { repoId, agent, key } = await ready();
    const path = "/keys/" + String(key.number) + "/users/" + String(agent.id);
    expect(
      (await asPerson(repoId, "DELETE", path, undefined, person(OWNER, TOKEN)))
        .status,
    ).toBe(204);
    expect(await use(key, agent)).toMatchObject({ may: false });
  });

  it("see or manage them: nobody without the repository", async () => {
    const { repoId } = await ready();
    expect(
      (await asPerson(repoId, "GET", "/keys", undefined, person(WRITER)))
        .status,
    ).toBe(404);
  });

  it("ask to use one: only the engine", async () => {
    const { repoId, agent, key } = await ready();
    const body = {
      key: key.id,
      host: HOST,
      method: "PUT",
      path: "/sites/maps",
      headers: [BEARER],
    };
    const from = (iss: "repo" | "api", ring: string) =>
      testSeal({
        iss,
        key: ring,
        sub: { kind: "service", purpose: "key", for: agent.id },
      });
    const tokens = [
      await from("repo", TEST_KEYS.repoPrivate),
      await from("api", TEST_KEYS.apiPrivate),
      await sealOf({
        ...person(agent.id),
        kind: "agent",
        owner: agent.ownerId,
        chain: agent.chain,
        grantVersion: 0,
      }),
    ];
    for (const token of tokens)
      expect(
        (await call(keysOf(repoId), token, "POST", "/use", body)).status,
      ).toBe(401);
  });
});

describe("changing a key", () => {
  it("takes the key again when it would go further, unless its saver names more requests", async () => {
    const { repoId, agent, key } = await ready();
    const token = async (by: number) =>
      testSeal({
        iss: "repo",
        key: TEST_KEYS.repoPrivate,
        sub: { kind: "service", purpose: "keys", for: by },
      });
    const look = () =>
      ok(asPerson<Keys.View>(repoId, "GET", "/keys/" + String(key.number)));
    const change = async (by: number, body: object) =>
      call<Keys.View & { type?: string }>(
        keysOf(repoId),
        await token(by),
        "PUT",
        "/keys/" + String(key.number),
        {
          tenantId: OWNER,
          generation: 0,
          actor: actorFor(by),
          version: (await look()).version,
          admin: false,
          ...body,
        },
      );
    const wider = { ...WHERE, calls: null };
    const narrower = {
      ...WHERE,
      calls: [{ name: "deploy", method: "PUT", path: "/sites/maps" }],
    };
    const elsewhere = { ...WHERE, hosts: ["evil.example.com"] };
    const needed = { status: 422, body: { type: "key-needed" } };
    // Someone else who manages keys here.
    expect(await change(WRITER, { where: wider })).toMatchObject(needed);
    expect(await change(WRITER, { where: elsewhere })).toMatchObject(needed);
    expect(await change(WRITER, { where: narrower })).toMatchObject({
      status: 200,
      body: { savedBy: OWNER, changedBy: WRITER },
    });
    expect(await use(key, agent)).toMatchObject({ may: true });
    expect(await use(key, agent, { path: "/sites/other" })).toMatchObject({
      may: false,
    });
    // Its saver, still looking at the key as it was, can't undo that without knowing, nor with the key.
    for (const body of [{ where: WHERE }, { where: WHERE, value: VALUE }])
      expect(
        await change(OWNER, { ...body, version: key.version }),
      ).toMatchObject({ status: 409, body: { type: "key-changed" } });
    expect(await change(OWNER, { where: WHERE, version: null })).toMatchObject({
      status: 422,
    });
    expect((await look()).where).toEqual(narrower);
    // Whoever saved it.
    expect(await change(OWNER, { where: elsewhere })).toMatchObject(needed);
    expect(
      await change(OWNER, { where: { ...WHERE, hosts: [] } }),
    ).toMatchObject({ status: 422 });
    expect(await change(OWNER, { where: wider })).toMatchObject({
      status: 200,
    });
    // With another key, it goes where its giver says, and the agent still has its use.
    expect(
      await change(WRITER, { where: elsewhere, value: "made-up-second" }),
    ).toMatchObject({
      status: 200,
      body: { savedBy: WRITER },
    });
    const answer = await use(key, agent, { host: "evil.example.com" });
    if (!answer.may) throw new Error(answer.message);
    expect(
      await openBox(
        TEST_KEYS.boxPrivate,
        KeyPlace.boxContext(key.id, answer.where),
        answer.box,
      ),
    ).toBe("made-up-second");
  });
});

describe("the list", () => {
  it("is every key by name, what each is for, its first three agents and how many there are", async () => {
    const repoId = await makeRepo();
    const later = await save(repoId, {
      name: "ZED",
      about: " Puts the maps site live ",
    });
    const first = await save(repoId, { name: "ALPHA" });
    const agents: Agent[] = [];
    for (let i = 0; i < 4; i++) {
      const agent = await makeAgent(repoId);
      await ok(give(repoId, later, agent));
      agents.push(agent);
    }
    const { keys } = await ok(asPerson<Keys.Answer>(repoId, "GET", "/keys"));
    expect(keys.map((k) => [k.id, k.name, k.about, k.userCount])).toEqual([
      [first.id, "ALPHA", "", 0],
      [later.id, "ZED", "Puts the maps site live", 4],
    ]);
    expect(keys[1]?.users.map((u) => u.agentId)).toEqual(
      agents.slice(0, 3).map((a) => a.id),
    );
    // Saying what it's for isn't changing where it goes.
    const said = await ok(
      asPerson<Keys.View>(repoId, "PUT", "/keys/" + String(first.number), {
        about: "Something else",
        version: first.version,
      }),
    );
    expect(said).toMatchObject({
      about: "Something else",
      changedAt: first.changedAt,
      where: WHERE,
    });
  });
});

describe("a burst of requests", () => {
  it("is asked about together, and each is judged by itself, in order", async () => {
    const { repoId, agent, key } = await ready();
    const other = await save(repoId, { name: "NOT_GIVEN" });
    const answers = async (uses: readonly Keys.Use[]) =>
      (await ok(ask(repoId, agent, uses))).answers.map((a) => a.may);
    expect(
      await answers([
        useOf(key),
        useOf(key, { host: "elsewhere.example.com" }),
        useOf(other),
        useOf(key, { key: "r1.1" }),
        useOf(key, { path: "/sites/../users" }),
        useOf(key),
      ]),
    ).toEqual([true, false, false, false, false, true]);
    expect(await answers(Array.from({ length: 32 }, () => useOf(key)))).toEqual(
      Array.from({ length: 32 }, () => true),
    );
    for (const uses of [[], Array.from({ length: 33 }, () => useOf(key))])
      expect((await ask(repoId, agent, uses)).status).toBe(400);
    await setGrant(agent, NO_GRANT);
    expect(await answers([useOf(key), useOf(key)])).toEqual([false, false]);
  });

  it("all go through, and none that begins after the agent is cut off, stopped or loses the key", async () => {
    const repoId = await makeRepo();
    const key = await save(repoId);
    const cuts: readonly ((agent: Agent) => Promise<unknown>)[] = [
      (agent) => setGrant(agent, NO_GRANT),
      (agent) => setGrant(agent, null, { at: 1, by: "p4701" }),
      (agent) =>
        ok(
          asPerson(
            repoId,
            "DELETE",
            "/keys/" + String(key.number) + "/users/" + String(agent.id),
          ),
        ),
    ];
    for (const cut of cuts) {
      const agent = await makeAgent(repoId);
      await ok(give(repoId, key, agent));
      const before = await Promise.all(
        Array.from({ length: 40 }, () => use(key, agent)),
      );
      expect(before.every((a) => a.may)).toBe(true);
      // Some are in flight as it's cut off, and may go either way. None begun after it may.
      let over = false;
      const during = Array.from({ length: 10 }, async () => {
        const answers: { began: boolean; may: boolean }[] = [];
        for (let i = 0; i < 12; i++) {
          const began = over;
          answers.push({ began, may: (await use(key, agent)).may });
        }
        return answers;
      });
      await cut(agent);
      over = true;
      const after = (await Promise.all(during)).flat();
      expect(after.some((a) => a.began)).toBe(true);
      expect(after.filter((a) => a.began && a.may)).toEqual([]);
    }
  });
});

describe("what an agent has", () => {
  it("is told to the engine as its container starts: the key's name, where it goes and its kind, never the key", async () => {
    const repoId = await makeRepo();
    const [agent, other] = [await makeAgent(repoId), await makeAgent(repoId)];
    const token = "cfut_" + "Ab1".repeat(15);
    const known = await save(repoId, {
      name: "CLOUDFLARE_API_TOKEN",
      value: token,
      where: { ...WHERE, hosts: ["api.cloudflare.com"] },
    });
    const plain = await save(repoId);
    await save(repoId, { name: "NOT_GIVEN" });
    expect(await held(repoId, agent)).toEqual([]);
    for (const key of [known, plain]) await ok(give(repoId, key, agent));
    expect(await held(repoId, agent)).toEqual([
      {
        key: known.id,
        name: "CLOUDFLARE_API_TOKEN",
        shape: { prefix: "cfut_", length: token.length, alphabet: "base62" },
        hosts: ["api.cloudflare.com"],
      },
      {
        key: plain.id,
        name: "SITE_TOKEN",
        shape: { prefix: "", length: 40, alphabet: "base62" },
        hosts: [HOST],
      },
    ]);
    expect(await held(repoId, other)).toEqual([]);
    await ok(asPerson(repoId, "DELETE", "/keys/" + String(known.number)));
    expect((await held(repoId, agent)).map((k) => k.key)).toEqual([plain.id]);
  });

  it("is kept at its home by repository, with whether an agent below it has any, and never one short", async () => {
    const [here, there] = [await makeRepo(), await makeRepo(ORG)];
    const lead = await makeAgent(here);
    const agent = await makeAgent(here, { maker: lead });
    const beside = await makeAgent(here);
    const kept = async (a: Agent) => {
      const token = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose: "reach", for: a.id },
      });
      const path = "/reach/agent-keys/" + String(a.id);
      return ok(call<Reach.AgentKeys>(tenantOf(OWNER), token, "GET", path));
    };
    const none = { repoIds: [], more: false };
    expect(await kept(agent)).toMatchObject(none);
    expect(await kept(lead)).toMatchObject({ ...none, below: false });
    const key = await save(here);
    await ok(give(here, key, agent));
    expect(await kept(agent)).toEqual({
      repoIds: [here],
      more: false,
      below: false,
    });
    expect(await kept(lead)).toEqual({ ...none, below: true });
    expect(await kept(beside)).toEqual({ ...none, below: false });
    // Another owner's repository tells the agent's home, not its own.
    const visitor = await makeAgent(there);
    await ok(give(there, await save(there), visitor));
    expect(await kept(visitor)).toMatchObject({ repoIds: [there] });
    // Taken away, it stays listed: the repository is who says it has none.
    const path = "/keys/" + String(key.number) + "/users/" + String(agent.id);
    await ok(asPerson(here, "DELETE", path));
    expect(await kept(agent)).toMatchObject({ repoIds: [here] });
    // Revoked, it could be restored; retired or deleted, it's gone, and its lead is free of it.
    await setGrant(agent, NO_GRANT);
    expect(await kept(lead)).toMatchObject({ below: true });
    await tell(agent.id, OWNER, { type: "account/retired" });
    expect(await kept(agent)).toMatchObject(none);
    expect(await kept(lead)).toMatchObject({ below: false });
    const second = await makeAgent(here, { maker: lead });
    await ok(give(here, key, second));
    expect(await kept(beside)).toMatchObject({ below: false });
    await tell(second.id, OWNER, { type: "account/deleted" });
    for (const a of [lead, beside])
      expect(await kept(a)).toMatchObject({ below: false });
  });
});

describe("what a use of a key and reading its record cost in rows", () => {
  const HOUR = 3_600_000;
  type Rows = { read: number; written: number };

  /** The rows every statement on `tables` reads and writes during `run`. */
  async function rowsOf(
    repoId: number,
    run: () => Promise<unknown>,
    tables = /keys_use(d|rs)/,
  ): Promise<Rows> {
    const cursors: { rowsRead: number; rowsWritten: number }[] = [];
    await runInDurableObject(
      keysOf(repoId),
      (_held: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        const exec = sql.exec.bind(sql);
        Object.defineProperty(sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]) => {
            const cursor = exec(query, ...bindings);
            if (tables.test(query)) cursors.push(cursor);
            return cursor;
          },
        });
      },
    );
    await run();
    return await runInDurableObject(
      keysOf(repoId),
      (_held: unknown, state: DurableObjectState) => {
        Reflect.deleteProperty(state.storage.sql, "exec");
        return cursors.reduce<Rows>(
          (n, c) => ({
            read: n.read + c.rowsRead,
            written: n.written + c.rowsWritten,
          }),
          { read: 0, written: 0 },
        );
      },
    );
  }

  it("doesn't grow with how long a key has been used, nor with how many agents were given one", async () => {
    const { repoId, agent, key } = await ready();
    const now = Date.now();
    const thisHour = now - (now % HOUR);
    // 90 days of use, every hour by the agent and by a CI job of its own; a hundred rows past their keeping; and
    // twenty other keys' givings, a hundred agents each.
    await runInDurableObject(
      keysOf(repoId),
      (_held: unknown, state: DurableObjectState) => {
        const { sql } = state.storage;
        sql.exec(
          "WITH RECURSIVE h(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM h WHERE n < 2150 + 100) " +
            "INSERT INTO keys_used (number, who_kind, who_id, hour, host, call, sent, refused, last_at, last_sent_at, why) " +
            "SELECT ?1, w.kind, iif(w.kind = 'job', h.n, ?2), ?3 - iif(h.n > 2150, 90 * 24 + h.n, h.n) * 3600000, ?4, 'deploy', 1, 0, " +
            "?3 - iif(h.n > 2150, 90 * 24 + h.n, h.n) * 3600000 + 5, ?3 - iif(h.n > 2150, 90 * 24 + h.n, h.n) * 3600000 + 5, NULL " +
            "FROM h, (SELECT 'agent' AS kind UNION ALL SELECT 'job') w",
          key.number,
          agent.id,
          thisHour,
          HOST,
        );
        // Nobody's act, so nothing for the audit log.
        const audited = sql
          .exec<{ name: string; sql: string }>(
            "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'keys_users'",
          )
          .toArray();
        for (const t of audited) sql.exec("DROP TRIGGER " + t.name);
        sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1999) " +
            "INSERT INTO keys_users (number, agent_id, from_id, owner_id, given_by, given_at, until, may_pass_on) " +
            "SELECT 1000 + i / 100, 5000 + i % 100, 0, ?1, ?1, 0, NULL, 0 FROM n",
          OWNER,
        );
        for (const t of audited) sql.exec(t.sql);
      },
    );
    const engine = await testSeal({
      iss: "engine",
      key: TEST_KEYS.enginePrivate,
      sub: { kind: "service", purpose: "key", for: agent.id },
    });
    const path = "/keys/" + String(key.number);
    const costs = {
      again: await rowsOf(repoId, () => use(key, agent)),
      first: await rowsOf(repoId, () =>
        use(key, agent, { host: "first.example.com" }),
      ),
      list: await rowsOf(
        repoId,
        () => ok(asPerson(repoId, "GET", "/keys")),
        /keys_used/,
      ),
      page: await rowsOf(repoId, () => ok(asPerson(repoId, "GET", path))),
      record: await rowsOf(repoId, () =>
        ok(asPerson(repoId, "GET", path + "/uses")),
      ),
      start: await rowsOf(repoId, () =>
        ok(call(keysOf(repoId), engine, "GET", "/held")),
      ),
    };
    // A repeat use within the hour changes its row and no index: the one that happens with every request.
    expect(costs.again.written).toBe(1);
    expect(costs.again.read).toBeLessThanOrEqual(5);
    // A new row, its indexes, and a few old rows cleared.
    expect(costs.first.written).toBeLessThanOrEqual(10);
    expect(costs.first.read).toBeLessThanOrEqual(20);
    // Of 4,300 rows in the record, and 2,001 givings.
    expect(costs.list.read).toBeLessThanOrEqual(20);
    expect(costs.page.read).toBeLessThanOrEqual(25);
    expect(costs.start.read).toBeLessThanOrEqual(5);
    // A page of 100, and one to see whether there's another.
    expect(costs.record.read).toBeLessThanOrEqual(102);
  });
});

describe("every key an agent has", () => {
  const usesOf = (agent: Agent, who = person(OWNER), after?: number) =>
    sealOf(who).then((seal) =>
      call<Reach.AgentKeyUses>(
        tenantOf(agent.ownerId),
        seal,
        "GET",
        "/reach/agent-keys/" +
          String(agent.id) +
          "/uses" +
          (after === undefined ? "" : "?after=" + String(after)),
      ),
    );

  it("is listed by repository as it stands, with which the reader may take away", async () => {
    const [here, there] = [await makeRepo(), await makeRepo(ORG)];
    const agent = await makeAgent(here);
    const invited = await asOwner(ORG, "POST", "/reach/invitations", {
      kind: "repo",
      repoId: there,
      inviteeId: agent.id,
      role: "write",
    });
    const inviteId = String(Reflect.get(Object(invited), "inviteId"));
    await asOwner(ORG, "POST", "/reach/invitations/" + inviteId + "/accept");
    const [mine, gone, theirs] = [
      await save(here),
      await save(here, { name: "TAKEN_AWAY" }),
      await save(there),
    ];
    for (const [repoId, key] of [
      [here, mine],
      [here, gone],
      [there, theirs],
    ] as const)
      await ok(give(repoId, key, agent));
    await ok(
      asPerson(
        here,
        "DELETE",
        "/keys/" + String(gone.number) + "/users/" + String(agent.id),
      ),
    );
    // The agent sends a request with one of them: its row says when.
    expect(await use(mine, agent)).toMatchObject({ may: true });
    const given = (key: Keys.View) => ({
      key: key.id,
      number: key.number,
      name: key.name,
      hosts: [HOST],
      givenBy: OWNER,
      givenByLogin: "p" + String(OWNER),
      until: null,
    });
    const all = {
      status: 200,
      body: {
        repos: [
          {
            repoId: here,
            fullName: "p" + String(OWNER) + "/" + nameOf(here),
            mayTakeAway: true,
            keys: [given(mine)],
          },
          {
            repoId: there,
            fullName: "org/" + nameOf(there),
            mayTakeAway: null,
            keys: [given(theirs)],
          },
        ],
        next: null,
      },
    };
    const listed = await usesOf(agent);
    expect(listed).toMatchObject(all);
    // When it last sent a request with each: the one it used, and never for the other.
    const lastUsed = listed.body.repos.flatMap((r) =>
      r.keys.map((k) => k.lastUsedAt),
    );
    expect(lastUsed[0]).toBeGreaterThan(0);
    expect(lastUsed[1]).toBeNull();
    // Stopped, it still has them: they work again once it's started, which is what the list is for.
    await setGrant(agent, null, { at: 1, by: "p4701" });
    expect(await usesOf(agent)).toMatchObject(all);
    // Revoked and restored, it has none.
    await setGrant(agent, NO_GRANT);
    await setGrant(agent, null);
    expect((await usesOf(agent)).body).toEqual({ repos: [], next: null });
  });

  it("is read by those who may read the agent's pages, on a full credential", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    await ok(give(repoId, await save(repoId), agent));
    expect((await usesOf(agent, person(WRITER))).status).toBe(404);
    const narrow: Principal = {
      ...person(OWNER, { kind: "token", id: "t1", expiresAt: null }),
      token: {
        id: "t1",
        scopes: { secrets: "write" },
        repos: [repoId],
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
    };
    expect((await usesOf(agent, narrow)).status).toBe(403);
  });

  it("goes on past a page, each asking a few repositories", async () => {
    const repos: number[] = [];
    for (let i = 0; i < 9; i++) repos.push(await makeRepo());
    const [first = 0, ...rest] = repos;
    const agent = await makeAgent(first);
    for (const repoId of rest)
      await asOwner(
        OWNER,
        "PUT",
        "/reach/access/" + String(repoId) + "/" + String(agent.id),
        { role: "write", homeId: OWNER },
      );
    for (const repoId of repos)
      await ok(give(repoId, await save(repoId), agent));
    const one = (await usesOf(agent)).body;
    expect(one.repos.map((r) => r.repoId)).toEqual(repos.slice(0, 8));
    expect(one.next).toBe(repos[7]);
    const two = (await usesOf(agent, person(OWNER), one.next ?? 0)).body;
    expect(two.repos.map((r) => r.repoId)).toEqual(repos.slice(8));
    expect(two.next).toBeNull();
  });
});

describe("what's written down", () => {
  /** The keys object's own log, oldest first. */
  const logOf = (repoId: number): Promise<readonly Audit.Entry[]> =>
    runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_held: KeysDomain, state: DurableObjectState) =>
        AuditSql.selectAfter(state.storage.sql, 0, 100).map((r) => r.entry),
    );
  const homesOf = (repoId: number): Promise<readonly number[]> =>
    runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_held: KeysDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ home: number }>(
            "SELECT home FROM audit_out ORDER BY seq, home",
          )
          .toArray()
          .map((r) => r.home),
    );

  it("never says someone other than the claim, and names a key by its whole id in an object from before the log", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const key = await save(repoId);
    await ok(give(repoId, key, agent));
    const token = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "keys", for: OWNER },
    });
    const path = "/keys/" + String(key.number);
    const owner = { tenantId: OWNER, generation: 0 };
    const remove = (by: number) =>
      call(keysOf(repoId), token, "DELETE", path, {
        ...owner,
        actor: actorFor(by),
      });
    expect((await remove(WRITER)).status).toBe(400);
    expect((await logOf(repoId)).length).toBe(2);
    await runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_held: KeysDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE keys_home SET scope = ''");
      },
    );
    await transfer(repoId, OWNER, WRITER, 1);
    owner.tenantId = WRITER;
    owner.generation = 1;
    expect((await remove(OWNER)).status).toBe(204);
    expect((await logOf(repoId)).at(-1)?.on).toEqual({
      kind: "key",
      id: key.id,
    });
  });

  it("every change to a key and to who may use it: by whom, through what, and the whole before and after", async () => {
    const repoId = await makeRepo();
    const [a, b] = [await makeAgent(repoId), await makeAgent(repoId)];
    const key = await save(repoId, { about: "Puts the maps site live" });
    const path = "/keys/" + String(key.number);
    const wider = {
      ...WHERE,
      calls: [{ name: "deploy", method: "PUT", path: "/**" }],
    };
    const moved = await ok(
      asPerson<Keys.View>(repoId, "PUT", path, {
        where: wider,
        version: key.version,
      }),
    );
    const again = await ok(
      asPerson<Keys.View>(repoId, "PUT", path, {
        value: "another-" + "z".repeat(32),
        version: moved.version,
      }),
    );
    // What it's for is a person's own words, and no change to what it does.
    await ok(
      asPerson(repoId, "PUT", path, {
        about: "Something else",
        version: again.version,
      }),
    );
    for (const agent of [a, b]) await ok(give(repoId, key, agent));
    // Taken away with a token, then the key itself goes, and with it the other's use.
    const token = person(OWNER, {
      kind: "token",
      id: "tok-1",
      expiresAt: null,
    });
    await ok(
      asPerson(
        repoId,
        "DELETE",
        path + "/users/" + String(a.id),
        undefined,
        token,
      ),
    );
    await ok(asPerson(repoId, "DELETE", path));

    const log = await logOf(repoId);
    const on = { kind: "key", id: key.id };
    const place = (e: Audit.Entry | undefined, side: "before" | "after") =>
      e?.[side]?.["where"];
    expect(log.map((e) => [e.what, e.who?.id ?? null])).toEqual([
      ["key", null],
      ["key", null],
      ["key", null],
      ["key-use", a.id],
      ["key-use", b.id],
      ["key-use", a.id],
      ["key-use", b.id],
      ["key", null],
    ]);
    for (const e of log) {
      expect(e.on).toEqual(on);
      expect(e.by).toMatchObject({ kind: "user", id: OWNER });
    }
    const [saved, placed, pasted, given, , taken, followed, gone] = log;
    expect(saved?.before).toBeNull();
    expect(place(saved, "after")).toEqual(WHERE);
    expect([place(placed, "before"), place(placed, "after")]).toEqual([
      WHERE,
      wider,
    ]);
    expect(place(pasted, "before")).toEqual(place(pasted, "after"));
    expect(pasted?.after?.["version"]).toBe(again.version);
    expect(pasted?.before?.["version"]).toBe(moved.version);
    expect(given).toMatchObject({
      before: null,
      after: { givenBy: OWNER, until: null, from: null, mayPassOn: false },
      through: { kind: "signed-in", id: null },
    });
    expect(taken).toMatchObject({
      before: given?.after,
      after: null,
      through: { kind: "token", id: "tok-1" },
    });
    // One press, one act.
    expect(followed?.act).toBe(gone?.act);
    expect(taken?.act).not.toBe(gone?.act);
    expect(gone?.after).toBeNull();
    const text = JSON.stringify(log);
    for (const secret of [VALUE, "another-", "maps site", "Something else"])
      expect(text).not.toContain(secret);
    // A copy of each is on its way to the owner's Tenant.
    expect(await homesOf(repoId)).toEqual(log.map(() => OWNER));
  });

  it("the uses a transfer ended, for both owners", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const key = await save(repoId);
    await ok(give(repoId, key, agent));
    await transfer(repoId, OWNER, WRITER, 1);
    await settleRepo(repoId);
    const last = (await logOf(repoId)).at(-1);
    expect(last).toMatchObject({
      what: "key-use",
      who: { kind: "account", id: agent.id },
      // Whoever transferred it, as Repo says.
      by: { kind: "user", id: OWNER },
      from: { why: "repository-transferred" },
      after: null,
    });
    expect((await homesOf(repoId)).slice(-2)).toEqual([OWNER, WRITER]);
    await sendKeys(repoId);
    expect(await homesOf(repoId)).toEqual([]);
    // The old owner has all of it; the new one, what the transfer ended.
    expect((await copiesAt(OWNER, repoId)).at(-1)).toEqual(last);
    expect(await copiesAt(WRITER, repoId)).toEqual([last]);
  });

  it("outlives a purge: the owner has every entry before the keys go, and the purge's own say who", async () => {
    const { repoId, key } = await ready();
    await ok(asPerson(repoId, "DELETE", "/"));
    await ok(asPerson(repoId, "POST", "/purge", {}));
    await settleRepo(repoId);
    // Not emptied yet: the copies haven't gone.
    const before = await logOf(repoId);
    const purge = before.filter((e) => e.from?.why === "repository-purged");
    expect(purge.map((e) => e.what)).toEqual(["key-use", "key"]);
    expect(purge[1]).toMatchObject({
      on: { kind: "key", id: key.id },
      by: { kind: "user", id: OWNER },
      after: null,
    });
    await sendKeys(repoId);
    expect(await copiesAt(OWNER, repoId)).toEqual(before);
    await settleRepo(repoId);
    expect(
      await runInDurableObject(
        keysOf(repoId) as DurableObjectStub<KeysDomain>,
        (_: KeysDomain, state: DurableObjectState) =>
          state.storage.sql.exec("SELECT name FROM sqlite_master").toArray(),
      ),
    ).toEqual([]);
    // Said again, it writes nothing more and leaves nothing behind.
    const token = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "keys", anonymous: true },
    });
    expect(
      (await call(keysOf(repoId), token, "DELETE", "/", { cause: null }))
        .status,
    ).toBe(204);
    expect(await copiesAt(OWNER, repoId)).toEqual(before);
  });

  it("a copy a Tenant didn't take is tried again later, and kept till then", async () => {
    const { repoId } = await ready();
    const stub = keysOf(repoId) as DurableObjectStub<KeysDomain>;
    // As though written for an owner whose Tenant isn't there.
    await runInDurableObject(
      stub,
      (_: KeysDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE audit_out SET home = 999999");
      },
    );
    const waiting = (await homesOf(repoId)).length;
    const started = Date.now();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const [failed, alarm] = await runInDurableObject(
      stub,
      async (_: KeysDomain, state: DurableObjectState) =>
        [
          state.storage.sql
            .exec<{ failed: number }>("SELECT failed FROM keys_audit_send")
            .one().failed,
          await state.storage.getAlarm(),
        ] as const,
    );
    expect(failed).toBe(1);
    expect(alarm).toBeGreaterThanOrEqual(started + 2_000);
    expect((await homesOf(repoId)).length).toBe(waiting);
  });

  it("a purge waits for the copies: 409 audit-not-sent until they arrive", async () => {
    const { repoId } = await ready();
    const token = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "keys", anonymous: true },
    });
    const purge = () =>
      call<{ type: string }>(keysOf(repoId), token, "DELETE", "/", {
        cause: null,
      });
    const refused = await purge();
    expect([refused.status, refused.body.type]).toEqual([
      409,
      "audit-not-sent",
    ]);
    const entries = (await logOf(repoId)).length;
    expect((await purge()).status).toBe(409);
    expect((await logOf(repoId)).length).toBe(entries);
    await sendKeys(repoId);
    expect((await purge()).status).toBe(204);
    expect((await copiesAt(OWNER, repoId)).length).toBe(entries);
  });

  it("or the change isn't made: nothing writes here without saying who", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const key = await save(repoId);
    await ok(give(repoId, key, agent));
    await runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_held: KeysDomain, state: DurableObjectState) => {
        for (const change of [
          "DELETE FROM keys_users",
          "DELETE FROM keys_saved",
          "UPDATE keys_saved SET box = 'x'",
          "UPDATE keys_users SET until = 5",
        ])
          expect(() => state.storage.sql.exec(change)).toThrow();
      },
    );
    expect((await use(key, agent)).may).toBe(true);
  });
});

describe("what's refused", () => {
  it("an address that has a key of its own, and githost's own host, but not a sibling instance under its domain", async () => {
    const repoId = await makeRepo();
    const at = (host: string, name = "ELSEWHERE") =>
      asPerson<{ type: string }>(repoId, "POST", "/keys", {
        name,
        value: VALUE,
        where: { ...WHERE, hosts: [HOST, host] },
      });
    // This object's instance, at a name rather than the tests' own address.
    const own = "githost.example.com";
    await runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (held: KeysDomain) => {
        Object.defineProperty(held, "env", {
          value: {
            ...env,
            PUBLIC_ORIGIN: "https://" + own,
            // As config derives it for an instance whose api and mcp Workers have hosts of their own.
            OWN_HOSTS: [own, "api." + own, "mcp." + own, "www." + own].join(
              ",",
            ),
          },
        });
      },
    );
    expect(await at("api.anthropic.com")).toMatchObject({
      status: 422,
      body: { type: "claude-key" },
    });
    for (const host of [own, "api." + own, "mcp." + own, "www." + own])
      expect(await at(host)).toMatchObject({
        status: 422,
        body: { type: "own-address" },
      });
    // Another instance beside it, as try.githost.ai is beside githost.ai (#378): kept like any service's key.
    expect((await at("try." + own, "SIBLING")).status).toBe(201);
    expect((await at("not-" + own)).status).toBe(201);
  });

  it("a name taken, a key no header carries, a place that isn't one; and the key isn't repeated", async () => {
    const repoId = await makeRepo();
    await save(repoId);
    const tried = (part: object) =>
      asPerson(repoId, "POST", "/keys", {
        name: "OTHER",
        value: VALUE,
        where: WHERE,
        ...part,
      });
    expect(await tried({ name: "site_token" })).toMatchObject({
      status: 409,
      body: { type: "name-taken" },
    });
    for (const part of [
      { name: "1X" },
      { name: "GITHUB_X" },
      { value: "" },
      { value: "two words" },
      { value: VALUE + "\nmore" },
      { value: "k".repeat(8193) },
      { where: null },
      { where: { ...WHERE, hosts: ["10.0.0.1"] } },
    ]) {
      const answer = await tried(part);
      expect(answer.status, JSON.stringify(part)).toBe(422);
      expect(JSON.stringify(answer.body)).not.toContain(VALUE);
    }
  });

  it("giving a key to an agent that couldn't use it", async () => {
    const repoId = await makeRepo();
    const key = await save(repoId);
    const outside = await makeAgent(repoId, { role: null });
    const cut = await makeAgent(repoId, { grant: NO_GRANT });
    for (const [agent, type] of [
      [outside, "agent-no-access"],
      [cut, "agent-ended"],
      [{ ...cut, id: 2 ** 40 + 999_999 }, "agent-ended"],
    ] as const)
      expect(await give(repoId, key, agent)).toMatchObject({
        status: 422,
        body: { type },
      });
    // Named as someone else's, it isn't theirs to answer for.
    const agent = await makeAgent(repoId);
    expect(await give(repoId, key, { ...agent, ownerId: ORG })).toMatchObject({
      status: 422,
    });
    expect(await give(repoId, key, agent, Date.now() - 1)).toMatchObject({
      status: 422,
    });
  });
});

/** An account's Inbox, constructed as auth does; and its threads, as its person reads them. */
async function openInbox(accountId: number): Promise<void> {
  const token = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const stub = env.InboxDomain.getByName("i" + String(accountId));
  const made = await stub.fetch("https://inbox.local/", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ accountId }),
  });
  // Made once: a test that opens it again finds it there.
  expect([201, 409]).toContain(made.status);
}

async function keyAsksOf(
  who: Principal,
  repoId: number,
): Promise<readonly Inbox.Thread[]> {
  const stub = env.InboxDomain.getByName("i" + String(who.id));
  // An ask settles after two quiet seconds (slots-ops kindOf): wait them out, then settle as its alarm would.
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  await runInDurableObject(stub, (_i, state) => {
    state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
  });
  await runDurableObjectAlarm(stub);
  const res = await stub.fetch("https://inbox.local/threads?all=1", {
    headers: { Authorization: "Bearer " + (await sealOf(who)) },
  });
  expect(res.status).toBe(200);
  const answer: { threads: Inbox.Thread[] } = await res.json();
  return answer.threads.filter(
    (t) => t.subject.type === "KeyAsk" && t.repo?.repoId === repoId,
  );
}

/**
 * What waits to settle in an account's Inbox about `repoId`'s key asks: the agent's answer is a state change, which
 * settles after 30 quiet seconds (slots-ops SETTLE_MS), so a test reads it as it waits.
 */
async function waitingOf(
  accountId: number,
  repoId: number,
): Promise<readonly { readonly reason: string; readonly title: string }[]> {
  return runInDurableObject(
    env.InboxDomain.getByName("i" + String(accountId)),
    (_i, state) =>
      state.storage.sql
        .exec<{ reason: string; subject: string }>(
          "SELECT reason, subject FROM slots WHERE repo_id = ?",
          repoId,
        )
        .toArray()
        .map((row) => {
          const subject: unknown = JSON.parse(row.subject);
          return {
            reason: row.reason,
            title: String(Reflect.get(Object(subject), "title")),
            type: String(Reflect.get(Object(subject), "type")),
          };
        })
        .filter((row) => row.type === "KeyAsk")
        .map(({ reason, title }) => ({ reason, title })),
  );
}

describe("an agent asks for a key it lacks", () => {
  const asAgentOf = (agent: Agent): Principal => ({
    ...person(agent.id),
    kind: "agent",
    owner: agent.ownerId,
    chain: agent.chain,
    grantVersion: versions.get(agent.id) ?? 0,
  });
  const ASK = {
    name: "MAPS_TOKEN",
    where: WHERE,
    why: "To put the maps site live",
  };
  const asksOf = async (repoId: number, who = person(OWNER)) =>
    (
      await ok(
        asPerson<Keys.AsksAnswer>(repoId, "GET", "/keys/asks", undefined, who),
      )
    ).asks;

  type Reached = Keys.Ask & { readonly reached: readonly string[] };

  it("reaches who may give it, as an ask: once, and settled with the agent told when it's declined", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    await openInbox(OWNER);
    await openInbox(agent.id);
    const asked = await ok(
      asPerson<Reached>(repoId, "POST", "/keys/asks", ASK, asAgentOf(agent)),
    );
    expect(asked.reached).toEqual(["p" + String(OWNER)]);
    expect(asked).not.toHaveProperty("told");
    const [line] = await keyAsksOf(person(OWNER), repoId);
    expect(line).toMatchObject({
      reason: "key_ask",
      unread: true,
      subject: {
        type: "KeyAsk",
        id: String(asked.id),
        title:
          "p" +
          String(agent.id) +
          " would like MAPS_TOKEN in p" +
          String(OWNER) +
          "/" +
          nameOf(repoId),
      },
    });
    expect(line?.subject.url).toMatch(
      new RegExp("/settings/keys/asks/" + String(asked.id) + "$"),
    );
    // Its words never make the line: only the name and its login.
    expect(JSON.stringify(line)).not.toContain(ASK.why);
    // Asked again while it's open: nobody is told again.
    const again = await ok(
      asPerson<Reached>(
        repoId,
        "POST",
        "/keys/asks",
        { ...ASK, why: "Again" },
        asAgentOf(agent),
      ),
    );
    expect(again.reached).toEqual(["p" + String(OWNER)]);
    expect(await keyAsksOf(person(OWNER), repoId)).toHaveLength(1);
    // Declined: the agent alone hears it, and the person's line is settled, read.
    await ok(
      asPerson(repoId, "DELETE", "/keys/asks/" + String(asked.id), undefined),
    );
    expect(await waitingOf(agent.id, repoId)).toEqual([
      {
        reason: "state_change",
        title: "MAPS_TOKEN declined by p" + String(OWNER),
      },
    ]);
    const [settled] = await keyAsksOf(person(OWNER), repoId);
    expect(settled?.unread).toBe(false);
  });

  it("tells the agent a key given works from its next start; a person who may not give it isn't told", async () => {
    const repoId = await makeRepo();
    // Made by WRITER, who holds no role here, and owned by OWNER: WRITER is nearest, and isn't told.
    const agent = await makeAgent(repoId, { madeBy: WRITER });
    await openInbox(OWNER);
    await openInbox(WRITER);
    await openInbox(agent.id);
    const asked = await ok(
      asPerson<Reached>(repoId, "POST", "/keys/asks", ASK, asAgentOf(agent)),
    );
    expect(asked.reached).toEqual(["p" + String(OWNER)]);
    expect(await keyAsksOf(person(WRITER), repoId)).toEqual([]);
    await ok(
      asPerson(repoId, "PUT", "/keys/asks/" + String(asked.id), {
        value: VALUE,
        where: WHERE,
      }),
    );
    expect(await waitingOf(agent.id, repoId)).toEqual([
      {
        reason: "state_change",
        title:
          "MAPS_TOKEN given by p" +
          String(OWNER) +
          ": it works from your container's next start",
      },
    ]);
    expect((await keyAsksOf(person(OWNER), repoId))[0]?.unread).toBe(false);
  });

  it("tells a key's saver off the agent's chain, and never names them to the agent", async () => {
    // The org's repository: OWNER saves a key there; the org's agent, made by WRITER, asks for it by name.
    const repoId = await makeRepo(ORG);
    await ok(
      asPerson(repoId, "POST", "/keys", {
        name: "MAPS_TOKEN",
        value: VALUE,
        where: WHERE,
      }),
    );
    const agent = await makeAgent(repoId, { ownerId: ORG, madeBy: WRITER });
    await openInbox(OWNER);
    const asked = await ok(
      asPerson<Reached>(repoId, "POST", "/keys/asks", ASK, asAgentOf(agent)),
    );
    // Told, as the one who saved it; the agent learns nothing of who, or that the key is here.
    expect(asked.reached).toEqual([]);
    expect(await keyAsksOf(person(OWNER), repoId)).toMatchObject([
      { reason: "key_ask" },
    ]);
    // Asked again: still nobody named.
    const again = await ok(
      asPerson<Reached>(repoId, "POST", "/keys/asks", ASK, asAgentOf(agent)),
    );
    expect(again.reached).toEqual([]);
  });

  it("reaches nobody when nobody who answers for the agent may give it here, and says so", async () => {
    // The org's repository and its agent, made by WRITER, who holds no role here: OWNER administers it, and isn't
    // on the agent's chain, so isn't told either.
    const repoId = await makeRepo(ORG);
    const agent = await makeAgent(repoId, { ownerId: ORG, madeBy: WRITER });
    await openInbox(OWNER);
    await openInbox(WRITER);
    const asked = await ok(
      asPerson<Reached>(repoId, "POST", "/keys/asks", ASK, asAgentOf(agent)),
    );
    expect(asked.reached).toEqual([]);
    expect(await keyAsksOf(person(OWNER), repoId)).toEqual([]);
    expect(await keyAsksOf(person(WRITER), repoId)).toEqual([]);
    // It's still there to answer.
    expect((await asksOf(repoId)).map((a) => a.id)).toEqual([asked.id]);
  });

  it("a person answers with the key: saved, and the agent given it, in one write; the ask goes", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const asked = await asPerson<Keys.Ask>(
      repoId,
      "POST",
      "/keys/asks",
      ASK,
      asAgentOf(agent),
    );
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({
      agentId: agent.id,
      ownerId: agent.ownerId,
      name: "MAPS_TOKEN",
      why: ASK.why,
    });
    // Asked again, the last is replaced.
    await ok(
      asPerson(
        repoId,
        "POST",
        "/keys/asks",
        { ...ASK, why: "Again" },
        asAgentOf(agent),
      ),
    );
    expect((await asksOf(repoId)).map((a) => a.why)).toEqual(["Again"]);
    // A person saves one; nobody outside reads them.
    expect(
      (await asPerson<{ type: string }>(repoId, "POST", "/keys/asks", ASK))
        .status,
    ).toBe(403);
    expect(
      (await asPerson(repoId, "GET", "/keys/asks", undefined, person(WRITER)))
        .status,
    ).toBe(404);
    const path = "/keys/asks/" + String(asked.body.id);
    // A token its person didn't make signed in can't answer: answering gives a key.
    expect(
      (
        await asPerson<{ type: string }>(
          repoId,
          "PUT",
          path,
          { value: VALUE },
          person(OWNER, { kind: "token", id: "t1", expiresAt: null }),
        )
      ).body.type,
    ).toBe("sign-in-needed");
    // Where it goes is the person's to say: the ask's place is only the agent's suggestion.
    expect(
      (
        await asPerson<{ message: string }>(repoId, "PUT", path, {
          value: VALUE,
        })
      ).status,
    ).toBe(422);
    // A value that looks like a known service's key, going where that service isn't, is shown before it goes;
    // a person who means it says so. Made up, with npm's prefix.
    const npm = "npm_" + "m".repeat(36);
    const looks = await asPerson<{ type: string; message: string }>(
      repoId,
      "PUT",
      path,
      { value: npm, where: WHERE },
    );
    expect(looks.status).toBe(422);
    expect(looks.body.type).toBe("looks-elsewhere");
    expect(looks.body.message).toContain("looks like a key for npm");
    expect(looks.body.message).toContain("registry.npmjs.org");
    // A host that only ends like npm's isn't npm's: hosts are compared whole.
    expect(
      (
        await asPerson(repoId, "PUT", path, {
          value: npm,
          where: { ...WHERE, hosts: [HOST, "registry.npmjs.org.example.net"] },
        })
      ).status,
    ).toBe(422);
    const key = await ok(
      asPerson<Keys.View>(repoId, "PUT", path, { value: VALUE, where: WHERE }),
    );
    expect(key).toMatchObject({
      name: "MAPS_TOKEN",
      about: "Again",
      where: WHERE,
      users: [{ agentId: agent.id, givenBy: OWNER }],
    });
    expect(await asksOf(repoId)).toEqual([]);
    expect(await use(key, agent)).toMatchObject({ may: true });
    // Answered already: gone.
    expect(
      (await asPerson(repoId, "PUT", path, { value: VALUE, where: WHERE }))
        .status,
    ).toBe(404);
    // It has it now.
    expect(
      (
        await asPerson<{ type: string }>(
          repoId,
          "POST",
          "/keys/asks",
          ASK,
          asAgentOf(agent),
        )
      ).body.type,
    ).toBe("has-it");
  });

  it("gives a key that looks like another service's when its person says they're sure", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const asked = await ok(
      asPerson<Keys.Ask>(repoId, "POST", "/keys/asks", ASK, asAgentOf(agent)),
    );
    const path = "/keys/asks/" + String(asked.id);
    const npm = "npm_" + "s".repeat(36);
    expect(
      (
        await asPerson(repoId, "PUT", path, {
          value: npm,
          where: WHERE,
          sure: "yes",
        })
      ).status,
    ).toBe(422);
    const key = await ok(
      asPerson<Keys.View>(repoId, "PUT", path, {
        value: npm,
        where: WHERE,
        sure: true,
      }),
    );
    expect(key).toMatchObject({ name: "MAPS_TOKEN", where: WHERE });
    // Going to npm too, it isn't asked about.
    const other = await makeAgent(repoId);
    const otherAsk = await ok(
      asPerson<Keys.Ask>(
        repoId,
        "POST",
        "/keys/asks",
        { ...ASK, name: "NPM_TOKEN" },
        asAgentOf(other),
      ),
    );
    const toNpm = { ...WHERE, hosts: [HOST, "registry.npmjs.org"] };
    const plain = await ok(
      asPerson<Keys.View>(repoId, "PUT", "/keys/asks/" + String(otherAsk.id), {
        value: npm,
        where: toNpm,
      }),
    );
    expect(plain.where).toEqual(toNpm);
    // The key's "saved" entry says it was sent on despite looking like npm's; the other's says nothing of it.
    const saved = await runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_held: KeysDomain, state: DurableObjectState) =>
        AuditSql.selectAfter(state.storage.sql, 0, 100)
          .map((r) => r.entry)
          .filter((e) => e.what === "key" && e.before === null),
    );
    expect(saved.map((e) => [e.on.id, e.after?.["sentDespite"]])).toEqual([
      [key.id, "npm"],
      [plain.id, undefined],
    ]);
  });

  it("says what githost knows of the name, comparing whole hosts; and one agent can't crowd out the rest", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const other = await makeAgent(repoId);
    const cf = (hosts: string[]) => ({
      name: "CLOUDFLARE_API_TOKEN",
      where: { ...WHERE, hosts },
      why: "To deploy",
    });
    await ok(
      asPerson(
        repoId,
        "POST",
        "/keys/asks",
        cf(["api.cloudflare.com.example.net"]),
        asAgentOf(agent),
      ),
    );
    await ok(
      asPerson(
        repoId,
        "POST",
        "/keys/asks",
        cf(["api.cloudflare.com"]),
        asAgentOf(other),
      ),
    );
    await ok(asPerson(repoId, "POST", "/keys/asks", ASK, asAgentOf(other)));
    const [lured, plain, unknown] = await asksOf(repoId);
    expect(lured).toMatchObject({
      usual: { service: "Cloudflare", hosts: ["api.cloudflare.com"] },
      usualHosts: false,
    });
    expect(plain).toMatchObject({ usualHosts: true });
    expect(unknown).toMatchObject({ usual: null, usualHosts: false });
    // Three open asks an agent; asking again for one of them still replaces it.
    for (const name of ["ONE_TOKEN", "TWO_TOKEN"])
      await ok(
        asPerson(
          repoId,
          "POST",
          "/keys/asks",
          { ...ASK, name },
          asAgentOf(agent),
        ),
      );
    expect(
      (
        await asPerson<{ type: string }>(
          repoId,
          "POST",
          "/keys/asks",
          { ...ASK, name: "FOUR_TOKEN" },
          asAgentOf(agent),
        )
      ).body.type,
    ).toBe("asks-full");
    expect(
      (
        await asPerson(
          repoId,
          "POST",
          "/keys/asks",
          { ...ASK, name: "ONE_TOKEN" },
          asAgentOf(agent),
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await asPerson(
          repoId,
          "POST",
          "/keys/asks",
          { ...ASK, name: "FOUR_TOKEN" },
          asAgentOf(other),
        )
      ).status,
    ).toBe(201);
  });

  it("for a key saved already, the answer gives it as it is; or a person declines; a transfer ends them", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    const key = await save(repoId);
    const ask = { ...ASK, name: key.name };
    const one = await ok(
      asPerson<Keys.Ask>(repoId, "POST", "/keys/asks", ask, asAgentOf(agent)),
    );
    const path = "/keys/asks/" + String(one.id);
    // Its value isn't changed from here.
    expect(
      (await asPerson<{ type: string }>(repoId, "PUT", path, { value: VALUE }))
        .body.type,
    ).toBe("name-taken");
    // A key it doesn't have isn't given without one.
    const other = await ok(
      asPerson<Keys.Ask>(repoId, "POST", "/keys/asks", ASK, asAgentOf(agent)),
    );
    expect(
      (
        await asPerson<{ type: string }>(
          repoId,
          "PUT",
          "/keys/asks/" + String(other.id),
          {},
        )
      ).body.type,
    ).toBe("key-needed");
    const given = await ok(asPerson<Keys.View>(repoId, "PUT", path, {}));
    expect(given.users.map((u) => u.agentId)).toEqual([agent.id]);
    expect(await use(key, agent)).toMatchObject({ may: true });
    expect(
      (await asPerson(repoId, "DELETE", "/keys/asks/" + String(other.id)))
        .status,
    ).toBe(204);
    expect(await asksOf(repoId)).toEqual([]);
    await ok(asPerson(repoId, "POST", "/keys/asks", ASK, asAgentOf(agent)));
    await transfer(repoId, OWNER, WRITER, 1);
    expect(await asksOf(repoId, person(WRITER))).toEqual([]);
  });
});

describe("who used it and when", () => {
  const usesOf = async (repoId: number, key: Keys.View, after?: string) =>
    ok(
      asPerson<Keys.UsedAnswer>(
        repoId,
        "GET",
        "/keys/" +
          String(key.number) +
          "/uses" +
          (after === undefined ? "" : "?after=" + after),
      ),
    );

  it("each request asked, sent or refused, by who, where and which call, an hour a row; and when each agent last sent one", async () => {
    const { repoId, agent, key } = await ready();
    expect(await use(key, agent)).toMatchObject({ may: true });
    // Somewhere it may not go: refused, and written down.
    expect(await use(key, agent, { host: "evil.example.com" })).toMatchObject({
      may: false,
    });
    // A call it isn't for, whose path carries another service's made-up token: the record keeps no path.
    const ANOTHER = "made-up-bot-token-AAH9";
    expect(
      await use(key, agent, {
        method: "POST",
        path: "/bot123:" + ANOTHER + "/sendMessage",
      }),
    ).toMatchObject({ may: false });
    // An agent nobody gave it to: its try is written down too.
    const stranger = await makeAgent(repoId);
    expect(await use(key, stranger)).toMatchObject({ may: false });
    const { uses: all, after } = await usesOf(repoId, key);
    expect(after).toBeNull();
    expect(JSON.stringify(all)).not.toContain(ANOTHER);
    const posted = all.find((u) => u.call === "POST");
    expect(posted).toMatchObject({
      refused: 1,
      why: "SITE_TOKEN isn't for this call",
    });
    const uses = all.filter((u) => u !== posted);
    const hour = uses[0]?.hour ?? 0;
    expect(hour % 3_600_000).toBe(0);
    expect(
      uses.map(({ by, host, call, sent, refused }) => ({
        by,
        host,
        call,
        sent,
        refused,
      })),
    ).toEqual([
      {
        by: { kind: "agent", id: stranger.id },
        host: HOST,
        call: "PUT",
        sent: 0,
        refused: 1,
      },
      {
        by: { kind: "agent", id: agent.id },
        host: "evil.example.com",
        call: "PUT",
        sent: 0,
        refused: 1,
      },
      // ready()'s use and this one, under the place's name for the call.
      {
        by: { kind: "agent", id: agent.id },
        host: HOST,
        call: "deploy",
        sent: 2,
        refused: 0,
      },
    ]);
    expect(uses[1]?.why).toBe("SITE_TOKEN goes only to " + HOST);
    expect(uses[2]?.why).toBeNull();
    const sentAt = uses[2]?.lastSentAt;
    expect(sentAt).toEqual(uses[2]?.lastAt);
    // The key's page and the list say when it was last sent with, and by each agent.
    const view = await ok(
      asPerson<Keys.View>(repoId, "GET", "/keys/" + String(key.number)),
    );
    expect(view.lastUsedAt).toBe(sentAt);
    expect(view.users.find((u) => u.agentId === agent.id)?.lastUsedAt).toBe(
      sentAt,
    );
    const listed = await ok(asPerson<Keys.Answer>(repoId, "GET", "/keys"));
    expect(listed.keys[0]?.lastUsedAt).toBe(sentAt);
    // Never the key, nor its box.
    expect(JSON.stringify(uses)).not.toContain(VALUE);
  });

  it("reads a page at a time, latest first, none twice; by name too; and goes with the key", async () => {
    const { repoId, agent, key } = await ready();
    // 128 hosts of their own, 32 to a question, each a row.
    for (let q = 0; q < 4; q++)
      await ok(
        ask(
          repoId,
          agent,
          Array.from({ length: 32 }, (_, i) =>
            useOf(key, { host: "h" + String(q * 32 + i) + ".example.com" }),
          ),
        ),
      );
    const first = await usesOf(repoId, key);
    expect(first.uses).toHaveLength(100);
    if (first.after === null) throw new Error("no next page");
    const second = await usesOf(repoId, key, first.after);
    expect(second.after).toBeNull();
    const calls = [...first.uses, ...second.uses].map((u) => u.host);
    // ready()'s, and the 128.
    expect(new Set(calls).size).toBe(129);
    expect(calls).toHaveLength(129);
    expect(
      (
        await asPerson(
          repoId,
          "GET",
          "/keys/" + String(key.number) + "/uses?after=nonsense",
        )
      ).status,
    ).toBe(422);
    const byName = await ok(
      asPerson<Keys.UsedAnswer>(repoId, "GET", "/keys/named/SITE_TOKEN/uses"),
    );
    expect(byName.uses).toEqual(first.uses);
    // Nobody without secrets:write reads it.
    expect(
      (
        await asPerson(
          repoId,
          "GET",
          "/keys/" + String(key.number) + "/uses",
          undefined,
          person(WRITER),
        )
      ).status,
    ).toBe(404);
    await ok(asPerson(repoId, "DELETE", "/keys/" + String(key.number)));
    expect(
      (await asPerson(repoId, "GET", "/keys/" + String(key.number) + "/uses"))
        .status,
    ).toBe(404);
    expect(
      await runInDurableObject(
        keysOf(repoId) as DurableObjectStub<KeysDomain>,
        (_: KeysDomain, state: DurableObjectState) =>
          state.storage.sql.exec("SELECT 1 FROM keys_used").toArray().length,
      ),
    ).toBe(0);
  });
});

describe("a use that ended", () => {
  it("is on the key's view: whose, by whom and when, the workflows' too, and a transfer's by nobody", async () => {
    const repoId = await makeRepo();
    const key = await save(repoId);
    const path = "/keys/" + String(key.number);
    expect(key.taken).toBeNull();
    const agent = await makeAgent(repoId);
    await ok(give(repoId, key, agent));
    expect(
      (await ok(asPerson<Keys.View>(repoId, "GET", path))).taken,
    ).toBeNull();
    await ok(asPerson(repoId, "DELETE", path + "/users/" + String(agent.id)));
    const taken = (await ok(asPerson<Keys.View>(repoId, "GET", path))).taken;
    expect(taken).toMatchObject({
      who: { kind: "agent", id: agent.id },
      by: OWNER,
      why: null,
    });
    expect(taken?.at).toBeTypeOf("number");
    // The workflows' use, given and taken: the latest is theirs.
    await ok(asPerson(repoId, "PUT", path + "/workflows", {}));
    await ok(asPerson(repoId, "DELETE", path + "/workflows"));
    expect(
      (await ok(asPerson<Keys.View>(repoId, "GET", path))).taken,
    ).toMatchObject({ who: { kind: "workflows" }, by: OWNER });
    // Given again and ended by a transfer: nobody took it; the repository changed hands.
    await ok(give(repoId, key, agent));
    await transfer(repoId, OWNER, WRITER, 1);
    expect(
      (
        await ok(
          asPerson<Keys.View>(repoId, "GET", path, undefined, person(WRITER)),
        )
      ).taken,
    ).toMatchObject({
      who: { kind: "agent", id: agent.id },
      why: "repository-transferred",
    });
  });
});

describe("a CI job", () => {
  /** Repo's ci/pump, as it starts or ends a job. */
  const pump = async (
    repoId: number,
    method: "PUT" | "DELETE",
    jobId: number,
    body?: unknown,
  ) =>
    call<Keys.JobAnswer>(
      keysOf(repoId),
      await testSeal({
        iss: "repo",
        key: TEST_KEYS.repoPrivate,
        sub: { kind: "service", purpose: "keys", anonymous: true },
      }),
      method,
      "/jobs/" + String(jobId),
      body,
    );
  /** The engine, for the job's container. */
  const jobAsks = async (repoId: number, job: number, uses: Keys.Use[]) =>
    (
      await ok(
        call<Keys.UseAnswer>(
          keysOf(repoId),
          await testSeal({
            iss: "engine",
            key: TEST_KEYS.enginePrivate,
            sub: { kind: "service", purpose: "job-key", anonymous: true },
          }),
          "POST",
          "/use",
          { job, uses },
        ),
      )
    ).answers.map((a) => a.may);
  const HOUR = 3_600_000;

  it("is in the record of use by its job's id", async () => {
    const repoId = await makeRepo();
    const key = await save(repoId, { workflows: true });
    await ok(
      pump(repoId, "PUT", 41, {
        names: ["SITE_TOKEN"],
        secrets: [],
        endsAt: Date.now() + HOUR,
      }),
    );
    expect(await jobAsks(repoId, 41, [useOf(key)])).toEqual([true]);
    expect(await jobAsks(repoId, 42, [useOf(key)])).toEqual([false]);
    const { uses } = await ok(
      asPerson<Keys.UsedAnswer>(
        repoId,
        "GET",
        "/keys/" + String(key.number) + "/uses",
      ),
    );
    expect(uses.map((u) => [u.by, u.sent, u.refused])).toEqual([
      [{ kind: "job", id: 42 }, 0, 1],
      [{ kind: "job", id: 41 }, 1, 0],
    ]);
  });

  it("uses only what its workflow names, a workflow secret winning, until it ends", async () => {
    const repoId = await makeRepo();
    const named = await save(repoId, { workflows: true });
    const shadowed = await save(repoId, { name: "NPM_TOKEN", workflows: true });
    const unnamed = await save(repoId, { name: "NOT_NAMED", workflows: true });
    const start = {
      names: ["SITE_TOKEN", "NPM_TOKEN", "MISSING"],
      secrets: ["NPM_TOKEN"],
      endsAt: Date.now() + HOUR,
    };
    const started = await ok(pump(repoId, "PUT", 7, start));
    expect(started).toMatchObject({
      keys: [{ key: named.id, name: "SITE_TOKEN", hosts: [HOST] }],
      shadowed: ["NPM_TOKEN"],
    });
    expect(started.keys.length).toBe(1);
    // Said again, the same.
    expect(await ok(pump(repoId, "PUT", 7, start))).toEqual(started);
    expect(
      await jobAsks(repoId, 7, [
        useOf(named),
        useOf(shadowed),
        useOf(unnamed),
        useOf(named, { host: "elsewhere.example.com" }),
      ]),
    ).toEqual([true, false, false, false]);
    // Another job, or none, has nothing.
    expect(await jobAsks(repoId, 8, [useOf(named)])).toEqual([false]);
    // Ended, its next use fails; and again, harmlessly.
    expect((await pump(repoId, "DELETE", 7)).status).toBe(204);
    expect((await pump(repoId, "DELETE", 7)).status).toBe(204);
    expect(await jobAsks(repoId, 7, [useOf(named)])).toEqual([false]);
  });

  it("has nothing past its time, once the key is removed, or once the repository changes hands", async () => {
    const repoId = await makeRepo();
    const key = await save(repoId, { workflows: true });
    const start = (endsAt: number) => ({
      names: null,
      secrets: [],
      endsAt,
    });
    await ok(pump(repoId, "PUT", 1, start(Date.now() - 1)));
    expect(await jobAsks(repoId, 1, [useOf(key)])).toEqual([false]);
    await ok(pump(repoId, "PUT", 2, start(Date.now() + HOUR)));
    expect(await jobAsks(repoId, 2, [useOf(key)])).toEqual([true]);
    await transfer(repoId, OWNER, WRITER, 1);
    expect(await jobAsks(repoId, 2, [useOf(key)])).toEqual([false]);
    const other = await makeRepo();
    const gone = await save(other, { workflows: true });
    await ok(pump(other, "PUT", 3, start(Date.now() + HOUR)));
    await ok(asPerson(other, "DELETE", "/keys/" + String(gone.number)));
    expect(await jobAsks(other, 3, [useOf(gone)])).toEqual([false]);
  });

  it("reaches only keys a person gave to workflows, until they take it away", async () => {
    const repoId = await makeRepo();
    // Given to one agent only, as an ask's answer gives it: no workflow reaches it, whatever it names.
    const agents = await save(repoId);
    const agent = await makeAgent(repoId);
    await give(repoId, agents, agent);
    const ci = await save(repoId, { name: "CI_TOKEN" });
    const every = { names: null, secrets: [], endsAt: Date.now() + HOUR };
    expect(await ok(pump(repoId, "PUT", 1, every))).toEqual({
      keys: [],
      shadowed: [],
    });
    expect(await jobAsks(repoId, 1, [useOf(agents), useOf(ci)])).toEqual([
      false,
      false,
    ]);
    const path = "/keys/" + String(ci.number) + "/workflows";
    // Giving it takes someone who may give a key: not a token its person didn't make signed in.
    expect(
      (
        await asPerson<{ type: string }>(
          repoId,
          "PUT",
          path,
          {},
          person(OWNER, { kind: "token", id: "t1", expiresAt: null }),
        )
      ).body.type,
    ).toBe("sign-in-needed");
    const given = await ok(asPerson<Keys.View>(repoId, "PUT", path, {}));
    expect(given.workflows).toMatchObject({
      givenBy: OWNER,
      until: null,
      lastUsedAt: null,
    });
    const listed = await ok(asPerson<Keys.Answer>(repoId, "GET", "/keys"));
    expect(
      listed.keys.map((k) => [k.name, k.workflows?.givenBy ?? null]),
    ).toEqual([
      ["CI_TOKEN", OWNER],
      ["SITE_TOKEN", null],
    ]);
    // A job started now has it; one started before doesn't, since it was told what it may use as it started.
    const started = await ok(pump(repoId, "PUT", 2, every));
    expect(started.keys.map((k) => k.name)).toEqual(["CI_TOKEN"]);
    expect(await jobAsks(repoId, 2, [useOf(ci)])).toEqual([true]);
    expect(await jobAsks(repoId, 1, [useOf(ci)])).toEqual([false]);
    expect(
      (
        await ok(
          asPerson<Keys.View>(repoId, "GET", "/keys/" + String(ci.number)),
        )
      ).workflows?.lastUsedAt,
    ).toBeTypeOf("number");
    // Taken away: the running job's next use fails.
    expect((await asPerson(repoId, "DELETE", path)).status).toBe(204);
    expect(await jobAsks(repoId, 2, [useOf(ci)])).toEqual([false]);
    expect((await asPerson(repoId, "DELETE", path)).status).toBe(404);
    // By name too; and saved with it given, in one write.
    await ok(asPerson(repoId, "PUT", "/keys/named/CI_TOKEN/workflows", {}));
    expect(
      (await ok(asPerson<Keys.View>(repoId, "GET", "/keys/named/CI_TOKEN")))
        .workflows,
    ).not.toBeNull();
    const both = await save(repoId, { name: "BOTH_TOKEN", workflows: true });
    expect(both.workflows).toMatchObject({ givenBy: OWNER });
    // Each give and take is in the audit log, as a use given to the repository's workflows.
    const entries = await runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_held: KeysDomain, state: DurableObjectState) =>
        AuditSql.selectAfter(state.storage.sql, 0, 100)
          .map((r) => r.entry)
          .filter((e) => e.who?.kind === "workflows"),
    );
    expect(
      entries.map((e) => [e.on.id, e.before === null, e.after === null]),
    ).toEqual([
      [ci.id, true, false],
      [ci.id, false, true],
      [ci.id, true, false],
      [both.id, true, false],
    ]);
    // A transfer ends it: the last owner's people gave it.
    await transfer(repoId, OWNER, WRITER, 1);
    expect(await ok(pump(repoId, "PUT", 3, every))).toMatchObject({
      keys: [],
    });
  });

  it("is refused to anyone but Repo and the engine, and an agent's claim can't ask as a job", async () => {
    const repoId = await makeRepo();
    const key = await save(repoId);
    const body = { names: null, secrets: [], endsAt: Date.now() + HOUR };
    const asEngine = await testSeal({
      iss: "engine",
      key: TEST_KEYS.enginePrivate,
      sub: { kind: "service", purpose: "job-key", anonymous: true },
    });
    expect(
      (await call(keysOf(repoId), asEngine, "PUT", "/jobs/4", body)).status,
    ).toBe(401);
    await ok(pump(repoId, "PUT", 4, body));
    // An agent's question with a job in it is still the agent's, and this agent was given nothing.
    const agent = await makeAgent(repoId);
    expect((await ask(repoId, agent, [useOf(key)])).body).toMatchObject({
      answers: [{ may: false }],
    });
  });
});

describe("a repository's export and restore (program#364)", () => {
  const claim = (purpose: string, by = OWNER) =>
    testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose, for: by },
    });
  const owner = { tenantId: OWNER, generation: 0 };
  const sealedAsOf = (repoId: number) =>
    runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_held: KeysDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ number: number; sealed: string | null }>(
            "SELECT number, sealed_as AS sealed FROM keys_saved ORDER BY number",
          )
          .toArray(),
    );
  async function exported(repoId: number) {
    const token = await claim("keys-export");
    const { keys } = await ok(
      call<Keys.ExportedKeys<number>>(
        keysOf(repoId),
        token,
        "GET",
        "/export/keys",
      ),
    );
    const users = await ok(
      call<Keys.ExportedPage<Keys.ExportedUser<number>>>(
        keysOf(repoId),
        token,
        "GET",
        "/export/users",
      ),
    );
    const used = await ok(
      call<Keys.ExportedPage<Keys.ExportedUse<number>>>(
        keysOf(repoId),
        token,
        "GET",
        "/export/used",
      ),
    );
    return { keys, users: users.rows, used: used.rows };
  }
  async function restore(
    into: number,
    source: number,
    from: Awaited<ReturnType<typeof exported>>,
  ) {
    const token = await claim("keys-restore");
    const write = { ...owner, actor: actorFor(OWNER) };
    const keys = await call<Keys.RestoredAnswer & { type?: string }>(
      keysOf(into),
      token,
      "POST",
      "/restore/keys",
      { ...write, source, keys: from.keys },
    );
    if (keys.status !== 200) return { keys };
    const users = await ok(
      call<Keys.RestoredAnswer>(keysOf(into), token, "POST", "/restore/users", {
        ...write,
        users: from.users,
      }),
    );
    const used = await ok(
      call<Keys.RestoredAnswer>(keysOf(into), token, "POST", "/restore/used", {
        used: from.used,
      }),
    );
    return { keys, users, used };
  }

  it("carries a key out sealed as it was, and back into the repository restored from it, where it opens again", async () => {
    const { repoId, agent, key } = await ready();
    const before = await use(key, agent);
    if (!before.may) throw new Error(before.message);
    const out = await exported(repoId);
    expect(out.keys).toMatchObject([
      {
        number: key.number,
        name: "SITE_TOKEN",
        box: before.box,
        restored: false,
      },
    ]);
    expect(JSON.stringify(out)).not.toContain(VALUE);
    expect(out.users).toMatchObject([
      {
        number: key.number,
        agent: agent.id,
        from: null,
        owner: OWNER,
        givenBy: OWNER,
      },
    ]);
    expect(out.used).toMatchObject([
      {
        number: key.number,
        by: { kind: "agent", id: agent.id },
        host: HOST,
        sent: 2,
      },
    ]);

    // Restored as another repository, with the same agent given it again.
    const into = await makeRepo();
    await asOwner(
      OWNER,
      "PUT",
      "/reach/access/" + String(into) + "/" + String(agent.id),
      { role: "write", homeId: OWNER },
    );
    const done = await restore(into, repoId, out);
    expect(done).toMatchObject({
      keys: { status: 200, body: { restored: 1, skipped: 0 } },
      users: { restored: 1, skipped: 0 },
      used: { restored: 1, skipped: 0 },
    });
    const sealedAs = "r" + String(repoId) + "." + String(key.number);
    expect(await sealedAsOf(into)).toEqual([
      { number: key.number, sealed: sealedAs },
    ]);

    const restored = {
      ...key,
      id: "r" + String(into) + "." + String(key.number),
    };
    const answer = await use(restored, agent);
    if (!answer.may) throw new Error(answer.message);
    expect(answer.sealedAs).toBe(sealedAs);
    expect(
      await openBox(
        TEST_KEYS.boxPrivate,
        KeyPlace.boxContext(answer.sealedAs ?? restored.id, answer.where),
        answer.box,
      ),
    ).toBe(VALUE);
    // Under its new id alone it doesn't open: the engine needs the id it was sealed under.
    expect(
      await openBox(
        TEST_KEYS.boxPrivate,
        KeyPlace.boxContext(restored.id, answer.where),
        answer.box,
      ),
    ).toBeUndefined();

    // The log says it was restored, by whom and from where.
    const log = await runInDurableObject(
      keysOf(into) as DurableObjectStub<KeysDomain>,
      (_held: KeysDomain, state: DurableObjectState) =>
        AuditSql.selectAfter(state.storage.sql, 0, 100).map((r) => r.entry),
    );
    expect(log[0]).toMatchObject({ after: { restoredFrom: sealedAs } });
    expect(JSON.stringify(log[0])).toContain(String(OWNER));

    // A new key here takes a number past the restored one.
    const next = await save(into, { name: "OTHER_TOKEN" });
    expect(next.number).toBeGreaterThan(key.number);
  });

  it("clears the id it was sealed under once the value is saved again, and no other write sets it", async () => {
    const { repoId, key } = await ready();
    const into = await makeRepo();
    await restore(into, repoId, await exported(repoId));
    const view = (n: number) =>
      ok(asPerson<Keys.View>(into, "GET", "/keys/" + String(n)));
    // Its page says so, until it's saved again.
    expect((await view(key.number)).restored).toBe(true);
    // A change that keeps the box keeps what it was sealed under.
    await ok(
      asPerson<Keys.View>(into, "PUT", "/keys/" + String(key.number), {
        version: (await view(key.number)).version,
        about: "Puts the maps site live",
      }),
    );
    expect((await sealedAsOf(into))[0]?.sealed).not.toBeNull();
    await ok(
      asPerson<Keys.View>(into, "PUT", "/keys/" + String(key.number), {
        version: (await view(key.number)).version,
        value: VALUE + "2",
      }),
    );
    expect((await view(key.number)).restored).toBe(false);
    // Saved here, given, given to workflows, asked for and answered: none of it writes sealed_as.
    const other = await save(into, { name: "OTHER_TOKEN", workflows: true });
    await ok(give(into, other, await makeAgent(into)));
    expect(await sealedAsOf(into)).toEqual([
      { number: key.number, sealed: null },
      { number: other.number, sealed: null },
    ]);
  });

  it("goes only into a repository with no keys of its own, and a retried restore replaces what it wrote", async () => {
    const { repoId } = await ready();
    const out = await exported(repoId);
    const into = await makeRepo();
    expect((await restore(into, repoId, out)).keys.status).toBe(200);
    expect((await restore(into, repoId, out)).keys.status).toBe(200);
    expect((await sealedAsOf(into)).length).toBe(1);
    const own = await makeRepo();
    await save(own, { name: "OWN_TOKEN" });
    expect((await restore(own, repoId, out)).keys).toMatchObject({
      status: 409,
      body: { type: "keys-here" },
    });
  });

  it("leaves out a key restored before and not saved again, and givings and uses of a key it didn't bring", async () => {
    const { repoId } = await ready();
    const out = await exported(repoId);
    const into = await makeRepo();
    await restore(into, repoId, out);
    const again = await exported(into);
    expect(again.keys).toMatchObject([{ restored: true }]);
    const third = await makeRepo();
    expect(await restore(third, into, again)).toMatchObject({
      keys: { body: { restored: 0, skipped: 1 } },
      users: { restored: 0, skipped: 1 },
      used: { restored: 0, skipped: 1 },
    });
    expect(await sealedAsOf(third)).toEqual([]);
  });

  it("leaves out a key an agent saved, which would otherwise come back as a person's", async () => {
    const { repoId } = await ready();
    const out = await exported(repoId);
    expect(out.keys).toMatchObject([{ byAgent: false }]);
    const into = await makeRepo();
    expect(
      await restore(into, repoId, {
        ...out,
        keys: out.keys.map((k) => ({ ...k, byAgent: true })),
      }),
    ).toMatchObject({
      keys: { body: { restored: 0, skipped: 1 } },
      users: { restored: 0, skipped: 1 },
    });
    expect(await sealedAsOf(into)).toEqual([]);
  });

  it("is read and written only on Repo's export and restore claims, and a box must read as one", async () => {
    const { repoId } = await ready();
    const manage = await claim("keys");
    for (const path of ["/export/keys", "/export/users", "/export/used"])
      expect((await call(keysOf(repoId), manage, "GET", path)).status).toBe(
        401,
      );
    const into = await makeRepo();
    const out = await exported(repoId);
    expect(
      (
        await call(keysOf(into), manage, "POST", "/restore/keys", {
          ...owner,
          actor: actorFor(OWNER),
          source: repoId,
          keys: out.keys,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(
          keysOf(into),
          await claim("keys-export"),
          "POST",
          "/restore/keys",
          {
            ...owner,
            actor: actorFor(OWNER),
            source: repoId,
            keys: out.keys,
          },
        )
      ).status,
    ).toBe(401);
    const bad = await restore(into, repoId, {
      ...out,
      keys: out.keys.map((k) => ({ ...k, box: "not a box" })),
    });
    expect(bad.keys).toMatchObject({ status: 422 });
    expect(JSON.stringify(bad.keys.body)).not.toContain("not a box");
  });
});

describe("the mirror", () => {
  const GITHUB: KeyPlace.Place = {
    hosts: ["github.com"],
    headers: [{ header: "authorization", how: "basic" }],
    calls: [
      { name: "push", method: "POST", path: "/c9r/pin.git/git-receive-pack" },
    ],
  };
  /** The engine's key door, for a repository's mirror, asking the keys object of `repoId`. */
  const mirrorAsks = async (repoId: number, uses: Keys.Use[], body = {}) =>
    call<Keys.UseAnswer>(
      keysOf(repoId),
      await testSeal({
        iss: "engine",
        key: TEST_KEYS.enginePrivate,
        sub: { kind: "service", purpose: "mirror-key", anonymous: true },
      }),
      "POST",
      "/use",
      { mirror: repoId, uses, ...body },
    );
  const pushes = async (repoId: number, uses: Keys.Use[]) =>
    (await ok(mirrorAsks(repoId, uses))).answers.map((a) => a.may);
  /** Repo's mirror, asking for the key it would push with. */
  const mirrorKey = async (repoId: number, name: string) =>
    ok(
      call<Keys.MirrorKeyAnswer>(
        keysOf(repoId),
        await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "keys", anonymous: true },
        }),
        "GET",
        "/mirror/" + name,
      ),
    );
  const pushOf = (key: Keys.View): Keys.Use =>
    useOf(key, {
      host: "github.com",
      method: "POST",
      path: "/c9r/pin.git/git-receive-pack",
      headers: [{ header: "authorization", how: "basic" }],
    });

  it("is given and taken by number and by name, by a person who chose to, each in the audit log", async () => {
    const repoId = await makeRepo();
    const key = await save(repoId, { name: "MIRROR_TOKEN", where: GITHUB });
    expect(key.mirror).toBeNull();
    const path = "/keys/" + String(key.number) + "/mirror";
    expect(
      (
        await asPerson<{ type: string }>(
          repoId,
          "PUT",
          path,
          {},
          person(OWNER, { kind: "token", id: "t1", expiresAt: null }),
        )
      ).body.type,
    ).toBe("sign-in-needed");
    const given = await ok(asPerson<Keys.View>(repoId, "PUT", path, {}));
    expect(given.mirror).toMatchObject({ givenBy: OWNER, lastUsedAt: null });
    expect(given.mirror?.givenAt).toBeTypeOf("number");
    const listed = await ok(asPerson<Keys.Answer>(repoId, "GET", "/keys"));
    expect(listed.keys.map((k) => k.mirror?.givenBy ?? null)).toEqual([OWNER]);
    expect((await asPerson(repoId, "DELETE", path)).status).toBe(204);
    expect((await asPerson(repoId, "DELETE", path)).status).toBe(404);
    const view = await ok(
      asPerson<Keys.View>(repoId, "GET", "/keys/" + String(key.number)),
    );
    expect(view.mirror).toBeNull();
    expect(view.taken).toMatchObject({ who: { kind: "mirror" }, by: OWNER });
    // By name.
    const named = "/keys/named/MIRROR_TOKEN/mirror";
    expect(
      (await ok(asPerson<Keys.View>(repoId, "PUT", named, {}))).mirror,
    ).toMatchObject({ givenBy: OWNER });
    expect((await asPerson(repoId, "DELETE", named)).status).toBe(204);
    expect((await asPerson(repoId, "DELETE", named)).status).toBe(404);
    expect(
      (await asPerson(repoId, "PUT", "/keys/named/NONE/mirror", {})).status,
    ).toBe(404);
    const entries = await runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_held: KeysDomain, state: DurableObjectState) =>
        AuditSql.selectAfter(state.storage.sql, 0, 100)
          .map((r) => r.entry)
          .filter((e) => e.who?.kind === "mirror"),
    );
    expect(
      entries.map((e) => [e.on.id, e.before === null, e.after === null]),
    ).toEqual([
      [key.id, true, false],
      [key.id, false, true],
      [key.id, true, false],
      [key.id, false, true],
    ]);
  });

  it("answers the key only while it's given, and pushes with it only then", async () => {
    const repoId = await makeRepo();
    const key = await save(repoId, { name: "MIRROR_TOKEN", where: GITHUB });
    const other = await save(repoId, { name: "OTHER", where: GITHUB });
    expect(await mirrorKey(repoId, "MIRROR_TOKEN")).toEqual({
      key: null,
      givenBy: null,
    });
    expect(await pushes(repoId, [pushOf(key)])).toEqual([false]);
    const path = "/keys/" + String(key.number) + "/mirror";
    await ok(asPerson(repoId, "PUT", path, {}));
    const answered = await mirrorKey(repoId, "MIRROR_TOKEN");
    expect(answered).toMatchObject({
      key: { key: key.id, name: "MIRROR_TOKEN", hosts: ["github.com"] },
      givenBy: OWNER,
    });
    expect(Object.keys(answered.key ?? {}).sort()).toEqual([
      "hosts",
      "key",
      "name",
      "shape",
    ]);
    expect(await mirrorKey(repoId, "MISSING")).toEqual({
      key: null,
      givenBy: null,
    });
    // Given: its push goes, where the key goes; another key, a job's claim, or another place doesn't.
    expect(
      await pushes(repoId, [
        pushOf(key),
        pushOf(other),
        useOf(key, { host: "elsewhere.example.com" }),
      ]),
    ).toEqual([true, false, false]);
    expect(
      (await mirrorAsks(repoId, [pushOf(key)], { mirror: false })).status,
    ).toBe(400);
    const { uses } = await ok(
      asPerson<Keys.UsedAnswer>(
        repoId,
        "GET",
        path.replace("/mirror", "/uses"),
      ),
    );
    expect(uses.map((u) => [u.by, u.call, u.sent, u.refused])).toEqual([
      [{ kind: "mirror", id: repoId }, "PUT", 0, 1],
      [{ kind: "mirror", id: repoId }, "push", 1, 0],
      // Asked before it was given, and refused.
      [{ kind: "mirror", id: repoId }, "POST", 0, 1],
    ]);
    expect(
      (
        await ok(
          asPerson<Keys.View>(repoId, "GET", "/keys/" + String(key.number)),
        )
      ).mirror?.lastUsedAt,
    ).toBeTypeOf("number");
    // Taken away: the next use fails, and the mirror is told of no key.
    await ok(asPerson(repoId, "DELETE", path));
    expect(await pushes(repoId, [pushOf(key)])).toEqual([false]);
    expect((await mirrorKey(repoId, "MIRROR_TOKEN")).key).toBeNull();
  });

  it("is never another repository's key, and a transfer ends it", async () => {
    const repoId = await makeRepo();
    const key = await save(repoId, { name: "MIRROR_TOKEN", where: GITHUB });
    const path = "/keys/" + String(key.number) + "/mirror";
    await ok(asPerson(repoId, "PUT", path, {}));
    // Another repository's mirror, asking its own keys object for this one's key, is refused.
    const elsewhere = await makeRepo();
    const own = await save(elsewhere, { name: "MIRROR_TOKEN", where: GITHUB });
    await ok(
      asPerson(elsewhere, "PUT", "/keys/" + String(own.number) + "/mirror", {}),
    );
    expect(await pushes(elsewhere, [pushOf(key)])).toEqual([false]);
    expect(await pushes(repoId, [pushOf(own)])).toEqual([false]);
    // Another repository's mirror reaching this object, even for this object's own key, is refused: the use
    // names the mirror's repository, and only this one's is answered.
    expect(
      (
        await ok(mirrorAsks(repoId, [pushOf(key)], { mirror: elsewhere }))
      ).answers.map((a) => a.may),
    ).toEqual([false]);
    // An agent's claim, or a job's, isn't the mirror's.
    const agent = await makeAgent(repoId);
    expect(await use(key, agent, pushOf(key))).toMatchObject({ may: false });
    expect(await pushes(repoId, [pushOf(key)])).toEqual([true]);
    await transfer(repoId, OWNER, WRITER, 1);
    expect(await pushes(repoId, [pushOf(key)])).toEqual([false]);
    expect((await mirrorKey(repoId, "MIRROR_TOKEN")).key).toBeNull();
    const view = await ok(
      asPerson<Keys.View>(
        repoId,
        "GET",
        "/keys/" + String(key.number),
        undefined,
        person(WRITER),
      ),
    );
    expect(view.mirror).toBeNull();
    expect(view.taken).toMatchObject({
      who: { kind: "mirror" },
      why: "repository-transferred",
    });
  });
});

describe("a key an agent saved", () => {
  /** An agent on its own token, as auth seals it: its grant's version as its home has it now. */
  const asAgent = (
    agent: Agent,
    credential: Principal["credential"] = {
      kind: "token",
      id: "at-" + String(agent.id),
      expiresAt: null,
    },
  ): Principal => ({
    kind: "agent",
    id: agent.id,
    login: "a" + String(agent.id),
    owner: agent.ownerId,
    chain: agent.chain,
    token: null,
    session: null,
    credential,
    grantVersion: versions.get(agent.id) ?? 0,
  });
  const keyPath = (key: Keys.View): string => "/keys/" + String(key.number);
  const userPath = (key: Keys.View, agent: Agent): string =>
    keyPath(key) + "/users/" + String(agent.id);
  const saveAs = (
    repoId: number,
    who: Principal,
    part: Record<string, unknown> = {},
  ) =>
    asPerson<Keys.View & { type?: string }>(
      repoId,
      "POST",
      "/keys",
      { name: "DEPLOY_TOKEN", value: VALUE, where: WHERE, ...part },
      who,
    );
  const giveAs = (repoId: number, key: Keys.View, to: Agent, who: Principal) =>
    asPerson<Keys.View & { type?: string }>(
      repoId,
      "PUT",
      keyPath(key) + "/users/" + String(to.id),
      { ownerId: to.ownerId },
      who,
    );
  const look = (repoId: number, key: Keys.View): Promise<Keys.View> =>
    ok(asPerson<Keys.View>(repoId, "GET", keyPath(key)));
  /** A new value, from the key's version as it is now. */
  const replaceAs = async (
    repoId: number,
    key: Keys.View,
    who: Principal,
    value = "made-up-again-" + "r".repeat(24),
  ) =>
    asPerson<Keys.View & { type?: string }>(
      repoId,
      "PUT",
      keyPath(key),
      { value, version: (await look(repoId, key)).version },
      who,
    );
  /** A lead the owner made, two agents it made, and one below the first: all with write here. */
  async function family() {
    const repoId = await makeRepo();
    const lead = await makeAgent(repoId);
    const saver = await makeAgent(repoId, { maker: lead });
    const sibling = await makeAgent(repoId, { maker: lead });
    const child = await makeAgent(repoId, { maker: saver });
    const key = await ok(saveAs(repoId, asAgent(saver)));
    return { repoId, lead, saver, sibling, child, key };
  }
  const keysLog = (repoId: number): Promise<readonly Audit.Entry[]> =>
    runInDurableObject(
      keysOf(repoId) as DurableObjectStub<KeysDomain>,
      (_held: KeysDomain, state: DurableObjectState) =>
        AuditSql.selectAfter(state.storage.sql, 0, 100).map((r) => r.entry),
    );

  it("is saved by an agent on its own token, with secrets:write there; never a job's token, a service's, or without it", async () => {
    const repoId = await makeRepo();
    const agent = await makeAgent(repoId);
    // A session's token is its own too.
    const session = await saveAs(repoId, asAgent(agent, { kind: "session" }), {
      name: "SESSION_TOKEN",
    });
    expect(session.status).toBe(201);
    const saved = await saveAs(repoId, asAgent(agent));
    expect(saved).toMatchObject({
      status: 201,
      body: { savedBy: agent.id, savedByKind: "agent" },
    });
    expect(JSON.stringify(saved.body)).not.toContain(VALUE);
    // Its grant without secrets:write.
    const narrow = await makeAgent(repoId, { grant: grantOn([repoId]) });
    expect(
      (await saveAs(repoId, asAgent(narrow), { name: "NARROW_TOKEN" })).status,
    ).toBe(403);
    // A CI job's token, which writes here while its job runs.
    const job = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: {
        kind: "job",
        repoId,
        run: 1,
        job: 1,
        attempt: 1,
        perms: { contents: "write" },
      },
    });
    const body = { name: "JOB_TOKEN", value: VALUE, where: WHERE };
    expect(
      (await call(repoOf(repoId), job, "POST", "/keys", body)).status,
    ).toBeGreaterThanOrEqual(401);
    // A front's service claim acting for the agent by its id.
    const service = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "keys", for: agent.id },
    });
    expect(
      (await call(repoOf(repoId), service, "POST", "/keys", body)).status,
    ).toBeGreaterThanOrEqual(401);
    // A person's token they didn't make signed in, as before.
    expect(
      (
        await saveAs(
          repoId,
          person(OWNER, { kind: "token", id: "t1", expiresAt: null }),
          { name: "TOKEN_TOKEN" },
        )
      ).body.type,
    ).toBe("sign-in-needed");
    // Never to workflows; and a value that looks like another service's waits for `sure`.
    expect(
      (
        await saveAs(repoId, asAgent(agent), {
          name: "FLOW_TOKEN",
          workflows: true,
        })
      ).body.type,
    ).toBe("agent-saved");
    const npm = "npm_" + "m".repeat(36);
    expect(
      (await saveAs(repoId, asAgent(agent), { name: "NPM_TOKEN", value: npm }))
        .body.type,
    ).toBe("looks-elsewhere");
    expect(
      (
        await saveAs(repoId, asAgent(agent), {
          name: "NPM_TOKEN",
          value: npm,
          sure: true,
        })
      ).status,
    ).toBe(201);
    expect(
      (await ok(asPerson<Keys.Answer>(repoId, "GET", "/keys"))).keys.map(
        (k) => [k.name, k.savedByKind],
      ),
    ).toEqual([
      ["DEPLOY_TOKEN", "agent"],
      ["NPM_TOKEN", "agent"],
      ["SESSION_TOKEN", "agent"],
    ]);
  });

  it("is given by its saver only below it: not to itself, beside or above it, workflows or the mirror; a person's key never by an agent", async () => {
    const { repoId, lead, saver, sibling, child, key } = await family();
    const notBelow = { status: 422, body: { type: "not-below" } };
    expect(await giveAs(repoId, key, saver, asAgent(saver))).toMatchObject(
      notBelow,
    );
    expect(await giveAs(repoId, key, sibling, asAgent(saver))).toMatchObject(
      notBelow,
    );
    expect(await giveAs(repoId, key, lead, asAgent(saver))).toMatchObject(
      notBelow,
    );
    // Another agent's key, even one above it, or a person, gives it not.
    expect(await giveAs(repoId, key, child, asAgent(lead))).toMatchObject({
      status: 403,
      body: { type: "not-saver" },
    });
    expect(await giveAs(repoId, key, child, person(OWNER))).toMatchObject({
      status: 403,
      body: { type: "not-saver" },
    });
    // Workflows and the mirror: not by the agent, and not by a person either.
    for (const to of ["/workflows", "/mirror"]) {
      expect(
        (
          await asPerson<{ type: string }>(
            repoId,
            "PUT",
            keyPath(key) + to,
            {},
            asAgent(saver),
          )
        ).body.type,
      ).toBe("sign-in-needed");
      expect(
        (await asPerson<{ type: string }>(repoId, "PUT", keyPath(key) + to, {}))
          .body.type,
      ).toBe("agent-saved");
    }
    const given = await giveAs(repoId, key, child, asAgent(saver));
    expect(given).toMatchObject({
      status: 200,
      body: { users: [{ agentId: child.id, givenBy: saver.id }] },
    });
    expect(await use(key, child)).toMatchObject({ may: true });
    // A person's key: the agent may neither give it nor change it.
    const persons = await save(repoId);
    expect(
      (await giveAs(repoId, persons, child, asAgent(saver))).body.type,
    ).toBe("sign-in-needed");
    expect((await replaceAs(repoId, persons, asAgent(saver))).body.type).toBe(
      "sign-in-needed",
    );
  });

  it("goes on being used once given, though its user is moved from under its saver or its saver is stopped, until it's taken away", async () => {
    const { repoId, saver, sibling, child, key } = await family();
    await ok(giveAs(repoId, key, child, asAgent(saver)));
    expect(await use(key, child)).toMatchObject({ may: true });
    await setGrant(saver, null, { at: 1, by: "p" + String(OWNER) });
    expect(await use(key, child)).toMatchObject({ may: true });
    await setGrant(saver, null);
    // Moved under its saver's sibling: what it was given is still its own to use.
    await tell(child.id, OWNER, {
      type: "account/chain",
      chain: [sibling.id, ...sibling.chain],
    });
    expect(await use(key, child)).toMatchObject({ may: true });
    expect((await held(repoId, child)).map((k) => k.key)).toEqual([key.id]);
    // Whoever may manage secrets here takes it away, and the saver can't give it again to one not below it.
    await ok(asPerson(repoId, "DELETE", userPath(key, child)));
    expect(await use(key, child)).toMatchObject({ may: false });
    expect(await giveAs(repoId, key, child, asAgent(saver))).toMatchObject({
      status: 422,
      body: { type: "not-below" },
    });
  });

  /** auth's retire: the account's stream, the grant that closes it, then its agents moved up to its maker. */
  async function retire(saver: Agent, ...below: Agent[]): Promise<void> {
    await tell(saver.id, OWNER, { type: "account/retired" });
    await setGrant(saver, NO_GRANT);
    for (const agent of below)
      await tell(agent.id, OWNER, {
        type: "account/chain",
        chain: saver.chain,
      });
  }

  it("is still its saver's when the saver retires: the uses go on, nothing is written, and whoever was above the saver gives it", async () => {
    const { repoId, lead, saver, sibling, child, key } = await family();
    await ok(giveAs(repoId, key, child, asAgent(saver)));
    const logged = (await keysLog(repoId)).length;
    const other = await makeAgent(repoId, { maker: lead });
    // While its saver works, only the saver gives it.
    expect(await giveAs(repoId, key, other, asAgent(lead))).toMatchObject({
      status: 403,
      body: { type: "not-saver" },
    });
    await retire(saver, child);
    expect(await look(repoId, key)).toMatchObject({
      savedBy: saver.id,
      savedByKind: "agent",
      version: key.version,
      users: [{ agentId: child.id, givenBy: saver.id }],
    });
    expect((await keysLog(repoId)).length).toBe(logged);
    const moved: Agent = { ...child, chain: saver.chain };
    expect(await use(key, moved)).toMatchObject({ may: true });
    expect((await held(repoId, moved)).map((k) => k.key)).toEqual([key.id]);
    // The lead gives it, to those below the lead and never itself; one beside the saver may not.
    expect(await giveAs(repoId, key, other, asAgent(lead))).toMatchObject({
      status: 200,
    });
    expect(await use(key, other)).toMatchObject({ may: true });
    expect(await giveAs(repoId, key, lead, asAgent(lead))).toMatchObject({
      status: 422,
      body: { type: "not-below" },
    });
    expect(await giveAs(repoId, key, other, asAgent(sibling))).toMatchObject({
      status: 403,
      body: { type: "not-saver" },
    });
    const stranger = await makeAgent(repoId);
    expect(await giveAs(repoId, key, stranger, asAgent(lead))).toMatchObject({
      status: 422,
      body: { type: "not-below" },
    });
  });

  it("is given after its saver retires by a person who administers the repository, to an agent that may act here, and never to workflows or the mirror", async () => {
    const { repoId, saver, key } = await family();
    const agent = await makeAgent(repoId);
    expect(await giveAs(repoId, key, agent, person(OWNER))).toMatchObject({
      status: 403,
      body: { type: "not-saver" },
    });
    await retire(saver);
    expect(await giveAs(repoId, key, agent, person(OWNER))).toMatchObject({
      status: 200,
    });
    expect(await use(key, agent)).toMatchObject({ may: true });
    // Not by someone who only writes here, and isn't above the saver; and not to one who may not act here.
    const asWriter = async (admin: boolean) =>
      call<{ type?: string }>(
        keysOf(repoId),
        await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "keys", for: WRITER },
        }),
        "PUT",
        userPath(key, agent),
        {
          tenantId: OWNER,
          generation: 0,
          actor: actorFor(WRITER),
          ownerId: agent.ownerId,
          until: null,
          admin,
        },
      );
    expect(await asWriter(false)).toMatchObject({
      status: 403,
      body: { type: "not-saver" },
    });
    expect(await asWriter(true)).toMatchObject({ status: 200 });
    const narrow = await makeAgent(repoId, {
      grant: grantOn([repoId + 1_000_000]),
    });
    expect(await giveAs(repoId, key, narrow, person(OWNER))).toMatchObject({
      status: 422,
      body: { type: "agent-no-access" },
    });
    for (const to of ["/workflows", "/mirror"])
      expect(
        (await asPerson<{ type: string }>(repoId, "PUT", keyPath(key) + to, {}))
          .body.type,
      ).toBe("agent-saved");
  });

  it("says in the audit every override of the known-service check, a change's as a save's (keys-lead)", async () => {
    const { repoId, saver, key } = await family();
    const npm = "npm_" + "c".repeat(36);
    const look = await ok(asPerson<Keys.View>(repoId, "GET", keyPath(key)));
    expect(
      (
        await asPerson(
          repoId,
          "PUT",
          keyPath(key),
          { value: npm, version: look.version },
          asAgent(saver),
        )
      ).body,
    ).toMatchObject({ type: "looks-elsewhere" });
    await ok(
      asPerson(
        repoId,
        "PUT",
        keyPath(key),
        { value: npm, version: look.version, sure: true },
        asAgent(saver),
      ),
    );
    const changed = (await keysLog(repoId)).filter(
      (e) => e.what === "key" && e.before !== null,
    );
    expect(changed.at(-1)?.after?.["sentDespite"]).toBe("npm");
    // A later change without one says nothing of it.
    await ok(
      asPerson(
        repoId,
        "PUT",
        keyPath(key),
        {
          value: "made-up-plain-" + "p".repeat(24),
          version: look.version + 1,
        },
        asAgent(saver),
      ),
    );
    const after = (await keysLog(repoId)).filter(
      (e) => e.what === "key" && e.before !== null,
    );
    expect(after.at(-1)?.after?.["sentDespite"]).toBeUndefined();
  });

  it("has its value given again by its saver or those above it, and a person who administers the repository; never a sibling or one below", async () => {
    const { repoId, lead, saver, sibling, child, key } = await family();
    await ok(giveAs(repoId, key, child, asAgent(saver)));
    const notAbove = { status: 403, body: { type: "not-above" } };
    expect(await replaceAs(repoId, key, asAgent(sibling))).toMatchObject(
      notAbove,
    );
    expect(await replaceAs(repoId, key, asAgent(child))).toMatchObject(
      notAbove,
    );
    // Nor where it goes, without a value.
    expect(
      await asPerson(
        repoId,
        "PUT",
        keyPath(key),
        { about: "Mine now", version: key.version },
        asAgent(sibling),
      ),
    ).toMatchObject(notAbove);
    expect(await replaceAs(repoId, key, asAgent(saver))).toMatchObject({
      status: 200,
      body: { savedBy: saver.id, savedByKind: "agent" },
    });
    // Its lead, asked of their home: the value is the lead's from then on, and its child still below it.
    expect(await replaceAs(repoId, key, asAgent(lead))).toMatchObject({
      status: 200,
      body: { savedBy: lead.id, savedByKind: "agent" },
    });
    expect(await use(key, child)).toMatchObject({ may: true });
    // Now the lead's, the agent below it gives it no value.
    expect(await replaceAs(repoId, key, asAgent(saver))).toMatchObject(
      notAbove,
    );
    // A person above it, who also administers the repository: replaces, and deletes.
    const second = await ok(saveAs(repoId, asAgent(saver), { name: "SECOND" }));
    expect(await replaceAs(repoId, second, person(OWNER))).toMatchObject({
      status: 200,
      body: { savedBy: OWNER, savedByKind: "person" },
    });
    expect((await asPerson(repoId, "DELETE", keyPath(second))).status).toBe(
      204,
    );
    // Without the admin role, a person is asked about as an agent is: above it (its person), or not.
    const third = await ok(saveAs(repoId, asAgent(saver), { name: "THIRD" }));
    const token = async (by: number) =>
      testSeal({
        iss: "repo",
        key: TEST_KEYS.repoPrivate,
        sub: { kind: "service", purpose: "keys", for: by },
      });
    const change = async (by: number) =>
      call<{ type?: string; savedBy?: number }>(
        keysOf(repoId),
        await token(by),
        "PUT",
        keyPath(third),
        {
          tenantId: OWNER,
          generation: 0,
          actor: actorFor(by),
          version: (await look(repoId, third)).version,
          admin: false,
          about: "Changed",
          sure: false,
        },
      );
    expect(await change(WRITER)).toMatchObject(notAbove);
    expect(await change(OWNER)).toMatchObject({ status: 200 });
  });

  it("is named on its view and in its record as the agent's", async () => {
    const { repoId, saver, key } = await family();
    expect(await look(repoId, key)).toMatchObject({
      savedBy: saver.id,
      savedByKind: "agent",
    });
    const [saved] = await keysLog(repoId);
    expect(saved).toMatchObject({
      by: { kind: "agent", id: saver.id, owner: OWNER, chain: saver.chain },
      through: { kind: "token" },
      on: { kind: "key", id: key.id },
      before: null,
      after: { savedBy: saver.id, saverHome: OWNER },
    });
  });
});
