// Replaying contract fixtures against the Account Domain in workerd: each fixture's caller becomes
// the credential it stands for, signed with this run's keys (vitest.config.ts provides the rings),
// and its world is made first through auth's own construction route.
//
// The world: the Account a fixture calls exists, and so does every account its caller is or acts
// for (an administrator's check reads the caller's own Account), unless the fixture constructs it
// (201) or shows it was never made (404); and `admin` exists as a site administrator.
import type { Principal } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { env, runInDurableObject } from "cloudflare:test";
import { inject } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as CredentialSql from "../../src/credential/credential-sql.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
  type Caller,
  type Fixture,
  type Token as FixtureToken,
} from "../fixtures/fixture.ts";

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
    };
  }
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
    login: "mona/helper",
    type: "Bot",
    name: "helper",
    ownerId: ACCOUNTS.person,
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
  iss: "auth" | "api" | "web" | "mcp" | "git" | "repo",
  purpose: string,
  acting: { readonly for: number } | { readonly anonymous: true },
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
): Promise<string> {
  const def = WORLD[as];
  const sub: Principal = {
    kind: def.type === "Bot" ? "agent" : "user",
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
          }
        : null,
    session: null,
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
      expiresAt: kind === "s" ? now + Credential.SESSION_MS : null,
      openedBy: null,
      createdAt: now,
    });
    if (shape.revoked)
      CredentialSql.revoke(
        state.storage.sql,
        { accountId, tokenId: shape.tokenId },
        now,
      );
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
      throw new Error("not replayed yet: a runner credential");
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
          caller.iss === "engine" ? "repo" : caller.iss,
          caller.purpose,
          caller.for === null
            ? { anonymous: true }
            : { for: ACCOUNTS[caller.for] },
        ))
      );
    case "raw":
      return "Bearer " + (await rawToken(caller.as, caller.token, called));
    case "runner":
      throw new Error("not replayed yet: a runner caller");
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
async function resetWorld(): Promise<void> {
  for (const id of Object.values(ACCOUNTS)) {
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
    ])
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.deleteAll();
      });
  }
}

/** Make the world a fixture runs in, from nothing. */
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
  if (f.account !== null && unmade) accounts.delete(f.account);
  accounts.delete("admin");
  for (const account of accounts) {
    const made = await construct(account);
    if (made.status !== 201)
      throw new Error(account + ": " + (await made.text()));
  }
  // A token a fixture's path names exists in the account it calls.
  const named = /^\/tokens\/([^/]+)/.exec(f.path)?.[1];
  if (named !== undefined && f.account !== null)
    await storeToken(f.account, "p", {
      full: true,
      revoked: false,
      tokenId: named,
    });
}

/** Send a fixture's request to the Account it calls; the response's status and JSON body. */
async function send(
  f: AnyFixture,
): Promise<{ readonly status: number; readonly body: unknown }> {
  if (f.account === null) throw new Error(f.name + ": a service route");
  const authorization = await authorizationOf(f.caller, f.account);
  const response = await stubOf(f.account).fetch("https://auth" + f.path, {
    method: f.method,
    headers: {
      ...(authorization === undefined ? {} : { Authorization: authorization }),
      ...(f.body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(f.body === null ? {} : { body: JSON.stringify(f.body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** Fields that hold a time: a fixture holds no time, so these compare by shape (a number or null). */
const TIMES = new Set([
  "createdAt",
  "expiresAt",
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
export {
  WORLD,
  makeWorld,
  matched,
  principalSeal,
  rawToken,
  resetWorld,
  send,
  stubOf,
};
