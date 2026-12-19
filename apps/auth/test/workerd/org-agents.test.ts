// "Agents: write": a person's fine-grained token that manages one organization's agents. Every
// credential here is made by auth's own routes and goes through the real POST /verify, so what the
// seal says about it is what's tested. The organization's owners are its fake Tenant's (worker.ts).
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Account from "../../src/account/account.ts";
import type { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import type * as Credential from "../../src/credential/credential.ts";
import * as EndingOps from "../../src/credential/ending-ops.ts";
import * as EndingSql from "../../src/credential/ending-sql.ts";
import * as NoticeSql from "../../src/notice/notice-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  serviceSeal,
  setMembers,
} from "./replay.ts";

/** A grant or a token's limits: contents and issues write, in repositories 7 and 8. */
const LIMITS = {
  permissions: { contents: "write", issues: "write" },
  repositories: [7, 8],
};

const GRANT = {
  scopes: { contents: "write" },
  repos: [7],
  refs: null,
  paths: null,
  expiresAt: null,
};

const FULL = {
  name: "minted",
  full: true,
  permissions: {},
  repositories: "all",
  refs: null,
  paths: null,
  agentsOrg: null,
  expires: { kind: "default" },
};

const FINE = {
  ...FULL,
  ...LIMITS,
  name: "enroll",
  full: false,
  expires: { kind: "never" },
};

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

function text(value: unknown, ...path: string[]): string {
  const at = field(value, ...path);
  if (typeof at !== "string") throw new Error("no " + path.join("."));
  return at;
}

const stubOfId = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

async function call(
  id: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Answer> {
  const response = await stubOfId(id).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  return {
    status: response.status,
    body: raw === "" ? null : JSON.parse(raw),
  };
}

const verify = (id: number, credential: string): Promise<Answer> =>
  call(id, credential, "POST", "/verify", {
    aud: ["api", "auth", "repo"],
    rid: "test",
    meter: null,
  });

/** The seal a front acts on for `credential`. */
async function sealFor(id: number, credential: string): Promise<string> {
  const { status, body } = await verify(id, credential);
  expect(status).toBe(200);
  return text(body, "seal");
}

/** A session `as` signed in to with an identity provider: its text. */
async function sessionOf(as: "person" | "stranger"): Promise<string> {
  const id = ACCOUNTS[as];
  const opened = await call(
    id,
    await serviceSeal("auth", "sign-in", { for: id }),
    "POST",
    "/sessions/oidc",
  );
  expect(opened.status).toBe(201);
  return text(opened.body, "session");
}

const signedIn = async (as: "person" | "stranger"): Promise<string> =>
  await sealFor(ACCOUNTS[as], await sessionOf(as));

/** The person's full token, made as they make one: its text and its id. */
async function fullToken(): Promise<{ token: string; tokenId: string }> {
  const made = await call(
    ACCOUNTS.person,
    await sessionOf("person"),
    "POST",
    "/tokens/full",
    { name: "full", expires: { kind: "default" } },
  );
  expect(made.status).toBe(201);
  return {
    token: text(made.body, "token"),
    tokenId: text(made.body, "view", "tokenId"),
  };
}

/** A token `as` makes signed in: its text, its id and its seal. */
async function makeToken(
  as: "person" | "stranger",
  change: Readonly<Record<string, unknown>> = {},
): Promise<{ token: string; tokenId: string; seal: string }> {
  const made = await call(ACCOUNTS[as], await signedIn(as), "POST", "/tokens", {
    ...FINE,
    agentsOrg: ACCOUNTS.org,
    ...change,
  });
  expect(made.status).toBe(201);
  const token = text(made.body, "token");
  return {
    token,
    tokenId: text(made.body, "view", "tokenId"),
    seal: await sealFor(ACCOUNTS[as], token),
  };
}

const agentBody = (name: string, grant: unknown = GRANT) => ({
  name,
  displayName: null,
  budget: null,
  grant,
});

/** An agent of the organization, made on `seal`. */
async function makeAgent(
  seal: string,
  name: string,
  grant: unknown = GRANT,
): Promise<{ id: number; token: string }> {
  const made = await call(
    ACCOUNTS.org,
    seal,
    "POST",
    "/agents",
    agentBody(name, grant),
  );
  expect(made.status).toBe(201);
  const id = field(made.body, "agent", "accountId");
  if (typeof id !== "number") throw new Error("no agent");
  return { id, token: text(made.body, "token", "token") };
}

const live = async (id: number, token: string): Promise<boolean> =>
  (await verify(id, token)).status === 200;

/** The agents recorded under the person's token `tokenId`. */
async function recorded(tokenId: string): Promise<unknown[]> {
  const page = await call(
    ACCOUNTS.person,
    await signedIn("person"),
    "GET",
    "/tokens/" + tokenId + "/agents",
  );
  expect(page.status).toBe(200);
  const agents = field(page.body, "agents");
  return Array.isArray(agents)
    ? agents.map((a: unknown) => field(a, "agentId"))
    : [];
}

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  for (const account of ["org", "stranger"] as const)
    expect((await construct(account)).status).toBe(201);
});

describe("a person's token", () => {
  it("is made from a session they signed in to, and from nothing a token is or opened", async () => {
    const person = ACCOUNTS.person;
    const session = await signedIn("person");
    const { token: full } = await fullToken();
    const opened = await call(person, full, "POST", "/sessions");
    expect(opened.status).toBe(201);
    const fine = await makeToken("person");

    for (const [kind, seal] of [
      ["a full token", await sealFor(person, full)],
      ["a fine-grained token", fine.seal],
      [
        "a session a token opened",
        await sealFor(person, text(opened.body, "session")),
      ],
      ["a connector", await principalSeal("person", "session", true)],
    ] as const) {
      for (const body of [FULL, FINE])
        expect(
          (await call(person, seal, "POST", "/tokens", body)).status,
          kind,
        ).toBe(403);
      expect(
        (
          await call(
            person,
            seal,
            "POST",
            "/tokens/" + fine.tokenId + "/rotate",
          )
        ).status,
        kind,
      ).toBe(403);
    }
    // The refusal says where to go.
    expect(
      (await call(person, await sealFor(person, full), "POST", "/tokens", FINE))
        .body,
    ).toMatchObject({
      type: "sign-in-required",
      message: expect.stringContaining("Settings → Tokens") as unknown,
    });
    // Signed in, they rotate it, and its limits carry over.
    const rotated = await call(
      person,
      session,
      "POST",
      "/tokens/" + fine.tokenId + "/rotate",
    );
    expect(rotated.status).toBe(201);
    expect(field(rotated.body, "view")).toMatchObject({
      agentsOrg: ACCOUNTS.org,
      expiresAt: null,
    });
  });

  it("may never end when it's fine-grained, and always ends when it's full", async () => {
    const session = await signedIn("person");
    const never = { expires: { kind: "never" } };
    const fine = await call(ACCOUNTS.person, session, "POST", "/tokens", {
      ...FINE,
      ...never,
    });
    expect(fine.status).toBe(201);
    expect(field(fine.body, "view", "expiresAt")).toBeNull();
    expect(
      (
        await call(
          ACCOUNTS.person,
          await sessionOf("person"),
          "POST",
          "/tokens/full",
          { name: "full", ...never },
        )
      ).status,
    ).toBe(422);
  });

  it("names an organization only when it's a person's fine-grained one", async () => {
    const session = await signedIn("person");
    const full = await call(ACCOUNTS.person, session, "POST", "/tokens", {
      ...FULL,
      agentsOrg: ACCOUNTS.org,
    });
    expect(full.status).toBe(422);
    expect((await construct("agent")).status).toBe(201);
    const agents = await call(ACCOUNTS.agent, session, "POST", "/tokens", {
      ...FINE,
      agentsOrg: ACCOUNTS.org,
    });
    expect(agents.status).toBe(422);
  });
});

