// The credential aspect beyond its fixtures (fixtures.test.ts): what verify's seal says where it's
// opened, and what rotating a token ends.
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { credentialHash } from "@githost/lib/claims-cache";
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AccountDomain } from "../../src/account/account-domain.ts";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import * as CredentialSql from "../../src/credential/credential-sql.ts";
import * as Credential from "../../src/credential/credential.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  rawToken,
  serviceSeal,
  stubOf,
} from "./replay.ts";

/** POST /verify with `credential` as the bearer, for `aud`. */
async function verify(
  credential: string,
  aud: readonly string[],
): Promise<Response> {
  return await stubOf("person").fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + credential,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud, rid: "test", meter: null }),
  });
}

async function sealOf(response: Response): Promise<string> {
  const body: unknown = await response.json<unknown>();
  const seal: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "seal")
      : undefined;
  if (typeof seal !== "string") throw new Error("no seal");
  return seal;
}

/** Open a seal as the Worker `self` would. */
async function openAt(seal: string, self: "repo" | "api") {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  return await getAuthClaims(
    new Request("https://x/", { headers: { Authorization: "Bearer " + seal } }),
    { keys, self },
  );
}

describe("verify's seal", () => {
  it("comes from a credential that a fine-grained token can't widen: it makes no token, even for its person's agent", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("agent")).status).toBe(201);
    const make = async (token: "session" | "fine-grained"): Promise<number> => {
      const response = await stubOf("agent").fetch("https://auth/tokens", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await principalSeal("person", token)),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "wide",
          full: false,
          permissions: { contents: "write" },
          repositories: "all",
          refs: null,
          paths: null,
          agentsOrg: null,
          expires: { kind: "default" },
        }),
      });
      await response.body?.cancel();
      return response.status;
    };
    expect(await make("fine-grained")).toBe(403);
    expect(await make("session")).toBe(201);
  });

  it("carries an administrator's authority only on a full credential", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const end = async (token: "full" | "fine-grained"): Promise<number> => {
      const response = await stubOf("person").fetch(
        "https://auth/credentials",
        {
          method: "DELETE",
          headers: {
            Authorization: "Bearer " + (await principalSeal("admin", token)),
          },
        },
      );
      await response.body?.cancel();
      return response.status;
    };
    expect(await end("fine-grained")).toBe(403);
    expect(await end("full")).toBe(200);
  });

  it("opens at the Worker it names, as the person, with no authority in it", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const token = await rawToken("person", "personal", "person");
    const seal = await sealOf(await verify(token, ["repo"]));
    const opened = await openAt(seal, "repo");
    expect(opened?.iss).toBe("auth");
    expect(opened?.claims).toMatchObject({
      kind: "user",
      id: ACCOUNTS.person,
      login: "mona",
      token: null,
    });
  });

  it("doesn't open at a Worker it doesn't name", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const token = await rawToken("person", "personal", "person");
    const seal = await sealOf(await verify(token, ["repo"]));
    await expect(openAt(seal, "api")).rejects.toMatchObject({ status: 401 });
  });

  it("carries a fine-grained token's limits", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const token = await rawToken("person", "fine-grained", "person");
    const opened = await openAt(
      await sealOf(await verify(token, ["repo"])),
      "repo",
    );
    expect(opened?.claims).toMatchObject({
      token: { scopes: { contents: "read" }, repos: "all" },
    });
  });
});

describe("rotating a token", () => {
  const rotate = async (tokenId: string): Promise<Response> =>
    await stubOf("person").fetch(`https://auth/tokens/${tokenId}/rotate`, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });

  it("ends a fine-grained one; the new one verifies, as narrow", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const old = await rawToken("person", "fine-grained", "person");
    const rotated = await rotate("t-fine-grained");
    expect(rotated.status).toBe(201);
    const answer = await rotated.json<Credential.TokenRotated>();
    expect(answer).toMatchObject({
      view: { full: false, permissions: { contents: "read" } },
      ended: { tokenId: "t-fine-grained", sessions: 0 },
    });
    expect((await verify(old, ["repo"])).status).toBe(401);
    expect((await verify(answer.token, ["repo"])).status).toBe(200);
  });

  it("refuses a full one, which goes on working: its person makes the next, signed in", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const old = await rawToken("person", "personal", "person");
    const refused = await rotate("t-personal");
    expect(refused.status).toBe(403);
    await refused.body?.cancel();
    expect((await verify(old, ["repo"])).status).toBe(200);
  });
});

describe("rotating an agent's full-access token", () => {
  it("is the agent's own to do", async () => {
    await makeWorld(AGENTS_FIXTURES.narrowGrant);
    await rawToken("agent", "personal", "agent");
    const rotated = await stubOf("agent").fetch(
      "https://auth/tokens/t-personal/rotate",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await principalSeal("agent", "full")),
        },
      },
    );
    expect(rotated.status).toBe(201);
    expect(await rotated.json<Credential.TokenRotated>()).toMatchObject({
      view: { full: true },
    });
  });
});

