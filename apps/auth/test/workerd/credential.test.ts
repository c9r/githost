// The credential aspect beyond its fixtures (fixtures.test.ts): what verify's seal says where it's
// opened, and what rotating a token ends.
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { credentialHash } from "@githost/lib/claims-cache";
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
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
  it("ends it and the sessions its sign-in opened; the new one verifies", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const old = await rawToken("person", "personal", "person");
    const signedIn = await stubOf("person").fetch("https://auth/sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + old },
    });
    expect(signedIn.status).toBe(201);
    const opened: unknown = await signedIn.json<unknown>();
    const session: unknown =
      typeof opened === "object" && opened !== null
        ? Reflect.get(opened, "session")
        : undefined;
    if (typeof session !== "string") throw new Error("no session");
    expect((await verify(session, ["auth"])).status).toBe(200);

    const rotated = await stubOf("person").fetch(
      "https://auth/tokens/t-personal/rotate",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await principalSeal("person", "session")),
        },
      },
    );
    expect(rotated.status).toBe(201);
    const answer: unknown = await rotated.json<unknown>();
    expect(answer).toMatchObject({
      ended: { tokenId: "t-personal", sessions: 1 },
    });
    const fresh: unknown =
      typeof answer === "object" && answer !== null
        ? Reflect.get(answer, "token")
        : undefined;
    if (typeof fresh !== "string") throw new Error("no token");

    expect((await verify(old, ["repo"])).status).toBe(401);
    expect((await verify(session, ["auth"])).status).toBe(401);
    expect((await verify(fresh, ["repo"])).status).toBe(200);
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
    kind: "full" | "fine-grained",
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
    // The personal token is untouched, and a full credential still makes one.
    expect(
      await asToken("person", "person", "full", "POST", "/tokens", FULL_TOKEN),
    ).toBe(201);
  });

  it("a site administrator's makes no token for another account; their full one does", async () => {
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
    // Their full one makes a fine-grained token, never a full one: that's the account's own.
    expect(
      await asToken("person", "admin", "full", "POST", "/tokens", FULL_TOKEN),
    ).toBe(403);
    expect(
      await asToken("person", "admin", "full", "POST", "/tokens", {
        ...FULL_TOKEN,
        full: false,
      }),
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

  it("keeps a token to main's limits: known permissions, 100 repositories, 20 refs and 64 relative paths, in bytes", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const mint = async (change: Record<string, unknown>): Promise<number> => {
      const response = await stubOf("person").fetch("https://auth/tokens", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await principalSeal("person", "full")),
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
    expect(await mint({ name: "n".repeat(200) })).toBe(201);
    expect(await mint({ name: "n".repeat(201) })).toBe(422);
    // When it ends: a time within a year, the default, never only for an agent's (a person's
    // always ends), and nothing else.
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
    expect(await mint({ expires: { kind: "never" } })).toBe(422);
    expect(await mint({ expires: null })).toBe(422);
    expect(await mint({ expires: "never" })).toBe(422);
  });
});
