// The Account Domain, step 1 (program notebooks/account-domain.md): the construction gate, the
// account's own routes, tokens and verify, the rate limit, and token retention, on real objects.
// Seals here come from the claims shim until plat-record's module lands on this branch.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../src/account/account";
import type { Claims } from "../src/account/claims-shim";
import { mintClaims } from "../src/account/claims-shim";
import * as CredentialOps from "../src/credential/credential-ops";
import * as CredentialSql from "../src/credential/credential-sql";
import type { AccountDomain } from "../src/account/account-domain";
import * as AccountActor from "../src/account/account-actor";
import * as QueueOps from "../src/queue/queue-ops";

let next = 1_000;
/** A fresh account id, never constructed. */
const freshId = (): number => ++next;
const stub = (accountId: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId }));

const gateway = (purpose: string, forId: number | null = null): Claims => ({
  kind: "service",
  from: "gateway",
  purpose,
  for: forId,
});
const person = (id: number, siteAdmin = false): Claims => ({
  kind: "user",
  id,
  login: "p" + String(id),
  siteAdmin,
  owner: null,
  chain: [],
  token: null,
});

async function seal(claims: Claims, accountId: number): Promise<string> {
  return await mintClaims(env, {
    sub: claims,
    aud: [Account.objectName({ accountId })],
    rid: "test",
  });
}

async function call(
  accountId: number,
  method: string,
  path: string,
  o: { bearer?: string; body?: unknown } = {},
): Promise<Response> {
  return await stub(accountId).fetch("https://account.local" + path, {
    method,
    headers: {
      ...(o.bearer === undefined
        ? {}
        : { Authorization: "Bearer " + o.bearer }),
      "Content-Type": "application/json",
    },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  });
}

async function create(
  accountId: number,
  def: Partial<Account.Def> = {},
): Promise<Account.Val> {
  const res = await call(accountId, "POST", "/", {
    bearer: await seal(gateway("create"), accountId),
    body: { accountId, login: "u" + String(accountId), type: "User", ...def },
  });
  expect(res.status).toBe(201);
  return await res.json();
}

/** The tables an object holds (none for one never constructed). */
const tablesOf = (accountId: number) =>
  runInDurableObject(stub(accountId), (_o, state) =>
    state.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
      )
      .toArray()
      .map((r) => r.name),
  );

/** A personal token for `accountId`, made by the account itself. */
async function personalToken(
  accountId: number,
  body: Record<string, unknown> = { full: true },
): Promise<string> {
  const res = await call(accountId, "POST", "/tokens", {
    bearer: await seal(person(accountId), accountId),
    body,
  });
  expect(res.status).toBe(201);
  const out: { token: string } = await res.json();
  return out.token;
}

const verifyBody = (accountId: number, meter: unknown = null) => ({
  aud: [Account.objectName({ accountId })],
  rid: "r1",
  meter,
});

describe("the construction gate", () => {
  it("answers 404 on every route of an object never constructed, and writes nothing", async () => {
    const id = freshId();
    for (const [method, path] of [
      ["GET", "/"],
      ["PATCH", "/"],
      ["POST", "/verify"],
      ["POST", "/sessions"],
      ["GET", "/tokens"],
      ["POST", "/tokens"],
      ["PUT", "/rate"],
    ] as const)
      expect(
        (await call(id, method, path, method === "GET" ? {} : { body: {} }))
          .status,
      ).toBe(404);
    expect(await tablesOf(id)).toEqual([]);
  });

  it("a forged token's id reaches only that 404: no tables, no rows", async () => {
    const id = freshId();
    const forged = "ghp_" + "A".repeat(43) + ".1." + String(id);
    const res = await call(id, "POST", "/verify", {
      bearer: forged,
      body: verifyBody(id),
    });
    expect(res.status).toBe(404);
    expect(await tablesOf(id)).toEqual([]);
  });

  it("constructs only for the gateway's create seal, under the object's own id, once", async () => {
    const id = freshId();
    const body = { accountId: id, login: "u" + String(id), type: "User" };
    expect((await call(id, "POST", "/", { body })).status).toBe(401);
    expect(
      (
        await call(id, "POST", "/", {
          bearer: await seal(person(id), id),
          body,
        })
      ).status,
    ).toBe(403);
    // A body naming another id can't construct this object as that account.
    expect(
      (
        await call(id, "POST", "/", {
          bearer: await seal(gateway("create"), id),
          body: { ...body, accountId: id + 1 },
        })
      ).status,
    ).toBe(422);
    expect(await tablesOf(id)).toEqual([]);
    await create(id);
    expect(
      (
        await call(id, "POST", "/", {
          bearer: await seal(gateway("create"), id),
          body,
        })
      ).status,
    ).toBe(409);
  });

  it("refuses an agent without its owner's id (no login fallback)", async () => {
    const id = freshId();
    const res = await call(id, "POST", "/", {
      bearer: await seal(gateway("create"), id),
      body: { accountId: id, login: "bot" + String(id), type: "Bot" },
    });
    expect(res.status).toBe(422);
    expect(await tablesOf(id)).toEqual([]);
  });

  it("refuses a seal minted for another account (aud), never serving it", async () => {
    const a = freshId();
    const b = freshId();
    await create(a);
    await create(b);
    const forB = await seal(person(b), b);
    expect((await call(a, "GET", "/", { bearer: forB })).status).toBe(401);
    expect((await call(a, "GET", "/tokens", { bearer: forB })).status).toBe(
      401,
    );
  });
});