describe("making a person's full-access token", () => {
  /** POST /tokens/full at `account` with `bearer`. */
  async function makeFull(
    account: "person" | "agent",
    bearer: string,
    expires: unknown = { kind: "default" },
  ): Promise<Response> {
    return await stubOf(account).fetch("https://auth/tokens/full", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + bearer,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "record", expires }),
    });
  }
  const statusOf = async (response: Response): Promise<number> => {
    await response.body?.cancel();
    return response.status;
  };

  it("makes one on their session's own text: full, theirs, and ending", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const session = await rawToken("person", "session", "person");
    const before = Date.now();
    const response = await makeFull("person", session);
    expect(response.status).toBe(201);
    const made = await response.json<Credential.TokenCreated>();
    expect(made.view).toMatchObject({
      accountId: ACCOUNTS.person,
      name: "record",
      full: true,
    });
    expect(made.view.expiresAt).toBeGreaterThanOrEqual(
      before + Credential.DEFAULT_TOKEN_MS,
    );
    const opened = await openAt(
      await sealOf(await verify(made.token, ["repo"])),
      "repo",
    );
    expect(opened?.claims).toMatchObject({ kind: "user", token: null });
    // It always ends: never isn't a person's to choose, nor is more than a year.
    expect(
      await statusOf(await makeFull("person", session, { kind: "never" })),
    ).toBe(422);
    expect(
      await statusOf(
        await makeFull("person", session, {
          kind: "at",
          at: Date.now() + 2 * Credential.MAX_TOKEN_MS,
        }),
      ),
    ).toBe(422);
  });

  it("refuses every token, and a session a token opened", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const full = await rawToken("person", "personal", "person");
    expect(await statusOf(await makeFull("person", full))).toBe(403);
    const fine = await rawToken("person", "fine-grained", "person");
    expect(await statusOf(await makeFull("person", fine))).toBe(403);
    const signedIn = await stubOf("person").fetch("https://auth/sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + full },
    });
    const { session } = await signedIn.json<Credential.SessionOpened>();
    const refused = await makeFull("person", session);
    expect(refused.status).toBe(403);
    expect(await refused.json<unknown>()).toMatchObject({
      type: "token-session",
    });
  });

  it("refuses an agent, its token and a session that token opened", async () => {
    await makeWorld(AGENTS_FIXTURES.narrowGrant);
    const token = await rawToken("agent", "personal", "agent");
    expect(await statusOf(await makeFull("agent", token))).toBe(403);
    const session = await rawToken("agent", "session", "agent");
    expect(await statusOf(await makeFull("agent", session))).toBe(403);
    // Someone else's session is no session of this account's.
    expect(await statusOf(await makeFull("person", session))).toBe(401);
  });

  it("takes no seal, on this route or any other: not a session's, a full token's, an agent's nor a connector's", async () => {
    await makeWorld(AGENTS_FIXTURES.narrowGrant);
    const body = {
      name: "another",
      full: true,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    };
    for (const [account, seal] of [
      ["person", await principalSeal("person", "session")],
      ["person", await principalSeal("person", "full")],
      ["person", await principalSeal("person", "full", true)],
      ["agent", await principalSeal("agent", "full")],
    ] as const) {
      expect(await statusOf(await makeFull(account, seal))).toBe(401);
      const made = await stubOf(account).fetch("https://auth/tokens", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + seal,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      expect(await statusOf(made)).toBe(403);
    }
  });
});

describe("ending a person's credentials", () => {
  /** DELETE /credentials at `account`, on `as`'s session seal. */
  async function endAll(
    account: "person" | "agent",
    as: "person" | "admin" | "stranger",
  ): Promise<Response> {
    return await stubOf(account).fetch("https://auth/credentials", {
      method: "DELETE",
      headers: {
        Authorization: "Bearer " + (await principalSeal(as, "session")),
      },
    });
  }

  /** A personal token and a web session its sign-in opened, both verifying. */
  async function signedIn(): Promise<readonly [string, string]> {
    const token = await rawToken("person", "personal", "person");
    const opened = await stubOf("person").fetch("https://auth/sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
    });
    expect(opened.status).toBe(201);
    const body: unknown = await opened.json<unknown>();
    const session: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "session")
        : undefined;
    if (typeof session !== "string") throw new Error("no session");
    expect((await verify(token, ["repo"])).status).toBe(200);
    expect((await verify(session, ["auth"])).status).toBe(200);
    return [token, session];
  }

  /** The person and a site administrator (makeWorld's), a stranger and an agent. */
  async function world(): Promise<void> {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    expect((await construct("stranger")).status).toBe(201);
    expect((await construct("agent")).status).toBe(201);
  }

  it("a site administrator ends them all, and the account stays live", async () => {
    await world();
    const [token, session] = await signedIn();
    const ended = await endAll("person", "admin");
    expect(ended.status).toBe(200);
    expect(await ended.json<unknown>()).toEqual({ ended: 2 });
    expect((await verify(token, ["repo"])).status).toBe(401);
    expect((await verify(session, ["auth"])).status).toBe(401);
    const account = await stubOf("person").fetch("https://auth/", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    expect(account.status).toBe(200);
    expect(await account.json<unknown>()).toMatchObject({ revokedAt: null });
    // A repeat ends nothing more.
    expect(await (await endAll("person", "admin")).json<unknown>()).toEqual({
      ended: 0,
    });
  });

  it("the person signs out everywhere", async () => {
    await world();
    const [token] = await signedIn();
    expect((await endAll("person", "person")).status).toBe(200);
    expect((await verify(token, ["repo"])).status).toBe(401);
  });

  it("a stranger can't, and ends nothing", async () => {
    await world();
    const [token] = await signedIn();
    const refused = await endAll("person", "stranger");
    expect(refused.status).toBe(403);
    expect((await verify(token, ["repo"])).status).toBe(200);
  });

  it("an agent's end at its tokens, not here", async () => {
    await world();
    const refused = await endAll("agent", "admin");
    expect(refused.status).toBe(422);
  });
});

