// Replaying contract fixtures against the Account Domain in workerd: each fixture's caller becomes
// the credential it stands for, signed with this run's keys (vitest.config.ts provides the rings),
// and its world is made first through auth's own construction route.
//
// The world: the Account a fixture calls exists, and so does every account its caller is or acts
// for (an administrator's check reads the caller's own Account), unless the fixture constructs it
// (201) or shows it was never made (404); and `admin` exists as a site administrator.
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import {
  SELF,
  applyD1Migrations,
  env,
  runInDurableObject,
  type D1Migration,
} from "cloudflare:test";
import type * as CodespacesClaude from "@githost/repo/codespaces-claude";
import { inject } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as CredentialSql from "../../src/credential/credential-sql.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
  type Caller,
  type Fixture,
  type Token as FixtureToken,
} from "../fixtures/fixture.ts";

import type { Sent } from "./worker.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /** This run's signing rings, by issuer, and auth's principal ring. */
    rings: {
      principal: string;
      auth: string;
      api: string;
      web: string;
      mcp: string;
      git: string;
      repo: string;
      engine: string;
    };
    /** The directory's migrations (vitest.config.ts). */
    directoryMigrations: D1Migration[];
    /** auth's signin migrations (vitest.config.ts). */
    signinMigrations: D1Migration[];
  }
}

/** What an account's keys object answers about its Claude credential (worker.ts FakeKeysDomain). */
async function keeps(
  accountId: number,
  kept: CodespacesClaude.RuntimeKept = { kept: true },
): Promise<void> {
  await runInDurableObject(
    env.KeysDomain.getByName("a" + String(accountId)),
    async (_instance, state) => {
      await state.storage.put("kept", kept);
    },
  );
}

/** What a fake of repo's Domains was sent, in order (worker.ts). */
async function sentTo(
  namespace: DurableObjectNamespace,
  name: string,
): Promise<Sent[]> {
  return await runInDurableObject(
    namespace.getByName(name),
    async (_instance, state) => (await state.storage.get<Sent[]>("sent")) ?? [],
  );
}

/** The world's accounts as their constructions make them. */
const WORLD: Readonly<Record<FixtureAccount, Account.CreateBody>> = {
  person: {
    accountId: ACCOUNTS.person,
    login: "mona",
    type: "User",
    name: "Mona",
  },
  stranger: {
    accountId: ACCOUNTS.stranger,
    login: "hubot",
    type: "User",
    name: "Hubot",
  },
  admin: {
    accountId: ACCOUNTS.admin,
    login: "ada",
    type: "User",
    name: "Ada",
  },
  agent: {
    accountId: ACCOUNTS.agent,
    login: "mona/scout",
    type: "Bot",
    name: "scout",
    ownerId: ACCOUNTS.person,
    grant: {
      scopes: { contents: "read" },
      repos: "all",
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    },
    creatorId: ACCOUNTS.person,
    chain: [ACCOUNTS.person],
  },
  org: {
    accountId: ACCOUNTS.org,
    login: "octo-org",
    type: "Organization",
    name: "Octo",
    firstOwner: ACCOUNTS.person,
  },
};

type AnyFixture = Fixture<unknown, unknown>;

/** The Account object for one of the world's accounts. */
function stubOf(account: FixtureAccount) {
  return env.AccountDomain.getByName(
    Account.objectName({ accountId: ACCOUNTS[account] }),
  );
}