describe("the account", () => {
  it("shows public fields to anyone and everything to itself", async () => {
    const id = freshId();
    await create(id, { name: "Ada" });
    const anon: Record<string, unknown> = await (
      await call(id, "GET", "/")
    ).json();
    expect(anon["login"]).toBe("u" + String(id));
    expect(anon).not.toHaveProperty("siteAdmin");
    const self: Record<string, unknown> = await (
      await call(id, "GET", "/", { bearer: await seal(person(id), id) })
    ).json();
    expect(self["siteAdmin"]).toBe(false);
  });

  it("lets only the account itself change its profile", async () => {
    const id = freshId();
    const other = freshId();
    await create(id);
    expect(
      (
        await call(id, "PATCH", "/", {
          bearer: await seal(person(other), id),
          body: { bio: "x" },
        })
      ).status,
    ).toBe(403);
    const res = await call(id, "PATCH", "/", {
      bearer: await seal(person(id), id),
      body: { bio: "hello" },
    });
    expect(res.status).toBe(200);
    expect((await res.json<Account.Val>()).bio).toBe("hello");
  });
});

describe("tokens and verify", () => {
  it("verifies its own token and mints a seal naming the account; anything else is one 401", async () => {
    const id = freshId();
    await create(id);
    const token = await personalToken(id);
    expect(token).toMatch(
      new RegExp("^ghp_[A-Za-z0-9_-]{43}\\.1\\." + String(id) + "$"),
    );
    const res = await call(id, "POST", "/verify", {
      bearer: token,
      body: verifyBody(id),
    });
    expect(res.status).toBe(200);
    const verified: CredentialOps.Verified = await res.json();
    expect(verified.account.accountId).toBe(id);
    expect(verified.seal).toEqual(expect.any(String));
    // A seal on the exchange route, a mangled token, a login-tailed one: the same 401.
    const bad = [
      await seal(person(id), id),
      token.slice(0, -1) + String((id % 10) ^ 1),
      "ghp_" + "B".repeat(43) + "u" + String(id),
      token.replace("ghp_", "ghp_X").slice(0, token.length),
    ];
    for (const b of bad) {
      const r = await call(id, "POST", "/verify", {
        bearer: b,
        body: verifyBody(id),
      });
      expect([401, 404]).toContain(r.status);
      if (r.status === 401)
        expect((await r.json<{ type: string }>()).type).toBe("bad_credentials");
    }
  });

  it("refuses an aud that isn't 1-5 object names", async () => {
    const id = freshId();
    await create(id);
    const token = await personalToken(id);
    for (const aud of [
      [],
      ["*"],
      ["a1", "a2", "a3", "a4", "a5", "a6"],
      ["x9"],
    ]) {
      const r = await call(id, "POST", "/verify", {
        bearer: token,
        body: { aud, rid: "r", meter: null },
      });
      expect(r.status).toBe(400);
    }
  });

  it("a revoked token no longer verifies", async () => {
    const id = freshId();
    await create(id);
    const token = await personalToken(id);
    const list: { tokens: { tokenId: string }[] } = await (
      await call(id, "GET", "/tokens", { bearer: await seal(person(id), id) })
    ).json();
    const tokenId = list.tokens[0]?.tokenId ?? "";
    expect(
      (
        await call(id, "DELETE", "/tokens/" + tokenId, {
          bearer: await seal(person(id), id),
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await call(id, "POST", "/verify", {
          bearer: token,
          body: verifyBody(id),
        })
      ).status,
    ).toBe(401);
  });

  it("only itself, its person owner or a site administrator lists or makes its tokens", async () => {
    const owner = freshId();
    const agent = freshId();
    await create(owner);
    await create(agent, {
      type: "Bot",
      ownerId: owner,
      login: "bot" + String(agent),
    });
    const stranger = freshId();
    expect(
      (
        await call(agent, "GET", "/tokens", {
          bearer: await seal(person(stranger), agent),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(agent, "GET", "/tokens", {
          bearer: await seal(person(owner), agent),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(agent, "GET", "/tokens", {
          bearer: await seal(person(stranger, true), agent),
        })
      ).status,
    ).toBe(200);
  });

  it("a site administrator's seal says so only for a full token or a session", async () => {
    const id = freshId();
    await create(id);
    await runInDurableObject(stub(id), (o: AccountDomain) => {
      const c = o.context;
      if (c === undefined) throw new Error("not constructed");
      c.entity = { ...c.entity, siteAdmin: true };
      c.sql.exec("UPDATE Account SET siteAdmin = 1");
    });
    const full = await personalToken(id, { full: true });
    const scoped = await personalToken(id, {
      full: false,
      permissions: { contents: "read" },
      repositories: [7],
    });
    const sub = async (token: string): Promise<Claims> => {
      const v: CredentialOps.Verified = await (
        await call(id, "POST", "/verify", {
          bearer: token,
          body: verifyBody(id),
        })
      ).json();
      const s = v.seal ?? "";
      return (JSON.parse(atob(s.slice(3))) as { sub: Claims }).sub;
    };
    const f = await sub(full);
    const s = await sub(scoped);
    expect(f.kind === "user" && f.siteAdmin).toBe(true);
    expect(s.kind === "user" && s.siteAdmin).toBe(false);
    expect(s.kind === "user" ? s.token : null).toEqual({
      id: s.kind === "user" ? (s.token?.id ?? "") : "",
      scopes: { contents: "read" },
      repos: [7],
      refs: null,
      paths: null,
    });
  });

  it("signs in with a full token to a web session, and the session ends with its own token", async () => {
    const id = freshId();
    await create(id);
    const token = await personalToken(id);
    const res = await call(id, "POST", "/sessions", { bearer: token });
    expect(res.status).toBe(201);
    const { session }: { session: string } = await res.json();
    expect(session).toMatch(/^gho_/);
    expect(
      (
        await call(id, "POST", "/verify", {
          bearer: session,
          body: verifyBody(id),
        })
      ).status,
    ).toBe(200);
    expect(
      (await call(id, "DELETE", "/sessions/current", { bearer: session }))
        .status,
    ).toBe(204);
    expect(
      (
        await call(id, "POST", "/verify", {
          bearer: session,
          body: verifyBody(id),
        })
      ).status,
    ).toBe(401);
  });
});

describe("the rate limit", () => {
  it("charges verify's meter and refuses past a cap, with no seal and nothing counted", async () => {
    const owner = freshId();
    const agent = freshId();
    await create(owner);
    await create(agent, {
      type: "Bot",
      ownerId: owner,
      login: "bot" + String(agent),
    });
    expect(
      (
        await call(agent, "PUT", "/rate", {
          bearer: await seal(person(owner), agent),
          body: { rate_limit: { core: 2 } },
        })
      ).status,
    ).toBe(200);
    const issue = await call(agent, "POST", "/tokens", {
      bearer: await seal(gateway("issue"), agent),
      body: { full: true },
    });
    expect(issue.status).toBe(201);
    const { token }: { token: string } = await issue.json();
    const meter = {
      resource: "core",
      cost: 1,
      write: false,
      conditional: false,
    };
    const verify = async () =>
      await (
        await call(agent, "POST", "/verify", {
          bearer: token,
          body: verifyBody(agent, meter),
        })
      ).json<CredentialOps.Verified>();
    expect((await verify()).rate?.core.remaining).toBe(1);
    expect((await verify()).rate?.core.remaining).toBe(0);
    const refused = await verify();
    expect(refused.seal).toBeNull();
    expect(refused.rate?.refused).toBe("primary");
    expect(refused.rate?.core.used).toBe(2);
  });

  it("lets an owner cap only core and graphql, up to the defaults", async () => {
    const owner = freshId();
    const agent = freshId();
    await create(owner);
    await create(agent, {
      type: "Bot",
      ownerId: owner,
      login: "bot" + String(agent),
    });
    const put = async (rate_limit: unknown) =>
      (
        await call(agent, "PUT", "/rate", {
          bearer: await seal(person(owner), agent),
          body: { rate_limit },
        })
      ).status;
    expect(await put({ writes_per_minute: 5 })).toBe(422);
    expect(await put({ core: 999_999 })).toBe(422);
    expect(await put(null)).toBe(200);
  });
});

describe("token retention", () => {
  it("clears its mark before work, deletes tokens ended 90 days ago, and a stale message does nothing", async () => {
    const id = freshId();
    await create(id);
    await personalToken(id);
    await runInDurableObject(stub(id), async (o: AccountDomain) => {
      const context = o.context;
      if (context === undefined) throw new Error("not constructed");
      const access: Account.ContextAccess = { context, claims: undefined };
      const long = Date.now() - CredentialSql.ENDED_TOKEN_KEEP_MS - 1000;
      context.sql.exec("UPDATE Token SET revokedAt = ?", long);
      CredentialOps.scheduleRetentionAfterChange(access);
      const mark = CredentialSql.selectRetention(context.sql, id);
      expect(mark?.dueAt).toBe(long + CredentialSql.ENDED_TOKEN_KEEP_MS);
      // A stale generation changes nothing.
      CredentialOps.retain(access, (mark?.generation ?? 0) + 7, Date.now());
      expect(CredentialSql.selectRetention(context.sql, id)).toEqual(mark);
      const drained = await QueueOps.drain(context, {
        entity: context.selfName,
        policies: AccountActor.policies,
        receive: (a, m) =>
          AccountActor.receive({ context: a.context, claims: undefined }, m),
      });
      expect(drained.done).toBe(1);
      expect(CredentialSql.list(context.sql, id, Date.now()).tokens).toEqual(
        [],
      );
      expect(CredentialSql.selectRetention(context.sql, id)).toBeUndefined();
    });
  });
});