describe("making an organization's agent on agents: write", () => {
  it("makes one whose grant fits, its maker its person, and records it under the token", async () => {
    const { seal, tokenId } = await makeToken("person");
    const { id, token } = await makeAgent(seal, "deployer");
    expect(await live(id, token)).toBe(true);
    const tree = await runInDurableObject(stubOfId(id), (_instance, state) =>
      AgentsSql.selectTree(state.storage.sql, id),
    );
    expect(tree?.creatorId).toBe(ACCOUNTS.person);
    expect(await recorded(tokenId)).toEqual([id]);
  });

  it("refuses a missing grant, and one wider in any way", async () => {
    const at = Date.now() + 24 * 60 * 60_000;
    const { seal } = await makeToken("person", {
      refs: ["main"],
      paths: ["docs/"],
      expires: { kind: "at", at },
    });
    const fits = {
      ...GRANT,
      refs: ["main"],
      paths: ["docs/"],
      expiresAt: at,
    };
    for (const grant of [
      null,
      { ...fits, scopes: { contents: "write", actions: "read" } },
      { ...fits, repos: [7, 9] },
      { ...fits, repos: "all" },
      { ...fits, refs: ["main", "release"] },
      { ...fits, refs: null },
      { ...fits, paths: null },
    ])
      expect(
        (
          await call(
            ACCOUNTS.org,
            seal,
            "POST",
            "/agents",
            agentBody("wide", grant),
          )
        ).status,
        JSON.stringify(grant),
      ).toBe(422);
    await makeAgent(seal, "fits", fits);
    // When either ends is no part of the fit: the date is the token's.
    await makeAgent(seal, "later", { ...fits, expiresAt: at + 1 });
    await makeAgent(seal, "never", { ...fits, expiresAt: null });
  });

  it("is refused without the permission, for another organization, and for the person's own agents", async () => {
    const plain = await makeToken("person", { agentsOrg: null });
    const elsewhere = await makeToken("person", {
      agentsOrg: ACCOUNTS.stranger,
    });
    // A token naming the person themselves still makes none of their own agents.
    const own = await makeToken("person", { agentsOrg: ACCOUNTS.person });
    const org = await makeToken("person");
    for (const [owner, seal] of [
      [ACCOUNTS.org, plain.seal],
      [ACCOUNTS.org, elsewhere.seal],
      [ACCOUNTS.org, own.seal],
      [ACCOUNTS.person, own.seal],
      [ACCOUNTS.person, org.seal],
    ] as const)
      expect(
        (await call(owner, seal, "POST", "/agents", agentBody("no"))).status,
      ).toBe(403);
  });

  it("works only while its person owns the organization, asked each time", async () => {
    const { seal } = await makeToken("person");
    const { id } = await makeAgent(seal, "deployer");
    await setMembers("org", ["stranger"], ["person"]);
    expect(
      (await call(ACCOUNTS.org, seal, "POST", "/agents", agentBody("late")))
        .status,
    ).toBe(403);
    expect((await call(id, seal, "POST", "/tokens/replace")).status).toBe(403);
    expect((await call(id, seal, "POST", "/revoke")).status).toBe(403);
    // A member who never owned it makes one that does nothing.
    await setMembers("org", ["person"], ["stranger"]);
    const member = await makeToken("stranger");
    expect(
      (
        await call(
          ACCOUNTS.org,
          member.seal,
          "POST",
          "/agents",
          agentBody("no"),
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(id, member.seal, "POST", "/tokens/replace")).status,
    ).toBe(403);
  });

  it("doesn't finish a half-made agent whose first attempt gave it another grant", async () => {
    const { seal } = await makeToken("person");
    const { id } = await makeAgent(seal, "half");
    // As an attempt that stopped before its list row was marked made, with a grant of its own.
    await runInDurableObject(stubOfId(ACCOUNTS.org), (_instance, state) => {
      state.storage.sql
        .exec(
          "UPDATE OwnedAgent SET made = 0 WHERE accountId = ? RETURNING accountId",
          id,
        )
        .one();
    });
    const wider = { ...GRANT, repos: "all" };
    await runInDurableObject(stubOfId(id), (_instance, state) => {
      state.storage.sql
        .exec(
          "UPDATE AgentGrant SET limits = ? WHERE accountId = ? RETURNING accountId",
          JSON.stringify(wider),
          id,
        )
        .one();
    });
    expect(
      (await call(ACCOUNTS.org, seal, "POST", "/agents", agentBody("half")))
        .status,
    ).toBe(422);
  });
});

describe("a token with an end", () => {
  const DAY = 24 * 60 * 60_000;
  /** When a token an answer carries ends. */
  const endOf = (answer: Answer, ...path: string[]): unknown =>
    field(answer.body, ...path, "view", "expiresAt");

  it("makes agents that go on after it, and manages them, with tokens that end when it does", async () => {
    const at = Date.now() + 30 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const made = await call(
      ACCOUNTS.org,
      seal,
      "POST",
      "/agents",
      agentBody("worker"),
    );
    expect(made.status).toBe(201);
    expect(endOf(made, "token")).toBe(at);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    const grant = await call(id, await signedIn("person"), "GET", "/grant");
    expect(field(grant.body, "grant", "expiresAt")).toBeNull();

    const set = await call(id, seal, "PUT", "/grant", {
      grant: { ...GRANT, scopes: { contents: "read" } },
      version: field(grant.body, "version"),
    });
    expect(set.status).toBe(200);
    const replaced = await call(id, seal, "POST", "/tokens/replace");
    expect(replaced.status).toBe(201);
    expect(endOf(replaced, "token")).toBe(at);
    expect((await call(id, seal, "POST", "/revoke")).status).toBe(200);
    // The agent's own log: its replacement token made and ended, and the revoke itself, each by the
    // person who did it.
    const entries = await runInDurableObject(stubOfId(id), (_instance, state) =>
      AuditSql.selectAfter(state.storage.sql, 0, 50).map((r) => r.entry),
    );
    const revoke = entries.findLast((e) => e.what === "agent");
    // Made by the person, with its grant; the grant narrowed by them; then revoked.
    expect(
      entries
        .filter((e) => e.what === "agent" || e.what === "grant")
        .map((e) => [
          e.what,
          e.by?.id,
          e.on.kind,
          e.before === null,
          e.what === "grant"
            ? e.after?.["grant"] !== null
            : (e.after?.["creator"] ?? null),
        ]),
    ).toEqual([
      ["agent", ACCOUNTS.person, "agent", true, ACCOUNTS.person],
      ["grant", ACCOUNTS.person, "agent", true, true],
      ["grant", ACCOUNTS.person, "agent", false, true],
      ["agent", ACCOUNTS.person, "agent", false, null],
    ]);
    expect([
      revoke?.by?.id,
      revoke?.before?.["revokedAt"],
      typeof revoke?.after?.["revokedAt"],
    ]).toEqual([ACCOUNTS.person, null, "number"]);
    const replacement = entries.findLast(
      (e) =>
        e.what === "token" && e.before === null && e.after?.["full"] === true,
    );
    const tokenId = replacement?.after?.["token"];
    expect(
      entries
        .filter((e) => e.what === "token" && e.before?.["token"] === tokenId)
        .map((e) => [e.by?.id, e.act === revoke?.act]),
    ).toEqual([[ACCOUNTS.person, true]]);
  });

  it("gives an agent that can't outlast it by any token of its own", async () => {
    const at = Date.now() + 30 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const { id, token } = await makeAgent(seal, "worker", {
      ...GRANT,
      scopes: { ...GRANT.scopes, agents: "write" },
    });
    const own = await sealFor(id, token);
    const mint = (expires: unknown) =>
      call(id, own, "POST", "/tokens", { ...FINE, expires });
    expect(endOf(await mint({ kind: "default" }))).toBe(at);
    expect(endOf(await mint({ kind: "at", at: at - DAY }))).toBe(at - DAY);
    for (const longer of [{ kind: "never" }, { kind: "at", at: at + 1 }]) {
      const refused = await mint(longer);
      expect(refused.status).toBe(422);
      expect(text(refused.body, "message")).toContain(
        new Date(at).toISOString(),
      );
    }
    // In a web session it opens with it, and in one's agents, too.
    const opened = await call(id, token, "POST", "/sessions");
    const session = await sealFor(id, text(opened.body, "session"));
    expect(
      endOf(
        await call(id, session, "POST", "/tokens", {
          ...FINE,
          expires: { kind: "default" },
        }),
      ),
    ).toBe(at);
    for (const [name, by] of [
      ["child", own],
      ["other", session],
    ] as const) {
      const child = await call(
        ACCOUNTS.org,
        by,
        "POST",
        "/agents",
        agentBody(name),
      );
      expect(child.status).toBe(201);
      expect(endOf(child, "token")).toBe(at);
    }
    // Its own rotation, last: the token goes on with the same end.
    const verified = await runInDurableObject(
      stubOfId(id),
      (_instance, state) =>
        state.storage.sql
          .exec<{ tokenId: string }>(
            "SELECT tokenId FROM Token WHERE name = 'first'",
          )
          .one().tokenId,
    );
    const rotated = await call(
      id,
      own,
      "POST",
      "/tokens/" + verified + "/rotate",
    );
    expect(rotated.status).toBe(201);
    expect(endOf(rotated)).toBe(at);
  });

  it("bounds a person's full-access token too, and nothing given signed in", async () => {
    const { token, tokenId } = await fullToken();
    const listed = await call(
      ACCOUNTS.person,
      await signedIn("person"),
      "GET",
      "/tokens",
    );
    const tokens = field(listed.body, "tokens");
    const end = Array.isArray(tokens)
      ? field(
          tokens.find((t: unknown) => field(t, "tokenId") === tokenId),
          "expiresAt",
        )
      : undefined;
    expect(typeof end).toBe("number");
    const full = await sealFor(ACCOUNTS.person, token);
    const { id } = await makeAgent(full, "worker");
    const first = await runInDurableObject(stubOfId(id), (_instance, state) =>
      state.storage.sql
        .exec<{ expiresAt: number | null }>("SELECT expiresAt FROM Token")
        .one(),
    );
    expect(first.expiresAt).toBe(end);
    // Restored on it, the new token ends with it; restored signed in, never.
    expect((await call(id, full, "POST", "/revoke")).status).toBe(200);
    expect(endOf(await call(id, full, "POST", "/restore"), "token")).toBe(end);
    const session = await signedIn("person");
    expect((await call(id, session, "POST", "/revoke")).status).toBe(200);
    expect(
      endOf(await call(id, session, "POST", "/restore"), "token"),
    ).toBeNull();
  });

  it("puts off no end an agent has: only a person signed in does", async () => {
    const end = Date.now() + 10 * DAY;
    const session = await signedIn("person");
    const { id } = await makeAgent(session, "brief", {
      ...GRANT,
      expiresAt: end,
    });
    const set = async (seal: string, expiresAt: number | null) => {
      const now = await call(id, session, "GET", "/grant");
      return await call(id, seal, "PUT", "/grant", {
        grant: { ...GRANT, expiresAt },
        version: field(now.body, "version"),
      });
    };
    const { token } = await fullToken();
    for (const seal of [
      (await makeToken("person")).seal,
      await sealFor(ACCOUNTS.person, token),
    ]) {
      for (const later of [null, end + 1])
        expect(await set(seal, later)).toMatchObject({
          status: 403,
          body: { type: "end-kept" },
        });
      expect((await set(seal, end - DAY)).status).toBe(200);
      expect((await set(session, end)).status).toBe(200);
    }
    expect((await set(session, null)).status).toBe(200);
  });

  it("opens no web session that outlasts it", async () => {
    const at = Date.now() + 60_000;
    const made = await call(
      ACCOUNTS.person,
      await sessionOf("person"),
      "POST",
      "/tokens/full",
      { name: "brief", expires: { kind: "at", at } },
    );
    const opened = await call(
      ACCOUNTS.person,
      text(made.body, "token"),
      "POST",
      "/sessions",
    );
    expect(field(opened.body, "expiresAt")).toBe(at);
  });
});

describe("the warning before agents' tokens run out", () => {
  const DAY = 24 * 60 * 60_000;

  const inAccount = async <T>(
    id: number,
    use: (context: Account.Context) => T | Promise<T>,
  ): Promise<T> =>
    await runInDurableObject(stubOfId(id), async (instance: AccountDomain) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("no account");
      return await use(context);
    });

  /** The agent wakes at `now`, as its queue would wake it. */
  const wake = async (id: number, now: number): Promise<void> => {
    await inAccount(id, async (context) => {
      const held = EndingSql.selectWake(context.sql, id);
      await EndingOps.wake(context, held?.generation ?? 0, now);
    });
  };

  const wakeDue = async (id: number): Promise<number | undefined> =>
    await inAccount(id, ({ sql }) => EndingSql.selectWake(sql, id)?.dueAt);

  /** The person's notices once the group's is written. */
  const told = async (
    at: number,
    warning: "week" | "day",
  ): Promise<readonly string[]> =>
    await inAccount(ACCOUNTS.person, (context) => {
      const before = NoticeSql.selectNotices(context.sql, null, 50).length;
      EndingOps.tell(context, at, warning, Date.now());
      const after = NoticeSql.selectNotices(context.sql, null, 50);
      return after.slice(0, after.length - before).map((n) => n.title);
    });

  it("comes a week before and the day before, once for all whose tokens end together", async () => {
    const at = Date.now() + 8 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const a = await makeAgent(seal, "one", {
      ...GRANT,
      scopes: { ...GRANT.scopes, agents: "write" },
    });
    const b = await makeAgent(seal, "two");
    const kid = await makeAgent(await sealFor(a.id, a.token), "kid");
    const ids = [a.id, b.id, kid.id];
    for (const id of ids) {
      expect(await wakeDue(id)).toBe(at - 7 * DAY);
      // Told twice, it's counted once.
      await wake(id, at - 7 * DAY);
    }
    const [week, ...more] = await told(at, "week");
    expect(more).toEqual([]);
    expect(week).toMatch(
      /^The tokens of 3 agents end on \w+ \d+, \d{4}\. They pause then, with their work where it is\.$/,
    );
    expect(await told(at, "week")).toEqual([]);
    for (const id of ids) {
      expect(await wakeDue(id)).toBe(at - DAY);
      await wake(id, at - DAY);
    }
    expect(await told(at, "day")).toHaveLength(1);
  });

  it("counts no agent with a token that lasts longer, and none that's revoked", async () => {
    const at = Date.now() + 8 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const stays = await makeAgent(seal, "stays");
    const carried = await makeAgent(seal, "carried");
    const gone = await makeAgent(seal, "gone");
    const session = await signedIn("person");
    expect(
      (await call(carried.id, session, "POST", "/tokens/replace")).status,
    ).toBe(201);
    expect((await call(gone.id, session, "POST", "/revoke")).status).toBe(200);
    for (const { id } of [stays, carried, gone]) await wake(id, at - 7 * DAY);
    expect(await told(at, "week")).toEqual([
      expect.stringMatching(/^The token of \S+\/stays ends on /),
    ]);
  });

  it("says nothing of an agent whose token never ends", async () => {
    const { id } = await makeAgent(await signedIn("person"), "endless");
    expect(await wakeDue(id)).toBeUndefined();
  });
});