/** A service claim from `iss`, signed with this run's key for it. */
async function serviceSeal(
  iss: "auth" | "api" | "web" | "mcp" | "git" | "repo" | "engine",
  purpose: string,
  acting:
    | { readonly for: number }
    | { readonly anonymous: true }
    // A front acting on a principal: that principal's own seal.
    | { readonly on: string },
): Promise<string> {
  const key = await importSigningKey(inject("rings")[iss], {
    iss,
    ring: "service",
  });
  return await signClaims(key, {
    sub: { kind: "service", purpose, ...acting },
    aud: ["auth"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}

/** A principal seal for one of the world's accounts. */
async function principalSeal(
  as: FixtureAccount,
  token: "session" | "full" | "fine-grained",
  // A connector (an OAuth client) acting as this person.
  connector = false,
  // The agent's session the seal is bound to (a runner-held `a` token's), or none.
  session: string | null = null,
  // When and by whom the agent was stopped, as verify states it of a stopped agent's seal.
  stopped: { readonly at: number; readonly by: string } | null = null,
  // A token its person made signed in (auth's madeBy and madeWith): what Repo's keys take.
  madeSignedIn = false,
): Promise<string> {
  const def = WORLD[as];
  const sub: Principal = {
    kind: connector ? "connector" : def.type === "Bot" ? "agent" : "user",
    id: def.accountId,
    login: def.login,
    owner: def.type === "Bot" ? def.ownerId : null,
    chain: [],
    grantVersion: def.type === "Bot" ? 0 : null,
    token:
      token === "fine-grained"
        ? {
            id: "t-fine",
            scopes: { contents: "read" },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          }
        : null,
    credential: connector
      ? { kind: "connector", app: "Example (client.example)" }
      : session !== null
        ? { kind: "session" }
        : token === "session"
          ? { kind: "signed-in" }
          : {
              kind: "token",
              id: token === "full" ? "t-full" : "t-fine",
              expiresAt: null,
              ...(madeSignedIn ? { madeSignedIn: true as const } : {}),
            },
    session,
    ...(stopped === null ? {} : { stopped }),
  };
  const key = await importSigningKey(inject("rings").principal, {
    iss: "auth",
    ring: "principal",
  });
  return await signClaims(key, {
    sub,
    aud: ["auth"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}

/** Runner claims for `runner` of `owner`'s, as POST /runner/verify mints them, signed now. */
async function runnerSeal(
  runner: string,
  owner: FixtureAccount,
): Promise<string> {
  const key = await importSigningKey(inject("rings").principal, {
    iss: "auth",
    ring: "principal",
  });
  return await signClaims(key, {
    sub: { kind: "runner", runner, owner: ACCOUNTS[owner], queues: [runner] },
    aud: ["repo", "auth"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}

/**
 * Put a stored token into an account's own rows, as its routes would make it, and give its text.
 * `tokenId` names it (a fixture's path may).
 */
async function storeToken(
  account: FixtureAccount,
  kind: Credential.StoredKind,
  shape: {
    readonly full: boolean;
    readonly revoked: boolean;
    readonly tokenId: string;
  },
): Promise<string> {
  const accountId = ACCOUNTS[account];
  const text = Credential.mint(kind, accountId);
  const hash = await Credential.hash(text);
  await runInDurableObject(stubOf(account), (_instance, state) => {
    const now = Date.now();
    // A token is made under an audit act, or its trigger refuses it.
    AuditSql.act(state.storage, { actor: NOBODY, now }, () => {
      CredentialSql.insert(state.storage.sql, {
        accountId,
        tokenId: shape.tokenId,
        kind,
        name: kind === "s" ? "" : "laptop",
        hash,
        full: shape.full,
        permissions: shape.full ? {} : { contents: "read" },
        repositories: "all",
        refs: null,
        paths: null,
        agentsOrg: null,
        expiresAt: kind === "s" ? now + Credential.SESSION_MS : null,
        openedBy: null,
        madeBy: null,
        madeWith: null,
        createdAt: now,
      });
      if (shape.revoked)
        CredentialSql.revoke(
          state.storage.sql,
          { accountId, tokenId: shape.tokenId },
          now,
        );
    });
  });
  return text;
}

/**
 * Register runner `r1` at an account, as POST /runners would (removed when `revoked`), and give its
 * credential's text.
 */
async function storeRunner(
  account: FixtureAccount,
  revoked: boolean,
): Promise<string> {
  const accountId = ACCOUNTS[account];
  const text = Credential.mint("n", accountId);
  const hash = await Credential.hash(text);
  await runInDurableObject(stubOf(account), (_instance, state) => {
    const now = Date.now();
    RunnerSql.insert(state.storage.sql, {
      accountId,
      id: "r1",
      name: "laptop",
      kind: "local",
      capacity: 4,
      hash,
      agentId: null,
      createdBy: ACCOUNTS.person,
      createdAt: now,
      revokedAt: revoked ? now : null,
    });
  });
  return text;
}

/** A raw credential of `as`'s, of the kind a fixture names, stored in `as`'s Account. */
async function rawToken(
  as: FixtureAccount,
  token: FixtureToken,
  called: FixtureAccount | null,
): Promise<string> {
  const id = "t-" + token;
  switch (token) {
    case "personal":
      return await storeToken(as, "p", {
        full: true,
        revoked: false,
        tokenId: id,
      });
    case "session":
      return await storeToken(as, "s", {
        full: true,
        revoked: false,
        tokenId: id,
      });
    case "fine-grained":
      return await storeToken(as, "p", {
        full: false,
        revoked: false,
        tokenId: id,
      });
    case "revoked":
      return await storeToken(as, "p", {
        full: true,
        revoked: true,
        tokenId: id,
      });
    case "tail-swapped": {
      const text = await storeToken(as, "p", {
        full: true,
        revoked: false,
        tokenId: id,
      });
      const tail = "." + String(ACCOUNTS[called ?? as]);
      return text.replace(/\.\d+$/, tail);
    }
    case "runner":
      return await storeRunner(as, false);
    case "runner-removed":
      return await storeRunner(as, true);
  }
}

/** The Authorization a fixture's caller sends, or undefined for an anonymous one. */
async function authorizationOf(
  caller: Caller,
  called: FixtureAccount | null,
): Promise<string | undefined> {
  switch (caller.kind) {
    case "anonymous":
      return undefined;
    case "seal":
      return "Bearer " + (await principalSeal(caller.as, caller.token));
    case "service":
      return (
        "Bearer " +
        (await serviceSeal(
          caller.iss,
          caller.purpose,
          caller.on !== undefined
            ? { on: await principalSeal(caller.on, "session") }
            : caller.for === null
              ? { anonymous: true }
              : { for: ACCOUNTS[caller.for] },
        ))
      );
    case "raw":
      return "Bearer " + (await rawToken(caller.as, caller.token, called));
    case "runner":
      return "Bearer " + (await runnerSeal(caller.runner, caller.owner));
  }
}

/** Construct one of the world's accounts through auth's own route. */
async function construct(account: FixtureAccount): Promise<Response> {
  return await stubOf(account).fetch("https://auth/", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " +
        (await serviceSeal("auth", "create", {
          for: ACCOUNTS[account],
        })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(WORLD[account]),
  });
}

/**
 * Empty every object the world touches: the Accounts and the fakes of their Tenants and Inboxes.
 * The pool keeps storage across tests, so each test starts here.
 */
/**
 * The directory as the world needs it: its schema, and a row for each person and organization, at
 * the world's ids (auth's sign-in claims them in production). An agent has no directory row.
 */
async function seedDirectory(): Promise<void> {
  await applyD1Migrations(env.signin, inject("signinMigrations"));
  // The pool keeps D1 across tests: each world starts with signin empty.
  await env.signin.batch(
    ["identities", "settings", "invites", "admins", "device_grants"].map(
      (table) => env.signin.prepare("DELETE FROM " + table + " RETURNING 1"),
    ),
  );
  await applyD1Migrations(env.directory, inject("directoryMigrations"));
  for (const def of Object.values(WORLD))
    if (def.type !== "Bot")
      await env.directory
        .prepare(
          "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) " +
            "VALUES (?, ?, ?, ?, 0) RETURNING id",
        )
        .bind(def.accountId, def.login, def.login.toLowerCase(), def.type)
        .all();
}

async function resetWorld(): Promise<void> {
  // The world's accounts, the acceptance org (directory id 1) and the holder of the acceptance
  // agents (its id the directory's, claimed on first use), which auth makes on first use.
  // Before the first test's migrations the directory has no accounts table yet, and no holder.
  const migrated = await env.directory
    .prepare(
      "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'accounts'",
    )
    .first<{ one: number }>();
  const holder =
    migrated === null
      ? null
      : await env.directory
          .prepare("SELECT id FROM accounts WHERE login_lc = ?")
          .bind("acceptance-agents")
          .first<{ id: number }>();
  const extra = holder === null ? [1] : [1, holder.id];
  for (const id of [...Object.values(ACCOUNTS), ...extra]) {
    await runInDurableObject(
      env.AccountDomain.getByName(Account.objectName({ accountId: id })),
      async (instance, state) => {
        await state.storage.deleteAll();
        if (instance instanceof AccountDomain) instance.context = undefined;
      },
    );
    for (const stub of [
      env.TenantDomain.getByName("t" + id),
      env.InboxDomain.getByName("i" + id),
      env.KeysDomain.getByName("a" + id),
    ])
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.deleteAll();
      });
  }
}

/** Make the world a fixture runs in, from nothing. */
const TOKENS: readonly FixtureToken[] = [
  "personal",
  "session",
  "fine-grained",
  "revoked",
  "tail-swapped",
  "runner",
  "runner-removed",
];

function isToken(value: string): value is FixtureToken {
  return TOKENS.some((t) => t === value);
}

/** A credential's hash as auth keeps it (Credential.hash): SHA-256, hex. */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function isAccount(value: string): value is FixtureAccount {
  return Object.hasOwn(ACCOUNTS, value);
}

/**
 * The credential a fixture's body carries (fixture.ts `credential`): whose, and which kind; null
 * when its body carries none.
 */
function bodyCredential(f: AnyFixture): {
  readonly as: FixtureAccount;
  readonly token: FixtureToken;
  readonly hashed: boolean;
} | null {
  const body: unknown = f.body;
  if (typeof body !== "object" || body === null) return null;
  const text: unknown = Reflect.get(body, "credential");
  if (typeof text !== "string") return null;
  const [, hashed, as, token] =
    /^fixture-credential(-hash)?:([^:]+):(.+)$/.exec(text) ?? [];
  if (as === undefined || token === undefined) return null;
  if (!isAccount(as) || !isToken(token)) throw new Error(f.name + ": " + text);
  return { as, token, hashed: hashed !== undefined };
}

async function makeWorld(f: AnyFixture): Promise<void> {
  await resetWorld();
  const made = await construct("admin");
  if (made.status !== 201) throw new Error("admin: " + (await made.text()));
  await runInDurableObject(stubOf("admin"), (_instance, state) => {
    AccountSql.update(state.storage.sql, {
      accountId: ACCOUNTS.admin,
      siteAdmin: true,
    });
  });
  const accounts = new Set<FixtureAccount>();
  // A construction's own target, and a never-made account, stay unmade.
  const unmade =
    f.status === 404 ||
    (f.method === "POST" && f.route === "/" && f.status === 201);
  if (f.account !== null && !unmade) accounts.add(f.account);
  if (f.caller.kind === "seal" || f.caller.kind === "raw")
    accounts.add(f.caller.as);
  if (f.caller.kind === "service" && f.caller.for !== null)
    accounts.add(f.caller.for);
  if (f.caller.kind === "service" && f.caller.on !== undefined)
    accounts.add(f.caller.on);
  const carried = bodyCredential(f);
  if (carried !== null) accounts.add(carried.as);
  if (f.account !== null && unmade) accounts.delete(f.account);
  accounts.delete("admin");
  await seedDirectory();
  for (const account of accounts) {
    const made = await construct(account);
    if (made.status !== 201)
      throw new Error(account + ": " + (await made.text()));
  }
  // The world's agent is its owner's: held there by name, as POST /agents leaves it.
  if (accounts.has("person"))
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      AgentsSql.insertOwned(state.storage.sql, {
        accountId: ACCOUNTS.agent,
        name: "scout",
        displayName: "scout",
        creatorId: ACCOUNTS.person,
        createdAt: Date.now(),
        placeholder: false,
      });
      AgentsSql.markMade(state.storage.sql, ACCOUNTS.agent);
    });
  // A token a fixture's path names exists in the account it calls.
  const named = /^\/tokens\/([^/]+)/.exec(f.path)?.[1];
  if (named !== undefined && f.account !== null)
    await storeToken(f.account, "p", {
      full: true,
      revoked: false,
      tokenId: named,
    });
}

/**
 * Send a fixture's request: to the Account it calls, or through the Worker for a service route. A
 * credential its body carries is minted and stored first, and sent in the placeholder's place.
 */
async function send(
  f: AnyFixture,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const authorization = await authorizationOf(f.caller, f.account);
  const carried = bodyCredential(f);
  const body =
    carried === null
      ? f.body
      : {
          ...(typeof f.body === "object" ? f.body : {}),
          credential: await (async () => {
            const raw = await rawToken(carried.as, carried.token, null);
            return carried.hashed ? await sha256Hex(raw) : raw;
          })(),
        };
  const init = {
    method: f.method,
    headers: {
      ...(authorization === undefined ? {} : { Authorization: authorization }),
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  };
  const response =
    f.account === null
      ? await SELF.fetch("https://auth" + f.path, init)
      : await stubOf(f.account).fetch("https://auth" + f.path, init);
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** Fields that hold a time: a fixture holds no time, so these compare by shape (a number or null). */
const TIMES = new Set([
  "at",
  "createdAt",
  "exhaustedAt",
  "expiresAt",
  "firstAt",
  "lastAt",
  "lastUsedAt",
  "revokedAt",
  "retiredAt",
  "reset",
  "since",
]);

/** `value` with every time field, at any depth, as its shape. */
function timeless(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(timeless);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key,
      TIMES.has(key) && typeof v === "number" ? "a time" : timeless(v),
    ]),
  );
}

/** The fields of `value` the fixture compares exactly, times as their shape. */
function matched(value: unknown, fields: readonly string[]): unknown {
  if (typeof value !== "object" || value === null) return value;
  return timeless(
    Object.fromEntries(
      fields.map((field) => [field, Reflect.get(value, field)]),
    ),
  );
}

export type { AnyFixture };
/**
 * Put `chain` (its creator first) on an agent's tree row, replacing what it had: who made it, as a
 * test needs it.
 */
async function setChain(
  agent: FixtureAccount,
  chain: readonly FixtureAccount[],
): Promise<void> {
  const ids = chain.map((a) => ACCOUNTS[a]);
  await runInDurableObject(stubOf(agent), (_instance, state) => {
    state.storage.sql
      .exec(
        "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?, ?, ?) " +
          "ON CONFLICT (accountId) DO UPDATE SET creatorId = excluded.creatorId, " +
          "chain = excluded.chain RETURNING accountId",
        ACCOUNTS[agent],
        ids[0] ?? null,
        JSON.stringify(ids),
      )
      .toArray();
  });
}

/** The fake Tenant `tenant`'s owners and members, as its whichMembers answers them. */
/** The teams (by slug) `tenant`'s Tenant answers teamsWhich with. */
async function setTeams(
  tenant: FixtureAccount,
  slugs: readonly string[],
): Promise<void> {
  await runInDurableObject(
    env.TenantDomain.getByName("t" + String(ACCOUNTS[tenant])),
    async (_instance, state) => {
      await state.storage.put("teams", [...slugs]);
    },
  );
}

async function setMembers(
  tenant: FixtureAccount,
  owners: readonly FixtureAccount[],
  members: readonly FixtureAccount[],
): Promise<void> {
  await runInDurableObject(
    env.TenantDomain.getByName("t" + String(ACCOUNTS[tenant])),
    async (_instance, state) => {
      await state.storage.put(
        "owners",
        owners.map((a) => ACCOUNTS[a]),
      );
      await state.storage.put(
        "members",
        members.map((a) => ACCOUNTS[a]),
      );
    },
  );
}

export {
  runnerSeal,
  setChain,
  setMembers,
  setTeams,
  WORLD,
  construct,
  keeps,
  makeWorld,
  matched,
  principalSeal,
  rawToken,
  resetWorld,
  send,
  sentTo,
  serviceSeal,
  storeRunner,
  stubOf,
};