describe("verify through the service scope", () => {
  async function serviceVerify(
    credential: string,
    purpose: string,
    aud: readonly string[] = ["repo"],
  ) {
    return await SELF.fetch("https://auth/service/credentials/verify", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await serviceSeal("git", purpose, { anonymous: true })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        credential,
        aud,
        rid: "test",
        meter: null,
      }),
    });
  }

  it("refuses a token whose tail names an account never made as it refuses any other", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const response = await serviceVerify(
      Credential.mint("p", 987654),
      "verify",
    );
    expect(response.status).toBe(401);
    expect(await response.json<unknown>()).toEqual(Credential.BAD_CREDENTIALS);
  });

  // A-615, end to end: git caches the seal verify answers and charges each later request on it
  // through POST /service/rate/charge. auth opens that seal, so it must be addressed to auth.
  // git's verify asks for ["repo", "auth"] (apps/git/src/deps.ts); a seal for repo alone is
  // refused 401, which git reads as a credential that no longer stands. That was main at
  // 15f3a2af4: every clone failed at its second request.
  it("charges git's cached seal from a real verify, and only one addressed to auth", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const token = await rawToken("person", "personal", "person");
    const charge = async (aud: readonly string[]) => {
      const verified = await serviceVerify(token, "verify", aud);
      expect(verified.status).toBe(200);
      const { seal } = await verified.json<{ seal: string }>();
      return await SELF.fetch("https://auth/service/rate/charge", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " + (await serviceSeal("git", "rate", { on: seal })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          meter: {
            resource: "core",
            cost: 1,
            write: false,
            conditional: false,
          },
          credential: await credentialHash(token),
        }),
      });
    };
    const charged = await charge(["repo", "auth"]);
    expect(charged.status).toBe(200);
    expect(await charged.json<{ refused: unknown }>()).toMatchObject({
      refused: null,
    });
    expect((await charge(["repo"])).status).toBe(401);
  });

  // What git does when a grant is set within a minute of an agent's last request (apps/git
  // serve.ts identify): the charge says the seal is stale, not that the token is bad, through both
  // of auth's hops; a second verify gives a seal that's good, or refuses a token revoked since.
  it("says an agent's cached seal is stale, not its token bad, and a verify settles which", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    expect((await construct("agent")).status).toBe(201);
    const token = await rawToken("agent", "personal", "agent");
    const sealed = async () => {
      const verified = await serviceVerify(token, "verify", ["repo", "auth"]);
      expect(verified.status).toBe(200);
      return (await verified.json<{ seal: string }>()).seal;
    };
    const charge = async (seal: string) =>
      await SELF.fetch("https://auth/service/rate/charge", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " + (await serviceSeal("git", "rate", { on: seal })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          meter: {
            resource: "core",
            cost: 1,
            write: false,
            conditional: false,
          },
          credential: await credentialHash(token),
        }),
      });
    const bump = async () =>
      await runInDurableObject(stubOf("agent"), (_instance, state) => {
        const held = AgentsSql.selectGrant(state.storage.sql, ACCOUNTS.agent);
        AgentsSql.upsertGrant(state.storage.sql, ACCOUNTS.agent, {
          version: (held?.version ?? 0) + 1,
          grant: held?.grant ?? null,
        });
      });

    const before = await sealed();
    expect((await charge(before)).status).toBe(200);
    await bump();
    const stale = await charge(before);
    expect(stale.status).toBe(401);
    expect(await stale.json<unknown>()).toMatchObject({ type: "grant-stale" });
    const after = await sealed();
    expect((await charge(after)).status).toBe(200);

    // Revoked with the version up, as revoking an agent's token does: stale too, and verify refuses.
    await bump();
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () =>
        CredentialSql.revokeAll(state.storage.sql, ACCOUNTS.agent, Date.now()),
      );
    });
    expect((await charge(after)).status).toBe(401);
    expect(
      (await serviceVerify(token, "verify", ["repo", "auth"])).status,
    ).toBe(401);
  });

  it("takes a front's verify claim and no other purpose", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const token = await rawToken("person", "personal", "person");
    expect((await serviceVerify(token, "verify")).status).toBe(200);
    expect((await serviceVerify(token, "sign-in")).status).toBe(403);
  });
});