describe("carrying an agent on", () => {
  const DAY = 24 * 60 * 60_000;
  const carry = (id: number, seal: string, expiresAt: number) =>
    call(id, seal, "PUT", "/tokens/end", { expiresAt });
  /** Its tokens ran out: their end is put in the past, as time would. */
  const runOut = async (id: number, at: number): Promise<void> => {
    await runInDurableObject(stubOfId(id), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE Token SET expiresAt = ? WHERE expiresAt IS NOT NULL",
        at,
      );
    });
  };

  it("brings back the token it has once it ran out, for its owner signed in", async () => {
    const { seal } = await makeToken("person", {
      expires: { kind: "at", at: Date.now() + 30 * DAY },
    });
    const { id, token } = await makeAgent(seal, "worker");
    await runOut(id, Date.now() - DAY);
    expect(await live(id, token)).toBe(false);
    const until = Date.now() + 90 * DAY;
    const done = await carry(id, await signedIn("person"), until);
    expect(done).toMatchObject({ status: 200, body: { expiresAt: until } });
    expect(await live(id, token)).toBe(true);
  });

  /** The person's list, as their page reads it. */
  const listed = async (): Promise<unknown> =>
    field(
      (
        await call(
          ACCOUNTS.person,
          await signedIn("person"),
          "GET",
          "/tokens/ending",
        )
      ).body,
      "agents",
    );
  /** The agent wakes at `now`, and tells its person what its tokens' end calls for. */
  const wakes = async (id: number, now: number): Promise<void> => {
    await runInDurableObject(
      stubOfId(id),
      async (instance: AccountDomain): Promise<void> => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no account");
        const held = EndingSql.selectWake(context.sql, id);
        await EndingOps.wake(context, held?.generation ?? 0, now);
      },
    );
  };
  const press = async (by: string, agents: readonly number[], until: number) =>
    (
      await call(ACCOUNTS.person, by, "PUT", "/tokens/ending", {
        agents,
        expiresAt: until,
      })
    ).status;

  it("takes one press for the whole list, past one that can't answer, and no token's", async () => {
    const at = Date.now() + 2 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const ids: number[] = [];
    for (const name of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"])
      ids.push((await makeAgent(seal, name)).id);
    for (const id of ids) await wakes(id, Date.now());
    expect(await listed()).toHaveLength(ids.length);
    const session = await signedIn("person");
    // Revoked since: nothing to carry on, so it leaves the list.
    const gone = ids.at(-1) ?? 0;
    expect((await call(gone, session, "POST", "/revoke")).status).toBe(200);
    // The first can't answer for now: its tokens' table is out of reach. It's asked again later, after
    // the rest, which take more than one step.
    const broken = ids[0] ?? 0;
    const rename = async (from: string, to: string): Promise<void> => {
      await runInDurableObject(stubOfId(broken), (_instance, state) => {
        state.storage.sql.exec("ALTER TABLE " + from + " RENAME TO " + to);
      });
    };
    const { token } = await fullToken();
    const full = await sealFor(ACCOUNTS.person, token);
    await rename("Token", "TokenAway");
    expect(await press(full, ids, at + 90 * DAY)).toBe(403);
    expect(await press(session, ids, at + 90 * DAY)).toBe(202);
    for (let i = 0; i < 4; i++)
      await runDurableObjectAlarm(stubOfId(ACCOUNTS.person));
    expect(await listed()).toMatchObject([
      { agentId: broken, until: at + 90 * DAY, refused: null },
    ]);
    await rename("TokenAway", "Token");
    await runInDurableObject(
      stubOfId(ACCOUNTS.person),
      async (instance: AccountDomain): Promise<void> => {
        const context = instance.initContext();
        if (context === undefined) throw new Error("no account");
        await EndingOps.carryStep(context, 0);
      },
    );
    expect(await listed()).toEqual([]);
  });

  it("forgets an agent that's given a token that lasts longer", async () => {
    const at = Date.now() + 2 * DAY;
    const { seal } = await makeToken("person", { expires: { kind: "at", at } });
    const { id } = await makeAgent(seal, "worker");
    await wakes(id, Date.now());
    expect(await listed()).toMatchObject([{ agentId: id, madeWith: null }]);
    const session = await signedIn("person");
    expect((await call(id, session, "POST", "/tokens/replace")).status).toBe(
      201,
    );
    await wakes(id, Date.now());
    expect(await listed()).toEqual([]);
  });

  it("marks what a token revoked since made, and what those agents made, and puts it first", async () => {
    const at = Date.now() + 2 * DAY;
    const ends = { expires: { kind: "at", at } };
    const kept = await makeToken("person", ends);
    const stolen = await makeToken("person", ends);
    const mine = await makeAgent(kept.seal, "a-mine");
    const theirs = await makeAgent(stolen.seal, "theirs", {
      ...GRANT,
      scopes: { ...GRANT.scopes, agents: "write" },
    });
    const child = await makeAgent(
      await sealFor(theirs.id, theirs.token),
      "theirs-too",
    );
    for (const { id } of [mine, theirs, child]) await wakes(id, Date.now());
    const revoked = await call(
      ACCOUNTS.person,
      await signedIn("person"),
      "DELETE",
      "/tokens/" + stolen.tokenId,
    );
    expect(revoked.status).toBe(204);
    expect(await listed()).toMatchObject([
      // Among the marked, by login.
      { agentId: child.id, madeWith: "revoked" },
      { agentId: theirs.id, madeWith: "revoked" },
      { agentId: mine.id, madeWith: null },
    ]);
  });

  it("is refused to every token, a session one opened, the agent and a stranger", async () => {
    const full = await fullToken();
    const limited = await makeToken("person", {
      expires: { kind: "at", at: Date.now() + 30 * DAY },
    });
    const { id, token } = await makeAgent(limited.seal, "worker");
    const opened = await call(ACCOUNTS.person, full.token, "POST", "/sessions");
    expect(opened.status).toBe(201);
    for (const seal of [
      limited.seal,
      await sealFor(ACCOUNTS.person, full.token),
      await sealFor(ACCOUNTS.person, text(opened.body, "session")),
      await sealFor(id, token),
      await signedIn("stranger"),
    ])
      expect((await carry(id, seal, Date.now() + 90 * DAY)).status).toBe(403);
  });

  it("never brings back a token that was replaced or revoked, and goes no further than a year", async () => {
    const { seal } = await makeToken("person", {
      expires: { kind: "at", at: Date.now() + 30 * DAY },
    });
    const { id, token: first } = await makeAgent(seal, "worker");
    const replaced = await call(id, seal, "POST", "/tokens/replace");
    const token = text(replaced.body, "token", "token");
    await runOut(id, Date.now() - DAY);
    const session = await signedIn("person");
    expect((await carry(id, session, Date.now() + 400 * DAY)).status).toBe(422);
    expect((await carry(id, session, Date.now() + 90 * DAY)).status).toBe(200);
    expect(await live(id, token)).toBe(true);
    expect(await live(id, first)).toBe(false);
    expect((await call(id, session, "POST", "/revoke")).status).toBe(200);
    expect((await carry(id, session, Date.now() + 99 * DAY)).status).toBe(409);
  });
});

