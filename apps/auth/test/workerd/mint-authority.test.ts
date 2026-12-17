// Who makes a person's full-access token: the person, in a session they signed in to, on that
// session's own text (POST /tokens/full). Every credential here goes through the real sign-in and
// the real POST /verify, and tries the seal it got too, not a seal a fixture made up (rev-authority).
import { describe, expect, it } from "vitest";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, rawToken, serviceSeal, stubOf } from "./replay.ts";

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

const MADE = { name: "minted", expires: { kind: "default" } };

async function post(
  path: string,
  bearer: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await stubOf("person").fetch("https://auth" + path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + bearer,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json<Record<string, unknown>>() };
}

/** The seal a front acts on for `credential`. */
async function sealFor(credential: string): Promise<string> {
  const { status, body } = await post("/verify", credential, {
    aud: ["api", "auth", "repo"],
    rid: "test",
    meter: null,
  });
  expect(status).toBe(200);
  return String(body["seal"]);
}

const world = (): Promise<void> =>
  makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);

/** A session opened by signing in with an identity provider. */
async function signedIn(): Promise<string> {
  const { status, body } = await post(
    "/sessions/oidc",
    await serviceSeal("auth", "sign-in", { for: ACCOUNTS.person }),
    {},
  );
  expect(status).toBe(201);
  return String(body["session"]);
}

describe("a person's full-access token", () => {
  it("is made from a session they signed in to, on its own text and not on its seal", async () => {
    await world();
    const session = await signedIn();
    expect((await post("/tokens/full", session, MADE)).status).toBe(201);
    const seal = await sealFor(session);
    expect((await post("/tokens/full", seal, MADE)).status).toBe(401);
    expect((await post("/tokens", seal, FULL)).status).toBe(403);
  });

  it("is never made by a full-access token, which would outlive its revocation", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    expect((await post("/tokens/full", token, MADE)).status).toBe(403);
    const seal = await sealFor(token);
    expect((await post("/tokens", seal, FULL)).status).toBe(403);
  });

  it("is never rotated, whoever asks: it would outlive its expiry", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    for (const asker of [token, await signedIn()])
      expect(
        (await post("/tokens/t-personal/rotate", await sealFor(asker), {}))
          .status,
      ).toBe(403);
  });

  it("is never made from a session a token opened", async () => {
    await world();
    const token = await rawToken("person", "personal", "person");
    const opened = await post("/sessions", token, {});
    expect(opened.status).toBe(201);
    const session = String(opened.body["session"]);
    expect((await post("/tokens/full", session, MADE)).status).toBe(403);
    const seal = await sealFor(session);
    expect((await post("/tokens", seal, FULL)).status).toBe(403);
  });
});