describe("a fine-grained token", () => {
  /** `method path` at `account`'s Account on `as`'s seal of `kind`. */
  async function asToken(
    account: "person",
    as: "person" | "admin",
    kind: "session" | "full" | "fine-grained",
    method: string,
    path: string,
    body: unknown = null,
  ): Promise<number> {
    const response = await stubOf(account).fetch("https://auth" + path, {
      method,
      headers: {
        Authorization: "Bearer " + (await principalSeal(as, kind)),
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    await response.body?.cancel();
    return response.status;
  }

  const FULL_TOKEN = {
    name: "minted",
    full: true,
    permissions: {},
    repositories: "all",
    refs: null,
    paths: null,
    agentsOrg: null,
    expires: { kind: "default" },
  };

  it("makes no token for its own account, nor rotates nor revokes one; a full one does", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    await rawToken("person", "personal", "person");
    for (const [method, path, body] of [
      ["POST", "/tokens", FULL_TOKEN],
      ["POST", "/tokens/t-personal/rotate", null],
      ["DELETE", "/tokens/t-personal", null],
    ] as const)
      expect(
        await asToken("person", "person", "fine-grained", method, path, body),
      ).toBe(403);
    // Nor does a full token make or rotate one: only the person, signed in, does.
    expect(
      await asToken("person", "person", "full", "POST", "/tokens", FULL_TOKEN),
    ).toBe(403);
    expect(
      await asToken(
        "person",
        "person",
        "full",
        "POST",
        "/tokens/t-personal/rotate",
      ),
    ).toBe(403);
    // The personal token is untouched, and the person signed in still makes a fine-grained one.
    expect(
      await asToken("person", "person", "session", "POST", "/tokens", {
        ...FULL_TOKEN,
        full: false,
      }),
    ).toBe(201);
  });

  it("says in the account's audit log who made a token, with what it reaches, and who revoked it", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    expect(
      await asToken("person", "person", "session", "POST", "/tokens", {
        ...FULL_TOKEN,
        full: false,
        permissions: { contents: "read" },
      }),
    ).toBe(201);
    const log = () =>
      runInDurableObject(stubOf("person"), (_instance, state) =>
        AuditSql.selectAfter(state.storage.sql, 0, 50).map((r) => r.entry),
      );
    const [made] = await log();
    const tokenId = String(made?.after?.["token"]);
    expect(
      await asToken(
        "person",
        "person",
        "session",
        "DELETE",
        "/tokens/" + tokenId,
      ),
    ).toBe(204);
    const entries = await log();
    expect(
      entries.map((e) => [
        e.what,
        e.by?.id,
        e.through?.kind,
        e.who?.id,
        e.on.kind,
        e.before?.["token"] ?? null,
        e.after?.["token"] ?? null,
      ]),
    ).toEqual([
      [
        "token",
        ACCOUNTS.person,
        "signed-in",
        ACCOUNTS.person,
        "account",
        null,
        tokenId,
      ],
      [
        "token",
        ACCOUNTS.person,
        "signed-in",
        ACCOUNTS.person,
        "account",
        tokenId,
        null,
      ],
    ]);
    expect([
      entries[0]?.after?.["permissions"],
      entries[0]?.after?.["full"],
    ]).toEqual([{ contents: "read" }, false]);
  });

  it("a site administrator's makes no token for another account, nor their full one; they do, signed in", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    expect(
      await asToken(
        "person",
        "admin",
        "fine-grained",
        "POST",
        "/tokens",
        FULL_TOKEN,
      ),
    ).toBe(403);
    const fine = { ...FULL_TOKEN, full: false };
    expect(
      await asToken("person", "admin", "full", "POST", "/tokens", fine),
    ).toBe(403);
    // Signed in, they make a fine-grained token, never a full one: that's the account's own.
    expect(
      await asToken(
        "person",
        "admin",
        "session",
        "POST",
        "/tokens",
        FULL_TOKEN,
      ),
    ).toBe(403);
    expect(
      await asToken("person", "admin", "session", "POST", "/tokens", fine),
    ).toBe(201);
  });

  it("lists no tokens and changes no profile; a full one does", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const profile = { bio: "Builds things" };
    expect(
      await asToken("person", "person", "fine-grained", "GET", "/tokens"),
    ).toBe(403);
    expect(
      await asToken("person", "person", "fine-grained", "PATCH", "/", profile),
    ).toBe(403);
    expect(await asToken("person", "person", "full", "GET", "/tokens")).toBe(
      200,
    );
    expect(
      await asToken("person", "person", "full", "PATCH", "/", profile),
    ).toBe(200);
  });

  it("keeps a profile's name and bio trimmed", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const response = await stubOf("person").fetch("https://auth/", {
      method: "PATCH",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: " Pia P ", bio: " builds things\n" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      name: "Pia P",
      bio: "builds things",
    });
  });

  it("keeps a token to main's limits: known permissions, 100 repositories, 20 refs and 64 relative paths, in bytes", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const mint = async (change: Record<string, unknown>): Promise<number> => {
      const response = await stubOf("person").fetch("https://auth/tokens", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await principalSeal("person", "session")),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...FULL_TOKEN, full: false, ...change }),
      });
      await response.body?.cancel();
      return response.status;
    };
    const ids = (n: number): number[] =>
      Array.from({ length: n }, (_, i) => i + 1);
    expect(await mint({ permissions: { contents: "write" } })).toBe(201);
    expect(await mint({ permissions: { everything: "write" } })).toBe(422);
    expect(await mint({ repositories: ids(100) })).toBe(201);
    expect(await mint({ repositories: ids(101) })).toBe(422);
    expect(await mint({ refs: Array(20).fill("main") })).toBe(201);
    expect(await mint({ refs: Array(21).fill("main") })).toBe(422);
    expect(await mint({ refs: ["é".repeat(129)] })).toBe(422);
    expect(await mint({ refs: ["ma\nin"] })).toBe(422);
    expect(await mint({ paths: ["docs/", "AGENTS.md"] })).toBe(201);
    for (const path of ["/docs", "docs/*", "a/../b", "a//b", "\uD800"])
      expect(await mint({ paths: [path] })).toBe(422);
    expect(await mint({ paths: [] })).toBe(422);
    expect(await mint({ paths: Array(65).fill("docs/") })).toBe(422);
    expect(await mint({ name: "n".repeat(100) })).toBe(201);
    expect(await mint({ name: "n".repeat(101) })).toBe(422);
    // When it ends: a time within a year, the default or never, and nothing else.
    const year = 366 * 24 * 3600 * 1000;
    expect(
      await mint({ expires: { kind: "at", at: Date.now() + year - 60_000 } }),
    ).toBe(201);
    expect(
      await mint({ expires: { kind: "at", at: Date.now() + year + 60_000 } }),
    ).toBe(422);
    expect(await mint({ expires: { kind: "at", at: Date.now() - 1 } })).toBe(
      422,
    );
    expect(await mint({ expires: { kind: "never" } })).toBe(201);
    expect(await mint({ expires: null })).toBe(422);
    expect(await mint({ expires: "never" })).toBe(422);
  });
});