describe("replacing an agent's token", () => {
  it("ends the old tokens and the sessions they opened, and keeps the agent, its grant and its children", async () => {
    const { seal, tokenId } = await makeToken("person");
    const { id, token } = await makeAgent(seal, "deployer");
    const opened = await call(id, token, "POST", "/sessions");
    expect(opened.status).toBe(201);
    const session = text(opened.body, "session");
    const second = await call(
      id,
      await sealFor(id, token),
      "POST",
      "/tokens",
      FINE,
    );
    expect(second.status).toBe(201);
    const version = async (): Promise<number | undefined> =>
      await runInDurableObject(
        stubOfId(id),
        (_instance, state) =>
          AgentsSql.selectGrant(state.storage.sql, id)?.version,
      );
    const before = (await version()) ?? 0;

    const replaced = await call(id, seal, "POST", "/tokens/replace");
    expect(replaced.status).toBe(201);
    expect(field(replaced.body, "agent")).toMatchObject({
      accountId: id,
      name: "deployer",
      revoked: false,
    });
    expect(field(replaced.body, "token", "view")).toMatchObject({
      full: true,
      expiresAt: null,
    });
    expect(await live(id, token)).toBe(false);
    expect(await live(id, session)).toBe(false);
    expect(await live(id, text(second.body, "token"))).toBe(false);
    expect(await live(id, text(replaced.body, "token", "token"))).toBe(true);
    expect(await version()).toBe(before + 1);
    expect(await recorded(tokenId)).toEqual([id]);
  });

  it("is refused for an agent with no grant or a wider one, and to anyone but its owner", async () => {
    const { seal } = await makeToken("person");
    const session = await signedIn("person");
    const unlimited = await makeAgent(session, "unlimited", null);
    const wider = await makeAgent(session, "wider", { ...GRANT, repos: [9] });
    const within = await makeAgent(session, "within");
    for (const { id, token } of [unlimited, wider]) {
      const refused = await call(id, seal, "POST", "/tokens/replace");
      expect(refused).toMatchObject({
        status: 403,
        body: { type: "agent-out-of-reach" },
      });
      expect(await live(id, token)).toBe(true);
    }
    // The agent itself never does, nor a connector, nor another person.
    for (const other of [
      await sealFor(within.id, within.token),
      await principalSeal("person", "session", true),
      await signedIn("stranger"),
    ])
      expect(
        (await call(within.id, other, "POST", "/tokens/replace")).status,
      ).toBe(403);
    expect(await live(within.id, within.token)).toBe(true);
    // An owner signed in replaces any of them, with no token to record it under.
    expect(
      (await call(unlimited.id, session, "POST", "/tokens/replace")).status,
    ).toBe(201);
  });

  it("takes an owner signed in once it, or an agent under it, has a saved key; a limited token is refused", async () => {
    const { seal } = await makeToken("person");
    const session = await signedIn("person");
    const keyed = await makeAgent(session, "keyed");
    const lead = await makeAgent(session, "lead");
    const neither = await makeAgent(session, "neither");
    const atHome = async (name: string, value: unknown): Promise<void> => {
      await runInDurableObject(
        env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
        async (_instance, state) => {
          await state.storage.put(name, value);
        },
      );
    };
    await atHome("keyed", { given: [keyed.id], above: [lead.id] });
    for (const { id, token } of [keyed, lead]) {
      expect(await call(id, seal, "POST", "/tokens/replace")).toMatchObject({
        status: 403,
        body: { type: "agent-has-keys" },
      });
      expect(await live(id, token)).toBe(true);
    }
    // Its home can't say: nothing is replaced.
    await atHome("down", true);
    expect(
      (await call(neither.id, seal, "POST", "/tokens/replace")).status,
    ).toBe(503);
    expect(await live(neither.id, neither.token)).toBe(true);
    expect(
      (await call(neither.id, seal, "POST", "/tokens/replace")).status,
    ).toBe(201);
    for (const { id } of [keyed, lead, neither])
      expect((await call(id, session, "POST", "/tokens/replace")).status).toBe(
        201,
      );
  });

  it("is listed with who made each token, and whether they made it with a token", async () => {
    const { seal } = await makeToken("person");
    const session = await signedIn("person");
    const made = async (
      id: number,
    ): Promise<{ madeBy: number | null; madeWith: string | null }[]> => {
      const answer = await call(id, session, "GET", "/tokens");
      expect(answer.status).toBe(200);
      const { tokens } = answer.body as Credential.TokenList;
      return tokens
        .filter((t) => t.revokedAt === null)
        .map(({ madeBy, madeWith }) => ({ madeBy, madeWith }));
    };
    const byToken = { madeBy: ACCOUNTS.person, madeWith: "token" };
    const signed = { madeBy: ACCOUNTS.person, madeWith: "signed-in" };
    // A new agent's first token, by what its creator presented.
    const one = await makeAgent(session, "one");
    const two = await makeAgent(seal, "two");
    expect(await made(one.id)).toEqual([signed]);
    expect(await made(two.id)).toEqual([byToken]);
    // Replaced, rotated, and restored.
    expect((await call(one.id, seal, "POST", "/tokens/replace")).status).toBe(
      201,
    );
    expect(await made(one.id)).toEqual([byToken]);
    expect((await call(two.id, session, "POST", "/revoke")).status).toBe(200);
    expect((await call(two.id, session, "POST", "/restore")).status).toBe(200);
    expect(await made(two.id)).toEqual([signed]);
    // One it made for itself, on the token it holds.
    const three = await makeAgent(session, "three");
    const own = await sealFor(three.id, three.token);
    const { tokens } = (await call(three.id, session, "GET", "/tokens"))
      .body as Credential.TokenList;
    expect(
      (
        await call(
          three.id,
          own,
          "POST",
          "/tokens/" + String(tokens[0]?.tokenId) + "/rotate",
        )
      ).status,
    ).toBe(201);
    expect(await made(three.id)).toEqual([
      { madeBy: three.id, madeWith: "token" },
    ]);
  });

  it("says in a token's claim when its own person made it signed in, and never otherwise", async () => {
    // The seal's payload: v2.<base64url JSON>.<signature>.
    const credentialIn = (seal: string): unknown => {
      const payload = seal.split(".")[1] ?? "";
      const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
      return (JSON.parse(json) as { sub: { credential: unknown } }).sub
        .credential;
    };
    const { seal } = await makeToken("person");
    expect(credentialIn(seal)).toMatchObject({ madeSignedIn: true });
    const full = await sealFor(ACCOUNTS.person, (await fullToken()).token);
    expect(credentialIn(full)).toMatchObject({ madeSignedIn: true });
    // A person's own token is only ever made signed in (postTokens, rotate); one made with a token is
    // refused, so none exists without the mark.
    expect(
      (await call(ACCOUNTS.person, full, "POST", "/tokens", FINE)).status,
    ).toBe(403);
    // An agent's, made by its person signed in: not its own person's.
    const agent = await makeAgent(await signedIn("person"), "keyless");
    expect(
      credentialIn(await sealFor(agent.id, agent.token)),
    ).not.toHaveProperty("madeSignedIn");
    // One a site administrator makes for the person, signed in themselves: not the person's own
    // choice, so it never gives the person's keys.
    const byAdmin = await call(
      ACCOUNTS.person,
      await principalSeal("admin", "session"),
      "POST",
      "/tokens",
      { ...FINE, agentsOrg: ACCOUNTS.org },
    );
    expect(byAdmin.status).toBe(201);
    expect(
      credentialIn(await sealFor(ACCOUNTS.person, text(byAdmin.body, "token"))),
    ).not.toHaveProperty("madeSignedIn");
  });

  it("never restores: a revoked or a retired agent is 409", async () => {
    const { seal } = await makeToken("person");
    const { id } = await makeAgent(seal, "deployer");
    expect((await call(id, seal, "POST", "/revoke")).status).toBe(200);
    const replaced = await call(id, seal, "POST", "/tokens/replace");
    expect(replaced.status).toBe(409);
    // The words docs/api/accounts.md promises for minting a revoked agent's token (githost#11).
    expect(field(replaced.body, "message")).toBe("agent revoked");
    expect((await call(id, seal, "POST", "/restore")).status).toBe(403);
    const session = await signedIn("person");
    const gone = await makeAgent(session, "gone");
    expect(
      (await call(gone.id, seal, "POST", "/retire", { reason: null })).status,
    ).toBe(403);
    expect(
      (await call(gone.id, session, "POST", "/retire", { reason: null }))
        .status,
    ).toBe(202);
    const retired = await call(gone.id, seal, "POST", "/tokens/replace");
    expect(retired.status).toBe(409);
    expect(field(retired.body, "message")).toBe("agent revoked");
  });
});

