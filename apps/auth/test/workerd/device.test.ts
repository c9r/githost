// gh's device flow, end to end in workerd: a client asks for a code (the public POST
// /login/device/code), polls for it (POST /login/oauth/access_token) and is told to wait, then to
// slow down; the person reads the request back and answers it on their own signed-in session
// (Account's POST /device/*, as web's /login/device form calls it); the client's next poll takes
// the token once, and the token verifies as the person's own fine-grained one. A denial is told to
// the client once; a token, or a session a token opened, can't approve; a code that isn't live is
// only "no such code".
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import type * as Credential from "../../src/credential/credential.ts";
import { makeWorld, principalSeal, rawToken, stubOf } from "./replay.ts";

const ORIGIN = "http://127.0.0.1:8787";
const GH = "178c6fc778ccc68e1d6a";
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const field = (body: unknown, key: string): unknown =>
  typeof body === "object" && body !== null
    ? Reflect.get(body, key)
    : undefined;
const text = (body: unknown, key: string): string => {
  const v = field(body, key);
  if (typeof v !== "string") throw new Error(key + " isn't text");
  return v;
};

/** A public form POST, as gh sends it. */
async function post(
  path: string,
  fields: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const response = await SELF.fetch(ORIGIN + path, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "GitHub CLI 2.83.0",
      "CF-Connecting-IP": "203.0.113.9",
    },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: response.status, body: await response.json<unknown>() };
}

const ask = async (): Promise<{ deviceCode: string; userCode: string }> => {
  const { status, body } = await post("/login/device/code", {
    client_id: GH,
    scope: "repo read:org gist",
  });
  expect(status).toBe(200);
  expect(body).toMatchObject({
    verification_uri: ORIGIN + "/login/device",
    expires_in: 900,
    interval: 5,
  });
  return {
    deviceCode: text(body, "device_code"),
    userCode: text(body, "user_code"),
  };
};
const poll = async (deviceCode: string) =>
  await post("/login/oauth/access_token", {
    client_id: GH,
    device_code: deviceCode,
    grant_type: GRANT,
  });

/** Account's POST /device/<what> on `bearer`. */
async function answer(
  what: "look" | "approve" | "deny",
  bearer: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf("person").fetch("https://auth/device/" + what, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + bearer,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json<unknown>() };
}