describe("an instance_export token (program#375)", () => {
  /** POST /tokens at `account`'s Account on `as`'s seal of `kind`. */
  async function make(
    account: "person" | "admin",
    as: "person" | "admin",
    kind: "session" | "full" | "fine-grained",
    body: unknown,
  ): Promise<Response> {
    return await stubOf(account).fetch("https://auth/tokens", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await principalSeal(as, kind)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  async function status(response: Response): Promise<number> {
    await response.body?.cancel();
    return response.status;
  }

  const BACKUP = {
    name: "nightly backup",
    full: false,
    permissions: { instance_export: "read" },
    repositories: [],
    refs: null,
    paths: null,
    agentsOrg: null,
    expires: { kind: "default" },
  };

  it("a site administrator makes, signed in: it ends in 90 days by default, and its seal says what it is", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const before = Date.now();
    const made = await make("admin", "admin", "session", BACKUP);
    expect(made.status).toBe(201);
    const answer = await made.json<Credential.TokenCreated>();
    expect(answer.view).toMatchObject({
      full: false,
      permissions: { instance_export: "read" },
      repositories: [],
      madeBy: ACCOUNTS.admin,
      madeWith: "signed-in",
    });
    expect(answer.view.expiresAt).toBeGreaterThanOrEqual(
      before + 90 * 24 * 3600_000,
    );
    const verified = await stubOf("admin").fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + answer.token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["api"], rid: "test", meter: null }),
    });
    const opened = await openAt(await sealOf(verified), "api");
    expect(opened?.claims).toMatchObject({
      kind: "user",
      id: ACCOUNTS.admin,
      token: {
        scopes: { instance_export: "read" },
        repos: [],
        expiresAt: answer.view.expiresAt,
      },
      credential: { kind: "token", madeSignedIn: true },
    });
  });

  it("is sealed for api alone: another front's verify is refused, and repo won't open api's", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const made = await make("admin", "admin", "session", BACKUP);
    const { token } = await made.json<Credential.TokenCreated>();
    const asked = async (aud: readonly string[]): Promise<Response> =>
      await stubOf("admin").fetch("https://auth/verify", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ aud, rid: "test", meter: null }),
      });
    expect(await status(await asked(["mcp", "auth", "repo"]))).toBe(401);
    expect(await status(await asked(["git", "repo"]))).toBe(401);
    const seal = await sealOf(await asked(["api", "auth", "repo"]));
    expect((await openAt(seal, "api"))?.claims).toMatchObject({
      id: ACCOUNTS.admin,
    });
    await expect(openAt(seal, "repo")).rejects.toMatchObject({ status: 401 });
  });

  it("refuses anyone else: a person who isn't an administrator, an administrator on a token, or for someone else", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    expect(
      await status(await make("person", "person", "session", BACKUP)),
    ).toBe(403);
    expect(await status(await make("admin", "admin", "full", BACKUP))).toBe(
      403,
    );
    expect(
      await status(await make("admin", "admin", "fine-grained", BACKUP)),
    ).toBe(403);
    // An administrator signed in may make a fine-grained token on another account, never this one.
    expect(await status(await make("person", "admin", "session", BACKUP))).toBe(
      403,
    );
  });

  it("reads the export alone, and always ends", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    for (const wrong of [
      { ...BACKUP, expires: { kind: "never" } },
      { ...BACKUP, permissions: { instance_export: "write" } },
      { ...BACKUP, permissions: { instance_export: "read", contents: "read" } },
      { ...BACKUP, repositories: "all" },
      { ...BACKUP, repositories: [1] },
      { ...BACKUP, refs: ["main"] },
    ])
      expect(await status(await make("admin", "admin", "session", wrong))).toBe(
        422,
      );
    // A full token is made on its own route, which takes no permissions.
    expect(
      await status(
        await make("admin", "admin", "session", { ...BACKUP, full: true }),
      ),
    ).toBe(403);
  });

  it("is rotated only by its administrator, signed in", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const made = await make("admin", "admin", "session", BACKUP);
    const { view } = await made.json<Credential.TokenCreated>();
    const rotate = async (kind: "session" | "full"): Promise<number> =>
      await status(
        await stubOf("admin").fetch(
          `https://auth/tokens/${view.tokenId}/rotate`,
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + (await principalSeal("admin", kind)),
            },
          },
        ),
      );
    expect(await rotate("full")).toBe(403);
    expect(await rotate("session")).toBe(201);
  });

  it("records an export it started in its administrator's log, through it: only api, acting for them", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const made = await make("admin", "admin", "session", BACKUP);
    const { view } = await made.json<Credential.TokenCreated>();
    const record = async (
      tokenId: string,
      seal: string,
      repository: number | null,
      body: unknown = { repository },
    ): Promise<number> =>
      await status(
        await stubOf("admin").fetch(`https://auth/tokens/${tokenId}/exported`, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + seal,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );
    const forAdmin = await serviceSeal("api", "instance-export", {
      for: ACCOUNTS.admin,
    });
    expect(await record(view.tokenId, forAdmin, 501)).toBe(204);
    expect(await record(view.tokenId, forAdmin, null)).toBe(204);
    expect(await record(view.tokenId, forAdmin, 0, { project: 7 })).toBe(204);
    // One kind at a time, and an id for a Project.
    for (const body of [
      {},
      { project: null },
      { project: "7" },
      { project: 7, repository: 501 },
    ])
      expect([body, await record(view.tokenId, forAdmin, 0, body)]).toEqual([
        body,
        422,
      ]);
    // Acting for someone else, on another purpose, or a token that isn't a backup's: nothing.
    expect(
      await record(
        view.tokenId,
        await serviceSeal("api", "instance-export", { for: ACCOUNTS.person }),
        501,
      ),
    ).toBe(403);
    expect(
      await record(
        view.tokenId,
        await serviceSeal("api", "admin", { for: ACCOUNTS.admin }),
        501,
      ),
    ).toBe(403);
    expect(await record("t-nothing", forAdmin, 501)).toBe(404);
    const entries = await runInDurableObject(
      stubOf("admin"),
      (_instance, state) =>
        AuditSql.selectAfter(state.storage.sql, 0, 50).map((r) => r.entry),
    );
    const exports = entries.filter((e) => e.what === "export");
    expect(exports.map((e) => e.after)).toEqual([
      { token: view.tokenId, repository: 501 },
      { token: view.tokenId, repository: null },
      { token: view.tokenId, project: 7 },
    ]);
    for (const e of exports)
      expect(e).toMatchObject({
        by: { kind: "user", id: ACCOUNTS.admin },
        through: { kind: "token", id: view.tokenId },
        admin: true,
      });
  });
});