describe("revoking on agents: write", () => {
  it("stops an agent in reach and the agents it made, and none out of reach", async () => {
    const { seal } = await makeToken("person");
    const session = await signedIn("person");
    const { id, token } = await makeAgent(seal, "lead");
    const child = await makeAgent(session, "child", null);
    // `lead` made `child`, as its Account records it.
    const added = await call(
      id,
      await serviceSeal("auth", "tree", { for: id }),
      "POST",
      "/tree/children",
      { childId: child.id, tokenId: null },
    );
    expect(added.status).toBe(204);
    await runInDurableObject(stubOfId(child.id), (_instance, state) => {
      AgentsSql.rechain(
        state.storage.sql,
        child.id,
        ACCOUNTS.person,
        {
          creatorId: id,
          chain: [id, ACCOUNTS.person],
        },
        Date.now(),
      );
    });
    const outside = await makeAgent(session, "outside", null);

    expect((await call(outside.id, seal, "POST", "/revoke")).status).toBe(403);
    expect((await call(id, seal, "POST", "/revoke")).status).toBe(200);
    expect(await live(id, token)).toBe(false);
    for (let i = 0; i < 5; i++) await runDurableObjectAlarm(stubOfId(id));
    // The child has no grant, so the token couldn't reach it alone; the cascade takes it.
    expect(await live(child.id, child.token)).toBe(false);
    expect(await live(outside.id, outside.token)).toBe(true);
  });

  it("of the token leaves the agents it made working, and still lists them", async () => {
    const { seal, tokenId, token } = await makeToken("person");
    const made = await makeAgent(seal, "deployer");
    const session = await signedIn("person");
    expect(
      (await call(ACCOUNTS.person, session, "DELETE", "/tokens/" + tokenId))
        .status,
    ).toBe(204);
    expect(await live(ACCOUNTS.person, token)).toBe(false);
    expect(await live(made.id, made.token)).toBe(true);
    expect(await recorded(tokenId)).toEqual([made.id]);
  });
});

