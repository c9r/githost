// The OAuth authorization server for mcp, end to end in workerd: a client (its metadata document a
// fake, test/fake-client.ts) asks to connect, the person consents through web's service routes, the
// client exchanges its code with PKCE, its access token verifies as a connector for mcp only, refresh
// tokens rotate with one grace retry, a replayed code or refresh token revokes the grant, and Settings
// → Connections lists and ends it.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import type { AccountDomain } from "../../src/account/account-domain.ts";
import { endAccount } from "../../src/account/account-ops.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import { s256 } from "../../src/connector/connector-ops.ts";
import { CLIENT_ID, CLIENT_REDIRECT, LYING_CLIENT_ID } from "../fake-client.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SERVICE_FIXTURES } from "../fixtures/service.ts";
import { makeWorld, send, type AnyFixture } from "./replay.ts";

const ORIGIN = "http://127.0.0.1:8787";
const RESOURCE = ORIGIN + "/mcp";
const VERIFIER =
  "a-pkce-verifier-of-at-least-forty-three-characters-0123456789";

/** A call to one of web's service routes, as the person. */
function asPerson(
  method: "GET" | "POST" | "DELETE",
  path: string,
  purpose: "consent" | "connections",
  body: unknown,
): AnyFixture {
  return {
    name: method + " " + path,
    method,
    route: path,
    path,
    account: null,
    caller: { kind: "service", iss: "web", purpose, for: "person" },
    body,
    status: 200,
    answer: null,
    match: [],
  };
}

const field = (body: unknown, key: string): unknown =>
  typeof body === "object" && body !== null
    ? Reflect.get(body, key)
    : undefined;

async function get(
  path: string,
): Promise<{ status: number; location: string }> {
  const response = await SELF.fetch(ORIGIN + path, { redirect: "manual" });
  await response.body?.cancel();
  return {
    status: response.status,
    location: response.headers.get("Location") ?? "",
  };
}

/** The client's authorization request, as its browser makes it. */
async function authorize(
  params: Record<string, string> = {},
): Promise<{ status: number; location: string }> {
  const q = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: CLIENT_REDIRECT,
    response_type: "code",
    code_challenge: (await s256(VERIFIER)) ?? "",
    code_challenge_method: "S256",
    state: "client-state",
    scope: "mcp offline_access",
    ...params,
  });
  return await get("/oauth/authorize?" + q.toString());
}

/** Authorize, then the person approves: the code on the client's redirect. */
async function approvedCode(): Promise<string> {
  const asked = await authorize();
  expect(asked.status).toBe(303);
  const req = new URL(asked.location, ORIGIN).searchParams.get("req") ?? "";
  const consented = await send(
    asPerson("POST", "/service/oauth/consent", "consent", {
      request: req,
      approve: true,
    }),
  );
  expect(consented.status).toBe(200);
  const location = new URL(String(field(consented.body, "location")));
  expect(location.origin + location.pathname).toBe(CLIENT_REDIRECT);
  expect(location.searchParams.get("state")).toBe("client-state");
  expect(location.searchParams.get("iss")).toBe(ORIGIN);
  return location.searchParams.get("code") ?? "";
}

/** POST /oauth/token as the client. */
async function tokenCall(
  fields: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const response = await SELF.fetch(ORIGIN + "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...fields }).toString(),
  });
  return { status: response.status, body: await response.json() };
}

const exchangeCode = async (
  code: string,
): Promise<{ status: number; body: unknown }> =>
  await tokenCall({
    grant_type: "authorization_code",
    code,
    redirect_uri: CLIENT_REDIRECT,
    code_verifier: VERIFIER,
  });

/** An access token at mona's Account's /verify, for `aud`: its status, and the seal's kind. */
async function verify(
  token: string,
  aud: readonly string[],
): Promise<{ status: number; kind: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: ACCOUNTS.person }),
  ).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud, rid: "test", meter: null }),
  });
  const body: unknown = await response.json();
  return { status: response.status, kind: field(body, "kind") };
}