describe("a web session in use", () => {
  /** The session row `tokenId`'s end, read at the person's Account; `set` first moves it. */
  const endOf = async (tokenId: string, set?: number): Promise<number> =>
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      const { sql } = state.storage;
      if (set !== undefined)
        sql.exec(
          "UPDATE Token SET expiresAt = ? WHERE tokenId = ?",
          set,
          tokenId,
        );
      return sql
        .exec<{ expiresAt: number }>(
          "SELECT expiresAt FROM Token WHERE tokenId = ?",
          tokenId,
        )
        .one().expiresAt;
    });

  it("a person's own slides its end forward, once a day, and still ends when signed out", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const session = await rawToken("person", "session", "person");
    // Signed in 29 days ago: a day left.
    await endOf("t-session", Date.now() + Credential.SLIDE_MS);
    const before = Date.now();
    expect((await verify(session, ["auth"])).status).toBe(200);
    const slid = await endOf("t-session");
    expect(slid).toBeGreaterThanOrEqual(before + Credential.SESSION_MS);
    // Used again within the day: its end isn't written again.
    expect((await verify(session, ["auth"])).status).toBe(200);
    expect(await endOf("t-session")).toBe(slid);
    // Past its end, unused, it's refused.
    await endOf("t-session", Date.now() - 1);
    expect((await verify(session, ["auth"])).status).toBe(401);
  });

  it("a person's own, used every day, still ends 90 days after its sign-in", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const session = await rawToken("person", "session", "person");
    // Signed in 85 days ago, a day left: a use moves its end to sign-in + 90 days, no further.
    const signedIn = Date.now() - 85 * 24 * 3600 * 1000;
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE Token SET createdAt = ?, expiresAt = ? WHERE tokenId = 't-session'",
        signedIn,
        Date.now() + Credential.SLIDE_MS,
      );
    });
    expect((await verify(session, ["auth"])).status).toBe(200);
    expect(await endOf("t-session")).toBe(signedIn + Credential.SESSION_MAX_MS);
    // Past it, however recently used, it's refused.
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE Token SET createdAt = ?, expiresAt = ? WHERE tokenId = 't-session'",
        Date.now() - Credential.SESSION_MAX_MS,
        Date.now() - 1,
      );
    });
    expect((await verify(session, ["auth"])).status).toBe(401);
  });

  it("one a token opened ends with that token's sign-in, never slid", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const token = await rawToken("person", "personal", "person");
    const opened = await stubOf("person").fetch("https://auth/sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
    });
    expect(opened.status).toBe(201);
    const body = await opened.json<Credential.SessionOpened>();
    expect(body.slides).toBe(false);
    const tokenId = await runInDurableObject(
      stubOf("person"),
      (_instance, state) =>
        state.storage.sql
          .exec<{ tokenId: string }>(
            "SELECT tokenId FROM Token WHERE kind = 's' AND openedBy IS NOT NULL",
          )
          .one().tokenId,
    );
    const end = await endOf(tokenId, Date.now() + Credential.SLIDE_MS);
    expect((await verify(body.session, ["auth"])).status).toBe(200);
    expect(await endOf(tokenId)).toBe(end);
  });
});