describe("the agents a token made or issued a token for", () => {
  it("are recorded for a full token, which a session it opened can't make one for, and paged by id", async () => {
    const person = ACCOUNTS.person;
    const session = await signedIn("person");
    const { token, tokenId } = await fullToken();
    const opened = await call(person, token, "POST", "/sessions");
    const byToken = await sealFor(person, token);
    const bySession = await sealFor(person, text(opened.body, "session"));

    const ids = [(await makeAgent(byToken, "one")).id];
    // A session the token opened makes no agent: that takes the person, signed in (OWN_PRESS).
    const refused = await call(
      ACCOUNTS.org,
      bySession,
      "POST",
      "/agents",
      agentBody("two", GRANT),
    );
    expect([refused.status, field(refused.body, "type")]).toEqual([
      403,
      "sign-in-required",
    ]);
    // One made signed in, whose token this one later replaces; another it restores.
    const three = await makeAgent(session, "three");
    const four = await makeAgent(session, "four");
    const five = await makeAgent(session, "five");
    expect(
      (await call(three.id, byToken, "POST", "/tokens/replace")).status,
    ).toBe(201);
    expect((await call(four.id, byToken, "POST", "/revoke")).status).toBe(200);
    expect((await call(four.id, byToken, "POST", "/restore")).status).toBe(200);
    ids.push(three.id, four.id);
    // The person's own agent, made at their own Account.
    const mine = await call(
      person,
      byToken,
      "POST",
      "/agents",
      agentBody("mine", null),
    );
    expect(mine.status).toBe(201);
    ids.push(Number(field(mine.body, "agent", "accountId")));
    ids.sort((a, b) => a - b);

    const seen: unknown[] = [];
    let after = 0;
    for (;;) {
      const page = await call(
        person,
        byToken,
        "GET",
        "/tokens/" + tokenId + "/agents?limit=2&after=" + String(after),
      );
      expect(page.status).toBe(200);
      const agents = field(page.body, "agents");
      if (!Array.isArray(agents)) throw new Error("no page");
      expect(agents.length).toBeLessThanOrEqual(2);
      seen.push(...agents.map((a: unknown) => field(a, "agentId")));
      const next = field(page.body, "next");
      if (typeof next !== "number") break;
      after = next;
    }
    expect(seen).toEqual(ids);
    expect(seen).not.toContain(five.id);
  });

  it("aren't shown to a session of the account's, though it's the account itself", async () => {
    expect((await construct("agent")).status).toBe(201);
    const path = "/tokens/t-any/agents";
    const agent = ACCOUNTS.agent;
    const own = await principalSeal("agent", "full");
    const session = await principalSeal("agent", "session", false, "s1");
    expect((await call(agent, own, "GET", path)).status).toBe(200);
    expect((await call(agent, session, "GET", path)).status).toBe(403);
  });

  it("are shown to their person's full credential only, and recorded by auth only", async () => {
    const { seal, tokenId } = await makeToken("person");
    const path = "/tokens/" + tokenId + "/agents";
    const person = ACCOUNTS.person;
    const admin = await principalSeal("admin", "session");
    for (const other of [seal, await signedIn("stranger"), admin])
      expect((await call(person, other, "GET", path)).status).toBe(403);
    for (const limit of ["0", "101", "x"])
      expect(
        (
          await call(
            person,
            await signedIn("person"),
            "GET",
            path + "?limit=" + limit,
          )
        ).status,
      ).toBe(422);
    const body = { agentId: ACCOUNTS.agent };
    const other: FixtureAccount = "stranger";
    expect(
      (
        await call(
          person,
          await serviceSeal("auth", "tree", { for: ACCOUNTS[other] }),
          "POST",
          path,
          body,
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(person, await signedIn("person"), "POST", path, body)).status,
    ).toBe(403);
  });
});

describe("the runners a token registered", () => {
  const register = async (owner: number, seal: string, name: string) => {
    const made = await call(owner, seal, "POST", "/runners", {
      name,
      kind: "local",
      capacity: null,
    });
    expect(made.status).toBe(201);
    return {
      id: text(made.body, "runner", "id"),
      credential: text(made.body, "token"),
    };
  };

  it("are recorded for the person and an organization, never a session a token opened, and outlive it", async () => {
    const person = ACCOUNTS.person;
    const { token, tokenId } = await fullToken();
    const opened = await call(person, token, "POST", "/sessions");
    const byToken = await sealFor(person, token);
    const bySession = await sealFor(person, text(opened.body, "session"));
    const mine = await register(person, byToken, "laptop");
    // A session the token opened adds no computer (OWN_PRESS); the token itself still may.
    const refused = await call(ACCOUNTS.org, bySession, "POST", "/runners", {
      name: "ci",
    });
    expect([refused.status, field(refused.body, "type")]).toEqual([
      403,
      "sign-in-required",
    ]);
    const orgs = await register(ACCOUNTS.org, byToken, "ci");
    // Signed in: no token's.
    await register(person, await signedIn("person"), "desk");
    await register(ACCOUNTS.org, await signedIn("person"), "rack");

    const list = (seal: string, query = "") =>
      call(person, seal, "GET", "/tokens/" + tokenId + "/runners" + query);
    expect(
      (await call(person, byToken, "DELETE", "/tokens/" + tokenId)).status,
    ).toBe(204);
    const seal = await signedIn("person");
    const want = [
      { ownerId: person, runnerId: mine.id, name: "laptop" },
      { ownerId: ACCOUNTS.org, runnerId: orgs.id, name: "ci" },
    ].sort((a, b) => (a.runnerId < b.runnerId ? -1 : 1));
    expect((await list(seal)).body).toEqual({
      runners: want.map((r) => ({ ...r, at: expect.any(Number) as unknown })),
      next: null,
    });
    const first = await list(seal, "?limit=1");
    const next = text(first.body, "next");
    expect(next).toBe(want[0]?.runnerId);
    expect((await list(seal, "?limit=1&after=" + next)).body).toEqual({
      runners: [{ ...want[1], at: expect.any(Number) as unknown }],
      next: null,
    });
    // The token is over and its runners aren't: that's what the list is for.
    for (const [owner, runner] of [
      [person, mine],
      [ACCOUNTS.org, orgs],
    ] as const)
      expect(
        (await call(owner, runner.credential, "POST", "/runner/verify")).status,
      ).toBe(200);
  });

  it("are shown to their person's full credential only, and recorded by auth only", async () => {
    const { seal, tokenId } = await makeToken("person");
    const path = "/tokens/" + tokenId + "/runners";
    const person = ACCOUNTS.person;
    for (const other of [seal, await signedIn("stranger")])
      expect((await call(person, other, "GET", path)).status).toBe(403);
    const body = { ownerId: ACCOUNTS.org, runnerId: "r", name: "ci" };
    for (const bearer of [
      await serviceSeal("auth", "runner", { for: ACCOUNTS.stranger }),
      await signedIn("person"),
    ])
      expect((await call(person, bearer, "POST", path, body)).status).toBe(403);
  });
});

describe("an organization's agent's budget", () => {
  it("is its owners' to read and fund, in its chain or not, and nobody's who left", async () => {
    const maker = await signedIn("person");
    const { id } = await makeAgent(maker, "deployer");
    const other = await signedIn("stranger");
    const fund = async (seal: string) =>
      (await call(id, seal, "POST", "/budget/fund", { amount: 1000 })).status;
    const read = async (seal: string) =>
      (await call(id, seal, "GET", "/budget")).status;
    // Another of its owners, who made nothing here.
    await setMembers("org", ["person", "stranger"], []);
    expect([await fund(other), await read(other)]).toEqual([200, 200]);
    // A member who owns nothing and made nothing.
    await setMembers("org", ["person"], ["stranger"]);
    expect([await fund(other), await read(other)]).toEqual([403, 403]);
    // A fine-grained token of an owner's spends nobody's money.
    const { seal } = await makeToken("person");
    expect(await fund(seal)).toBe(403);
    // Its maker left.
    await setMembers("org", ["stranger"], []);
    expect([await fund(maker), await read(maker)]).toEqual([403, 403]);
  });
});

describe("setting an organization's agent's grant", () => {
  const WIDER = { ...GRANT, scopes: { contents: "write", issues: "write" } };
  const READS = { ...GRANT, scopes: { contents: "read" } };
  const set = (id: number, seal: string, grant: unknown, version = 0) =>
    call(id, seal, "PUT", "/grant", { grant, version });

  it("is its owners' to widen, narrow, take away and give back, on the version they read", async () => {
    const owner = await signedIn("person");
    const { id } = await makeAgent(owner, "deployer");
    const { token: full } = await fullToken();
    const bearer = await sealFor(ACCOUNTS.person, full);
    expect(await set(id, owner, WIDER)).toMatchObject({
      status: 200,
      body: { version: 1, grant: WIDER },
    });
    // Someone read version 0, and loses to the change made since.
    expect(await set(id, owner, READS)).toMatchObject({
      status: 409,
      body: { type: "grant-changed" },
    });
    expect((await set(id, owner, READS, 1)).status).toBe(200);
    expect((await set(id, bearer, null, 2)).status).toBe(200);
    expect((await set(id, bearer, GRANT, 3)).status).toBe(200);
    // The same grant again leaves its version, so the agent isn't paused for nothing.
    expect(await set(id, owner, GRANT, 4)).toMatchObject({
      status: 200,
      body: { version: 4 },
    });
    expect(await call(id, owner, "GET", "/grant")).toMatchObject({
      status: 200,
      body: { version: 4, grant: GRANT },
    });
  });

  it("on agents: write, takes both the old grant and the new inside the token", async () => {
    const owner = await signedIn("person");
    const { seal } = await makeToken("person");
    const { id } = await makeAgent(seal, "deployer");
    expect((await set(id, seal, WIDER)).status).toBe(200);
    expect((await set(id, seal, READS, 1)).status).toBe(200);
    for (const beyond of [null, { ...GRANT, repos: [7, 9] }])
      expect((await set(id, seal, beyond, 2)).status).toBe(422);
    for (const [name, grant] of [
      ["roams", null],
      ["helper", { ...GRANT, scopes: { actions: "write" } }],
    ] as const) {
      const other = await makeAgent(owner, name, grant);
      expect(await set(other.id, seal, READS), name).toMatchObject({
        status: 403,
        body: { type: "agent-out-of-reach" },
      });
      // It still reads what it can't change.
      expect((await call(other.id, seal, "GET", "/grant")).status).toBe(200);
    }
  });

  it("on agents: write, may let the agent make agents, and take it away", async () => {
    const { seal } = await makeToken("person");
    const leads = { ...GRANT, scopes: { ...GRANT.scopes, agents: "write" } };
    const { id } = await makeAgent(seal, "lead", leads);
    expect((await set(id, seal, GRANT)).status).toBe(200);
    expect((await set(id, seal, leads, 1)).status).toBe(200);
    // Making agents has no lesser level.
    const reads = { ...GRANT, scopes: { agents: "read" } };
    expect((await set(id, seal, reads, 2)).status).toBe(422);
  });

  it("is recorded under the token that sets it, and only when it changes", async () => {
    const owner = await signedIn("person");
    const { id } = await makeAgent(owner, "deployer");
    const full = await fullToken();
    const fine = await makeToken("person");
    const bearer = await sealFor(ACCOUNTS.person, full.token);
    expect((await set(id, bearer, GRANT)).status).toBe(200);
    expect((await set(id, bearer, WIDER, 7)).status).toBe(409);
    expect(await recorded(full.tokenId)).toEqual([]);
    expect((await set(id, fine.seal, WIDER)).status).toBe(200);
    expect(await recorded(fine.tokenId)).toEqual([id]);
    expect((await set(id, bearer, null, 1)).status).toBe(200);
    expect(await recorded(full.tokenId)).toEqual([id]);
  });

  it("is refused to the agent, its sessions, connectors, other tokens and anyone who isn't an owner", async () => {
    const owner = await signedIn("person");
    const { id, token } = await makeAgent(owner, "deployer");
    const plain = await makeToken("person", { agentsOrg: null });
    for (const [who, seal, reads] of [
      ["the agent", await sealFor(id, token), 200],
      ["a connector", await principalSeal("person", "session", true), 200],
      ["another fine-grained token", plain.seal, 403],
      ["a stranger", await signedIn("stranger"), 403],
    ] as const) {
      expect((await set(id, seal, READS)).status, who).toBe(403);
      expect((await call(id, seal, "GET", "/grant")).status, who).toBe(reads);
    }
    // It made the agent, and is a member still, but no owner.
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    expect((await set(id, owner, READS)).status).toBe(403);
  });

  it("narrows a revoked agent before it's restored, and never a retired one", async () => {
    const owner = await signedIn("person");
    const { id } = await makeAgent(owner, "deployer");
    expect((await call(id, owner, "POST", "/revoke")).status).toBe(200);
    const read = await call(id, owner, "GET", "/grant");
    const version = field(read.body, "version");
    if (typeof version !== "number") throw new Error("no version");
    expect(await set(id, owner, READS, version)).toMatchObject({
      status: 200,
      body: { grant: READS },
    });
    expect(
      (await call(id, owner, "POST", "/retire", { reason: null })).status,
    ).toBeLessThan(300);
    expect(await set(id, owner, GRANT, version + 1)).toMatchObject({
      status: 409,
      body: { type: "retired" },
    });
  });
});

describe("an organization's agent on a member's own machine (requirements §7)", () => {
  const MACHINE = { id: "0b5e2a4c-6f1d", name: "Studio" };
  const begin = async (
    id: number,
    token: string,
    machine = MACHINE,
  ): Promise<string> => {
    const r = await call(
      id,
      await sealFor(id, token),
      "POST",
      "/session/machine",
      {
        nativeId: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
        machine,
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return text(r.body, "session");
  };
  const append = async (
    id: number,
    token: string,
    session: string,
    start: number,
  ): Promise<unknown> =>
    (
      await call(
        id,
        await sealFor(id, token),
        "POST",
        "/transcripts/" + session + "?start=" + String(start),
        { a: 1 },
      )
    ).body;
  const asked = async (as: "person" | "stranger"): Promise<unknown> =>
    field(
      (await call(ACCOUNTS[as], await signedIn(as), "GET", "/machines")).body,
      "machines",
    );
  const say = async (as: "person" | "stranger", answer: string) =>
    (
      await call(
        ACCOUNTS[as],
        await signedIn(as),
        "PUT",
        "/machines/" + MACHINE.id,
        { answer },
      )
    ).status;

  it("asks the member at the top of its chain, whose answer stops when they leave the organization", async () => {
    // Only an owner makes the organization's agent; its maker is a member by the time it connects.
    const made = await makeAgent(await signedIn("person"), "scout");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const session = await begin(made.id, made.token);
    expect(await asked("person")).toMatchObject([
      { machineId: MACHINE.id, answer: "unasked" },
    ]);
    // Not the organization's owner: it isn't their computer.
    expect(await asked("stranger")).toEqual([]);
    expect(await append(made.id, made.token, session, 0)).toEqual({
      refused: "not-chosen",
    });
    expect(await say("person", "githost")).toBe(200);
    expect(await append(made.id, made.token, session, 0)).toEqual({
      bytes: 7,
      final: false,
    });
    // They leave: nothing more goes up, though their own answer still stands.
    await setMembers("org", ["stranger"], ["stranger"]);
    expect(await append(made.id, made.token, session, 7)).toEqual({
      refused: "not-chosen",
    });
  });

  it("asks the member who made the token it's connected with, not the one who made the agent", async () => {
    const made = await makeAgent(await signedIn("person"), "scout");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const theirs = await call(
      made.id,
      await signedIn("stranger"),
      "POST",
      "/tokens",
      { ...FINE, name: "laptop" },
    );
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(201);
    const session = await begin(made.id, text(theirs.body, "token"));
    expect(await asked("stranger")).toMatchObject([
      { machineId: MACHINE.id, answer: "unasked" },
    ]);
    expect(await asked("person")).toEqual([]);

    // Resumed there on the token its maker made, it's the same run, still the same person's to answer.
    expect(await begin(made.id, made.token)).toBe(session);
    expect(await asked("person")).toEqual([]);
    expect(await say("stranger", "githost")).toBe(200);
    expect(await append(made.id, made.token, session, 0)).toEqual({
      bytes: 7,
      final: false,
    });
  });

  it("lets the member asked read that session, and no other of the agent's, while they're a member", async () => {
    const made = await makeAgent(await signedIn("person"), "scout");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const theirs = await call(
      made.id,
      await signedIn("stranger"),
      "POST",
      "/tokens",
      { ...FINE, name: "laptop" },
    );
    expect(theirs.status, JSON.stringify(theirs.body)).toBe(201);
    const token = text(theirs.body, "token");
    const session = await begin(made.id, token);
    expect(await say("stranger", "githost")).toBe(200);
    expect(await append(made.id, token, session, 0)).toEqual({
      bytes: 7,
      final: false,
    });
    // The same agent on another computer, whose question is its maker's.
    const other = await begin(made.id, made.token, {
      id: "7c1d9e3b-2a4f",
      name: "Laptop",
    });
    const read = async (s: string): Promise<number> =>
      (
        await call(
          made.id,
          await signedIn("stranger"),
          "GET",
          "/transcripts/" + s,
        )
      ).status;
    expect(await read(session)).toBe(200);
    expect(await read(other)).toBe(404);

    // They leave the organization: theirs no longer.
    await setMembers("org", ["person"], ["person"]);
    expect(await read(session)).toBe(404);
  });

  it("takes the person's answer for one agent alone in place of the machine's, theirs alone to give", async () => {
    const made = await makeAgent(await signedIn("person"), "scout");
    const other = await makeAgent(await signedIn("person"), "ranger");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const session = await begin(made.id, made.token);
    expect(await say("person", "githost")).toBe(200);
    expect(await append(made.id, made.token, session, 0)).toEqual({
      bytes: 7,
      final: false,
    });
    const choose = async (
      as: "person" | "stranger",
      answer: string | null,
    ): Promise<{ status: number; body: unknown }> =>
      await call(
        made.id,
        await signedIn(as),
        "PUT",
        "/machine-choices/" + MACHINE.id,
        { answer },
      );
    const chosen = await choose("person", "machine");
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
    expect(chosen.body).toEqual({
      machineId: MACHINE.id,
      name: MACHINE.name,
      transcripts: "machine",
      choice: "machine",
    });
    expect(await append(made.id, made.token, session, 7)).toEqual({
      refused: "not-chosen",
    });
    // Another agent on the same machine still follows the machine's answer.
    const theirs = await begin(other.id, other.token);
    expect(await append(other.id, other.token, theirs, 0)).toEqual({
      bytes: 7,
      final: false,
    });
    // Someone not asked about it sees none of it, and can't choose.
    expect(
      (
        await call(
          made.id,
          await signedIn("stranger"),
          "GET",
          "/machine-choices",
        )
      ).body,
    ).toEqual({ machines: [] });
    expect((await choose("stranger", "githost")).status).toBe(404);
    expect(
      (await call(made.id, await signedIn("person"), "GET", "/machine-choices"))
        .body,
    ).toEqual({ machines: [chosen.body] });

    // Taken back, it follows the machine's answer again.
    const back = await choose("person", null);
    expect(back.body).toMatchObject({ transcripts: "githost", choice: null });
    expect(await append(made.id, made.token, session, 7)).toEqual({
      bytes: 14,
      final: false,
    });
    // Gone from the organization, their choice is no one's to give.
    await setMembers("org", ["stranger"], ["stranger"]);
    expect((await choose("person", "githost")).status).toBe(404);
  });

  it("asks afresh where the same conversation goes on from another machine", async () => {
    const made = await makeAgent(await signedIn("person"), "scout");
    await setMembers("org", ["stranger"], ["person", "stranger"]);
    const first = await begin(made.id, made.token);
    expect(await say("person", "githost")).toBe(200);
    const second = await begin(made.id, made.token, {
      id: "7c1d9e3b-2a4f",
      name: "Laptop",
    });
    expect(second).not.toBe(first);
    expect(await append(made.id, made.token, second, 0)).toEqual({
      refused: "not-chosen",
    });
  });
});
