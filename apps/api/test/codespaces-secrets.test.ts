// GitHub's Codespaces secrets over REST at an account's level (src/rest/codespaces-secrets-ops.ts): auth
// decides every call, and is told the secret's name for every write that names one, its selection's
// included; the keys object is called only on auth's claim; a user's secret applies only where selected.
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const CLAIM = "auth-codespaces-claim";

function account(s: Sent): Answer | undefined {
  if (s.path === "/codespaces/claim")
    return { status: 200, body: { token: CLAIM, by: 101 } };
  return undefined;
}

const SECRET = {
  name: "CLAUDE_CODE_OAUTH_TOKEN",
  createdAt: 1000,
  updatedAt: 1000,
  updatedBy: 101,
  version: 1,
  visibility: "selected",
  place: null,
};

function keys(s: Sent): Answer | undefined {
  if (s.method === "PUT" && /\/secrets\/[A-Z_]+$/.test(s.path))
    return { status: 201, body: { created: true, secret: SECRET } };
  if (s.method === "PUT" || s.method === "DELETE")
    return { status: 204, body: null };
  return { status: 200, body: { totalCount: 1, secrets: [SECRET] } };
}

const world = () => fakeWorld({ account, keys });

const claims = (sent: readonly Sent[]) =>
  sent.filter((s) => s.to === "account" && s.path === "/codespaces/claim");

describe("an account's codespace secrets over REST", () => {
  it("names the secret to auth for every write that names one, its selection's included", async () => {
    const base =
      "/api/v3/orgs/octo-org/codespaces/secrets/claude_code_oauth_token";
    for (const [method, path] of [
      ["PUT", base],
      ["DELETE", base],
      ["DELETE", base + "/repositories/5"],
      ["PUT", base + "/repositories"],
    ] as const) {
      const w = world();
      const auth = "Bearer " + w.accounts.person.token;
      await call(w, method, path, {
        auth,
        ...(method === "PUT"
          ? {
              body: {
                encrypted_value: "made-up",
                key_id: "1",
                selected_repository_ids: [],
              },
            }
          : {}),
      });
      const [asked] = claims(w.sent);
      expect(asked?.body, method + " " + path).toEqual({
        write: true,
        name: "CLAUDE_CODE_OAUTH_TOKEN",
      });
      const toKeys = w.sent.filter((s) => s.to === "keys");
      expect(toKeys.length).toBeGreaterThan(0);
      for (const s of toKeys) expect(s.authorization).toBe("Bearer " + CLAIM);
    }
  });

  it("asks auth for a read without a name, and never answers a value", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const listed = await call(w, "GET", "/api/v3/user/codespaces/secrets", {
      auth,
    });
    expect(listed.status).toBe(200);
    expect(claims(w.sent)[0]?.body).toEqual({ write: false });
  });

  it("keeps a user's secret to its selected repositories, as GitHub does", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const put = await call(
      w,
      "PUT",
      "/api/v3/user/codespaces/secrets/MY_TOKEN",
      {
        auth,
        body: { encrypted_value: "made-up", key_id: "1" },
      },
    );
    expect(put.status).toBe(201);
    const sent = w.sent.find((s) => s.to === "keys" && s.method === "PUT");
    expect(sent?.body).toMatchObject({ visibility: "selected" });
    // A user's secret takes no visibility of its own.
    const refused = await call(
      w,
      "PUT",
      "/api/v3/user/codespaces/secrets/MY_TOKEN",
      {
        auth,
        body: { encrypted_value: "made-up", key_id: "1", visibility: "all" },
      },
    );
    expect(refused.status).toBe(422);
  });
  it("takes held_back as hosts, filled out with the name's header, and agents at a person's own level only", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const put = await call(
      w,
      "PUT",
      "/api/v3/user/codespaces/secrets/CF_TOKEN",
      {
        auth,
        body: {
          encrypted_value: "made-up",
          key_id: "1",
          held_back: { hosts: ["api.cloudflare.com"] },
          selected_agent_ids: [],
        },
      },
    );
    expect(put.status).toBe(201);
    const sent = w.sent.find((s) => s.to === "keys" && s.method === "PUT");
    expect(sent?.body).toMatchObject({
      place: {
        hosts: ["api.cloudflare.com"],
        headers: [{ header: "authorization", how: "bearer" }],
        calls: null,
      },
      selectedAgents: [],
    });
    const org = await call(
      w,
      "PUT",
      "/api/v3/orgs/octo-org/codespaces/secrets/CF_TOKEN",
      {
        auth,
        body: { encrypted_value: "made-up", key_id: "1", agents: "all" },
      },
    );
    expect(org.status).toBe(422);
  });

  it("keeps an organization's Actions secrets in its own object, on the same rules, and none for a person", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const put = await call(
      w,
      "PUT",
      "/api/v3/orgs/octo-org/actions/secrets/deploy_token",
      {
        auth,
        body: {
          encrypted_value: "made-up",
          key_id: "1",
          visibility: "selected",
          selected_repository_ids: [],
        },
      },
    );
    expect(put.status).toBe(201);
    expect(claims(w.sent)[0]?.body).toEqual({
      write: true,
      name: "DEPLOY_TOKEN",
    });
    const sent = w.sent.find((s) => s.to === "keys" && s.method === "PUT");
    expect(sent?.name).toMatch(/^o[1-9]\d*$/);
    expect(sent?.path).toContain("/secrets/DEPLOY_TOKEN");
    const listed = await call(
      w,
      "GET",
      "/api/v3/orgs/octo-org/actions/secrets",
      { auth },
    );
    expect(listed.status).toBe(200);
    const body = listed.body as {
      secrets: { selected_repositories_url: string }[];
    };
    expect(body.secrets[0]?.selected_repositories_url).toContain(
      "/api/v3/orgs/octo-org/actions/secrets/",
    );
    // The org's Codespaces secrets stay in theirs.
    await call(w, "GET", "/api/v3/orgs/octo-org/codespaces/secrets", { auth });
    expect(w.sent.filter((s) => s.to === "keys").at(-1)?.name).toMatch(
      /^a[1-9]\d*$/,
    );
    expect(
      (await call(w, "GET", "/api/v3/user/actions/secrets", { auth })).status,
    ).toBe(404);
  });
});