describe("connecting an OAuth client to mcp", () => {
  beforeEach(async () => {
    await makeWorld(SERVICE_FIXTURES.connections);
  });

  it("publishes the authorization server's metadata", async () => {
    const response = await SELF.fetch(
      ORIGIN + "/.well-known/oauth-authorization-server",
    );
    const body: unknown = await response.json();
    expect(field(body, "issuer")).toBe(ORIGIN);
    expect(field(body, "token_endpoint")).toBe(ORIGIN + "/oauth/token");
    expect(field(body, "code_challenge_methods_supported")).toEqual(["S256"]);
  });

  it("shows the consent page the request, then issues a pair the client can use at mcp only", async () => {
    const asked = await authorize();
    const req = new URL(asked.location, ORIGIN).searchParams.get("req") ?? "";
    expect(new URL(asked.location, ORIGIN).pathname).toBe("/connect");
    const view = await send(
      asPerson(
        "GET",
        "/service/oauth/request?req=" + encodeURIComponent(req),
        "consent",
        null,
      ),
    );
    expect(view.body).toEqual({
      clientId: CLIENT_ID,
      // The document's bidi override is shown as a space.
      clientName: "Example Client",
      redirectUri: CLIENT_REDIRECT,
      scopes: ["mcp", "offline_access"],
      resource: RESOURCE,
    });

    const code = await approvedCode();
    const pair = await exchangeCode(code);
    expect(pair.status).toBe(200);
    expect(field(pair.body, "token_type")).toBe("Bearer");
    expect(field(pair.body, "scope")).toBe("mcp offline_access");
    const access = String(field(pair.body, "access_token"));
    expect(await verify(access, ["mcp"])).toEqual({ status: 200, kind: "u" });
    expect((await verify(access, ["api"])).status).toBe(401);

    const listed = await send(
      asPerson("GET", "/service/connections", "connections", null),
    );
    const connections = field(listed.body, "connections");
    expect(Array.isArray(connections) ? connections.length : -1).toBe(1);
    const shown: unknown = Array.isArray(connections)
      ? connections[0]
      : undefined;
    expect(field(shown, "redirectUri")).toBe(CLIENT_REDIRECT);
    // Unused, it ends 30 days after it was last used (a year's grant ends later).
    expect(field(shown, "endsAt")).toBe(
      Number(field(shown, "lastUsedAt")) + 30 * 24 * 60 * 60 * 1000,
    );
  });

  it("refuses a replayed code, and revokes what its first use made", async () => {
    const code = await approvedCode();
    const first = await exchangeCode(code);
    const access = String(field(first.body, "access_token"));
    const again = await exchangeCode(code);
    expect(again).toEqual({
      status: 400,
      body: {
        error: "invalid_grant",
        error_description: "code already used; its grant is revoked",
      },
    });
    expect((await verify(access, ["mcp"])).status).toBe(401);
  });

  it("refuses a wrong verifier or redirect", async () => {
    const code = await approvedCode();
    const wrong = await tokenCall({
      grant_type: "authorization_code",
      code,
      redirect_uri: CLIENT_REDIRECT,
      code_verifier: VERIFIER.replace("a-", "b-"),
    });
    expect(field(wrong.body, "error")).toBe("invalid_grant");
    const elsewhere = await tokenCall({
      grant_type: "authorization_code",
      code: await approvedCode(),
      redirect_uri: "http://127.0.0.1:1/other",
      code_verifier: VERIFIER,
    });
    expect(field(elsewhere.body, "error_description")).toBe(
      "redirect_uri differs from the authorization request's",
    );
  });

  it("rotates refresh tokens, allows one retry, and revokes on any other reuse", async () => {
    const pair = await exchangeCode(await approvedCode());
    const refresh = String(field(pair.body, "refresh_token"));
    const next = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    expect(next.status).toBe(200);
    const nextAccess = String(field(next.body, "access_token"));
    expect((await verify(nextAccess, ["mcp"])).status).toBe(200);

    // A retry of the same refresh token (the answer was lost): a fresh pair, and the first one ends.
    const retried = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    expect(retried.status).toBe(200);
    expect((await verify(nextAccess, ["mcp"])).status).toBe(401);
    const retriedAccess = String(field(retried.body, "access_token"));
    expect((await verify(retriedAccess, ["mcp"])).status).toBe(200);

    // A third use is a stolen token's: the connection ends.
    const stolen = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    expect(field(stolen.body, "error_description")).toBe(
      "refresh token reused; the connection is revoked",
    );
    expect((await verify(retriedAccess, ["mcp"])).status).toBe(401);
  });

  it("ends a connection from Settings, and its tokens with it", async () => {
    const pair = await exchangeCode(await approvedCode());
    const access = String(field(pair.body, "access_token"));
    const listed = await send(
      asPerson("GET", "/service/connections", "connections", null),
    );
    const connections = field(listed.body, "connections");
    const first: unknown = Array.isArray(connections)
      ? connections[0]
      : undefined;
    const id = String(field(first, "id"));
    const ended = await send({
      ...asPerson(
        "DELETE",
        "/service/connections/" + encodeURIComponent(id),
        "connections",
        null,
      ),
      route: "/service/connections/:id",
    });
    expect(ended.status).toBe(204);
    expect((await verify(access, ["mcp"])).status).toBe(401);
  });

  it("ends every connection with the account, for good", async () => {
    const pair = await exchangeCode(await approvedCode());
    const access = String(field(pair.body, "access_token"));
    const refreshToken = String(field(pair.body, "refresh_token"));
    expect((await verify(access, ["mcp"])).status).toBe(200);

    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS.person }),
    );
    const standing = await runInDurableObject(
      stub,
      (instance: AccountDomain, state: DurableObjectState) => {
        const context = instance.context;
        if (context === undefined) throw new Error("the account isn't open");
        const now = Date.now();
        endAccount(context, { revokedAt: now }, now);
        // Reopened, as a restore would (verify reads the row back first): nothing of the
        // connection comes back with it.
        AccountSql.update(state.storage.sql, {
          accountId: ACCOUNTS.person,
          revokedAt: null,
        });
        return state.storage.sql
          .exec(
            "SELECT id FROM ConnectorGrant WHERE revokedAt IS NULL UNION ALL " +
              "SELECT hash FROM ConnectorToken WHERE revokedAt IS NULL",
          )
          .toArray().length;
      },
    );
    expect(standing).toBe(0);
    expect((await verify(access, ["mcp"])).status).toBe(401);
    const refreshed = await tokenCall({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    expect(refreshed.status).toBe(400);
    expect(field(refreshed.body, "error")).toBe("invalid_grant");
  });

  it("sends a declined consent back to the client with access_denied", async () => {
    const asked = await authorize();
    const req = new URL(asked.location, ORIGIN).searchParams.get("req") ?? "";
    const declined = await send(
      asPerson("POST", "/service/oauth/consent", "consent", {
        request: req,
        approve: false,
      }),
    );
    const location = new URL(String(field(declined.body, "location")));
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("client-state");
  });

  it("refuses a request it can't trust on the consent page, and the rest at the client", async () => {
    expect((await authorize({ client_id: LYING_CLIENT_ID })).location).toBe(
      "/connect?error=invalid_client",
    );
    expect(
      (await authorize({ client_id: "https://10.0.0.1/client.json" })).location,
    ).toBe("/connect?error=invalid_client");
    expect(
      (await authorize({ redirect_uri: "https://evil.example/callback" }))
        .location,
    ).toBe("/connect?error=invalid_request");
    const noPkce = new URL(
      (await authorize({ code_challenge_method: "plain" })).location,
    );
    expect(noPkce.origin + noPkce.pathname).toBe(CLIENT_REDIRECT);
    expect(noPkce.searchParams.get("error")).toBe("invalid_request");
    const otherResource = new URL(
      (await authorize({ resource: "https://elsewhere.example/mcp" })).location,
    );
    expect(otherResource.searchParams.get("error")).toBe("invalid_target");
  });
});