describe("a token's name, on what's done with it (githost#112)", () => {
  /** POST /tokens at the person's Account, signed in, named `name`. */
  async function make(name: unknown): Promise<Response> {
    return await stubOf("person").fetch("https://auth/tokens", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name,
        full: false,
        permissions: { issues: "write" },
        repositories: "all",
        refs: null,
        paths: null,
        agentsOrg: null,
        expires: { kind: "default" },
      }),
    });
  }

  const credentialOf = async (text: string): Promise<unknown> => {
    const verified = await verify(text, ["repo", "auth"]);
    expect(verified.status).toBe(200);
    const opened = await openAt(await sealOf(verified), "repo");
    return Reflect.get(opened?.claims ?? {}, "credential");
  };

  it("rides in a person's seal as `via`, and in a session the token opened; never in one they signed in to", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const made = await make("  agent-programs ");
    expect(made.status).toBe(201);
    const { token, view } = await made.json<Credential.TokenCreated>();
    expect(view).toMatchObject({ name: "agent-programs", ownHands: false });
    expect(await credentialOf(token)).toMatchObject({
      kind: "token",
      via: "agent-programs",
    });
    // A web session a full token opened (a fine-grained one opens none) is still that token's.
    const full = await rawToken("person", "personal", "person");
    const opened = await stubOf("person").fetch("https://auth/sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + full },
    });
    expect(opened.status).toBe(201);
    const { session } = await opened.json<Credential.SessionOpened>();
    expect(await credentialOf(session)).toMatchObject({
      kind: "token",
      via: "laptop",
    });
    const signedIn = await rawToken("person", "session", "person");
    expect(await credentialOf(signedIn)).toEqual({ kind: "signed-in" });
  });

  it("stays private for a token named before names were shown, and for the one a rotation makes of it", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const made = await make("my old laptop");
    expect(made.status).toBe(201);
    const { token, view } = await made.json<Credential.TokenCreated>();
    // As the migration leaves a token already there: no app id.
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE Token SET appId = NULL WHERE tokenId = ?",
        view.tokenId,
      );
    });
    expect(await credentialOf(token)).not.toHaveProperty("via");
    const rotated = await stubOf("person").fetch(
      "https://auth/tokens/" + view.tokenId + "/rotate",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await principalSeal("person", "session")),
        },
      },
    );
    expect(rotated.status).toBe(201);
    const next = await rotated.json<Credential.TokenRotated>();
    expect(await credentialOf(next.token)).not.toHaveProperty("via");
  });

  it("is required, at most 100 characters, and never an agent's name", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    for (const name of ["", "   ", "x".repeat(101), null, "githost/lead"]) {
      const refused = await make(name);
      expect(refused.status).toBe(422);
      await refused.body?.cancel();
    }
    // Nor one that a seal would refuse, or that would turn the words beside it.
    for (const name of [
      "ci\tdeploy",
      "ci\ndeploy",
      "ci\ud800",
      "ci\u202edeploy",
      "ci\u2066x",
      "ci\u061cx",
      "ci\u200ex",
      // Ones that can't be seen: "build\u200Bbot" would read as "buildbot".
      "build\u200bbot",
      "build\u200cbot",
      "build\u200dbot",
      "build\u2060bot",
      "build\ufeffbot",
      "build\u00adbot",
    ]) {
      const refused = await make(name);
      expect(refused.status).toBe(422);
      await refused.body?.cancel();
    }
    const emoji = await make("ci 🚀 déploiement");
    expect(emoji.status).toBe(201);
    const { token } = await emoji.json<Credential.TokenCreated>();
    expect(await credentialOf(token)).toMatchObject({
      via: "ci 🚀 déploiement",
    });
    const longest = await make("x".repeat(100));
    expect(longest.status).toBe(201);
    await longest.body?.cancel();
  });

  it("answers GET /apps/:appId to api for anyone, by the token's random app id; the same 404 otherwise", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const made = await make("agent-programs");
    expect(made.status).toBe(201);
    const { token, view } = await made.json<Credential.TokenCreated>();
    expect(view).not.toHaveProperty("appId");
    const credential = await credentialOf(token);
    const viaApp: unknown = Reflect.get(credential ?? {}, "viaApp");
    if (typeof viaApp !== "number" || !Number.isSafeInteger(viaApp))
      throw new Error("no viaApp in the seal");
    const appId = viaApp;
    const ask = async (path: string, seal: string): Promise<Response> =>
      await stubOf("person").fetch("https://auth" + path, {
        headers: { Authorization: "Bearer " + seal },
      });
    const api = await serviceSeal("api", "apps", { anonymous: true });
    const read = await ask("/apps/" + String(appId), api);
    expect(read.status).toBe(200);
    expect(await read.json<unknown>()).toEqual({
      appId,
      name: "agent-programs",
    });
    const missing = await ask("/apps/" + String(appId + 1), api);
    expect(missing.status).toBe(404);
    const missingBody = await missing.text();
    for (const path of ["/apps/0" + String(appId), "/apps/x"]) {
      const refused = await ask(path, api);
      expect(refused.status).toBe(404);
      expect(await refused.text()).toBe(missingBody);
    }
    // A principal's own seal isn't how it's asked: only api, for whoever holds the slug.
    const direct = await ask(
      "/apps/" + String(appId),
      await principalSeal("person", "full"),
    );
    expect(direct.status).toBe(403);
    await direct.body?.cancel();
  });
});