describe("gh's device flow", () => {
  let session = "";
  beforeEach(async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    session = await rawToken("person", "session", "person");
  });

  it("gives an approved code's token to the client's poll, once", async () => {
    const { deviceCode, userCode } = await ask();
    expect(userCode).toMatch(/^[B-DF-HJ-NP-TV-XZ]{4}-[B-DF-HJ-NP-TV-XZ]{4}$/);
    expect((await poll(deviceCode)).body).toMatchObject({
      error: "authorization_pending",
    });
    // Polled before its interval: told to slow down, and by how much.
    expect((await poll(deviceCode)).body).toMatchObject({
      error: "slow_down",
      interval: 10,
    });

    // The person reads it back, typed as they like.
    const looked = await answer("look", session, {
      code: userCode.toLowerCase().replace("-", " "),
    });
    expect(looked.status).toBe(200);
    expect(looked.body).toMatchObject({
      code: userCode,
      says: "GitHub CLI",
      clientId: GH,
      ip: "203.0.113.9",
      agent: "GitHub CLI 2.83.0",
    });

    const approved = await answer("approve", session, {
      code: userCode,
      repositories: "all",
    });
    expect(approved.status).toBe(200);
    // The token row is the lasting record of what was approved (kept 90 days past its end): its
    // name says when, and where it was asked from.
    expect(text(approved.body, "tokenName")).toMatch(
      /^gh, approved \d{4}-\d{2}-\d{2}, asked from 203\.0\.113\.9$/,
    );

    const taken = await poll(deviceCode);
    expect(taken.status).toBe(200);
    expect(taken.body).toMatchObject({
      token_type: "bearer",
      scope: "repo,read:org,workflow",
    });
    const token = text(taken.body, "access_token");
    // Taken once: the next poll finds no code.
    expect((await poll(deviceCode)).body).toMatchObject({
      error: "expired_token",
    });

    // It's the person's own fine-grained token, listed with the rest, and ending in 90 days.
    const listed = await stubOf("person").fetch("https://auth/tokens", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    expect(listed.status).toBe(200);
    const { tokens: views } = await listed.json<Credential.TokenList>();
    const view = views.find((v) => v.name === text(approved.body, "tokenName"));
    expect(view).toMatchObject({
      accountId: ACCOUNTS.person,
      full: false,
      repositories: "all",
      // The person's own hands: what they do with gh reads as theirs alone (githost#112).
      ownHands: true,
    });
    // What gh's scopes ask for, as githost's permissions: workflows included, never administration.
    const permissions: unknown = view?.permissions;
    expect(permissions).toMatchObject({
      contents: "write",
      workflows: "write",
      secrets: "write",
    });
    expect(permissions).not.toHaveProperty("administration");
    const verified = await stubOf("person").fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
    });
    expect(verified.status).toBe(200);
    const { seal } = await verified.json<{ seal: string }>();
    const opened = await getAuthClaims(
      new Request("https://x/", {
        headers: { Authorization: "Bearer " + seal },
      }),
      {
        keys: await importIssuerKeys(
          env.PRINCIPAL_PUBLIC_KEYS,
          env.SERVICE_PUBLIC_KEYS,
        ),
        self: "repo",
      },
    );
    expect(opened?.claims).toMatchObject({
      kind: "user",
      credential: { kind: "token" },
    });
    expect(opened?.claims).not.toHaveProperty("credential.via");
  });

  it("tells the client a denial once, and takes no answer twice", async () => {
    const { deviceCode, userCode } = await ask();
    expect((await answer("deny", session, { code: userCode })).status).toBe(
      200,
    );
    // Answered: no longer pending, so it reads as no code at all.
    expect(
      (
        await answer("approve", session, {
          code: userCode,
          repositories: "all",
        })
      ).status,
    ).toBe(404);
    expect((await poll(deviceCode)).body).toMatchObject({
      error: "access_denied",
    });
    expect((await poll(deviceCode)).body).toMatchObject({
      error: "expired_token",
    });
  });

  it("answers a wrong code, or a wrong secret, with nothing that says which codes exist", async () => {
    const { deviceCode, userCode } = await ask();
    const wrong = await answer("look", session, { code: "BBBB-BBBB" });
    expect(wrong).toEqual({
      status: 404,
      body: expect.objectContaining({ message: "No such code" }) as unknown,
    });
    const [code = ""] = deviceCode.split(".");
    expect((await poll(code + ".not-the-secret")).body).toMatchObject({
      error: "incorrect_device_code",
    });
    expect((await poll("nothing")).body).toMatchObject({
      error: "incorrect_device_code",
    });
    // The right one still works after them.
    expect((await answer("look", session, { code: userCode })).status).toBe(
      200,
    );
  });

  it("takes an approval only from a session the person signed in to themselves", async () => {
    const { deviceCode, userCode } = await ask();
    const full = await rawToken("person", "personal", "person");
    expect(
      (await answer("approve", full, { code: userCode, repositories: "all" }))
        .status,
    ).toBe(403);
    const opened = await stubOf("person").fetch("https://auth/sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + full },
    });
    const { session: byToken } = await opened.json<Credential.SessionOpened>();
    expect(
      (
        await answer("approve", byToken, {
          code: userCode,
          repositories: "all",
        })
      ).status,
    ).toBe(403);
    // Still pending: the person can approve it themselves.
    expect((await poll(deviceCode)).body).toMatchObject({
      error: "authorization_pending",
    });
  });

  it("refuses a grant type it doesn't know, and a code request with no client", async () => {
    expect(
      (
        await post("/login/oauth/access_token", {
          grant_type: "authorization_code",
          code: "x",
        })
      ).body,
    ).toMatchObject({ error: "unsupported_grant_type" });
    const none = await post("/login/device/code", { scope: "repo" });
    expect(none.status).toBe(400);
    expect(none.body).toMatchObject({ error: "invalid_request" });
  });

  it("sweeps expired grants", async () => {
    await ask();
    const before = await env.signin
      .prepare("SELECT COUNT(*) AS n FROM device_grants")
      .first<{ n: number }>();
    expect(before?.n).toBe(1);
    await env.signin.prepare("UPDATE device_grants SET expires_at = 0").run();
    await ask();
    const after = await env.signin
      .prepare("SELECT COUNT(*) AS n FROM device_grants")
      .first<{ n: number }>();
    expect(after?.n).toBe(1);
  });
});
