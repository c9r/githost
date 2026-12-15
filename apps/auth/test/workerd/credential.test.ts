// The credential aspect beyond its fixtures (fixtures.test.ts): what verify's seal says where it's
// opened, and what rotating a token ends.
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import * as Credential from "../../src/credential/credential.ts";
import {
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

describe("verify through the service scope", () => {
  async function serviceVerify(credential: string, purpose: string) {
    return await SELF.fetch("https://auth/service/credentials/verify", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await serviceSeal("git", purpose, { anonymous: true })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        credential,
        aud: ["repo"],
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

  it("takes a front's verify claim and no other purpose", async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    const token = await rawToken("person", "personal", "person");
    expect((await serviceVerify(token, "verify")).status).toBe(200);
    expect((await serviceVerify(token, "sign-in")).status).toBe(403);
  });
});