describe("an account made by older code", () => {
  /**
   * Take a constructed account back to an older schema: undo migrations added since (each an ADD
   * COLUMN or a new table) and their records, as an object made before them would be.
   */
  const olderSchema = (who: "person" | "agent") =>
    runInDurableObject(stubOf(who), (instance, state) => {
      const { sql } = state.storage;
      // Older code recorded no version of today's list (lib/migrate.ts Schema), and the next
      // request comes to a new isolate that remembers nothing.
      sql.exec("DELETE FROM _schema");
      if (instance instanceof AccountDomain) instance.schema.forget();
      sql.exec("ALTER TABLE Account DROP COLUMN placeholder");
      sql.exec("ALTER TABLE OwnedAgent DROP COLUMN placeholder");
      sql.exec("DROP TABLE RemoteControl");
      sql.exec("ALTER TABLE Session DROP COLUMN remoteControlUrl");
      sql.exec("ALTER TABLE SessionPrepare DROP COLUMN byOwner");
      sql.exec(
        "DELETE FROM _migrations WHERE (aspect, version) IN " +
          "(VALUES ('account', 2), ('agents', 8), ('session', 9), ('session', 10), ('session', 11))",
      );
    });
  const migrated = (who: "person" | "agent") =>
    runInDurableObject(stubOf(who), (_instance, state) => ({
      recorded: state.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM _migrations WHERE (aspect, version) IN " +
            "(VALUES ('account', 2), ('agents', 8), ('session', 9), ('session', 10), ('session', 11))",
        )
        .one().n,
      placeholder: state.storage.sql
        .exec<{ placeholder: number }>("SELECT placeholder FROM Account")
        .one().placeholder,
    }));

  it("is brought up to this code's schema before its row is read, so its tokens still verify", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const token = await rawToken("person", "personal", "person");
    await olderSchema("person");
    const answer = await verify(token, ["repo"]);
    expect(answer.status).toBe(200);
    const opened = await openAt(await sealOf(answer), "repo");
    expect(opened?.claims).toMatchObject({ kind: "user", id: ACCOUNTS.person });
    expect(await migrated("person")).toEqual({ recorded: 5, placeholder: 0 });
  });

  it("answers its own services too, an agent's as much as a person's", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("agent")).status).toBe(201);
    await olderSchema("agent");
    const answer = await stubOf("agent").fetch("https://auth/", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    await answer.body?.cancel();
    expect(answer.status).toBe(200);
    expect(await migrated("agent")).toEqual({ recorded: 5, placeholder: 0 });
    // Its sessions read after the upgrade, every column there (session/10's remoteControlUrl too).
    const listed = await stubOf("agent").fetch("https://auth/session/list", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect(await listed.json()).toMatchObject({ sessions: [] });
  });
});
