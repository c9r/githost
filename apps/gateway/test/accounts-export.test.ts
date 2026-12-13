// The accounts backup's server side (docs/selfhost/backup.md, docs/API.md): the admin listing and profile
// never carry a credential, and an account made for a restore has none.
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const get = async (path: string, headers: Record<string, string> = ADMIN) => {
  const r = await SELF.fetch(`http://h${path}`, { headers });
  return {
    status: r.status,
    body: r.status < 300 ? await r.json() : null,
    link: r.headers.get("link"),
  };
};
const post = async (path: string, body: unknown) => {
  const r = await SELF.fetch(`http://h${path}`, {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify(body),
  });
  return {
    status: r.status,
    body: (await r.json()) as Record<string, unknown>,
  };
};

it("lists every account and reads one, with no token, session or secret", async () => {
  const ada = await post("/api/users", {
    login: "ax-ada",
    bio: "writes compilers",
  });
  expect(ada.status).toBe(201);
  expect(
    (
      await post("/api/orgs", {
        login: "ax-org",
        baseRole: "write",
        owners: ["ax-ada"],
      })
    ).status,
  ).toBe(201);
  const bot = await post("/api/principals", {
    name: "ax-bot",
    kind: "agent",
    owner: "ax-ada",
    token: false,
  });
  expect([bot.status, bot.body.token]).toEqual([201, null]);

  const page = await get("/api/admin/accounts?after=ax-&limit=3");
  expect(
    (page.body as { name: string; type: string }[]).map((a) => [
      a.name,
      a.type,
    ]),
  ).toEqual([
    ["ax-ada", "User"],
    ["ax-bot", "Bot"],
    ["ax-org", "Organization"],
  ]);
  expect(page.link).toContain("after=ax-org");
  // The export's pages come from the Registry DO itself: the same accounts.
  const fromDo = await get("/api/admin/export/accounts?after=ax-&limit=3");
  expect((fromDo.body as { name: string }[]).map((a) => a.name)).toEqual([
    "ax-ada",
    "ax-bot",
    "ax-org",
  ]);

  const p = (await get("/api/admin/accounts/ax-ada")).body as Record<
    string,
    unknown
  >;
  expect([p.login, p.type, p.bio, p.revoked]).toEqual([
    "ax-ada",
    "User",
    "writes compilers",
    false,
  ]);
  const o = (await get("/api/admin/accounts/ax-org")).body as Record<
    string,
    unknown
  >;
  expect([o.type, o.baseRole]).toEqual(["Organization", "write"]);
  const text = JSON.stringify([page.body, p, o]);
  expect(text).not.toMatch(/ghp_|gho_|token|hash|secret|session/i);

  // The agent made for a restore has no credential, and its owner lists it.
  const listed = await SELF.fetch("http://h/api/v3/user/agents", {
    headers: { authorization: `Bearer ${ada.body.token as string}` },
  });
  expect(
    ((await listed.json()) as { login: string }[]).map((a) => a.login),
  ).toContain("ax-bot");

  expect(
    (
      await get("/api/admin/accounts", {
        authorization: `Bearer ${ada.body.token as string}`,
      })
    ).status,
  ).toBe(403);
  expect((await get("/api/admin/accounts/no-such-login")).status).toBe(404);
});

it("point-in-time recovery: administrators only, a moment or a bookmark, and workerd refuses it", async () => {
  const pitr = (body: unknown, headers: Record<string, string> = ADMIN) =>
    SELF.fetch("http://h/api/admin/pitr", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  const ada = await post("/api/users", { login: "ax-pitr" });
  expect(
    (
      await pitr(
        { object: "registry", at: new Date().toISOString() },
        {
          authorization: `Bearer ${ada.body.token as string}`,
          "content-type": "application/json",
        },
      )
    ).status,
  ).toBe(403);
  expect(
    (await pitr({ object: "table", at: new Date().toISOString() })).status,
  ).toBe(400);
  expect((await pitr({ object: "repo", name: "acceptance/x" })).status).toBe(
    400,
  );
  // Local development has no history to recover from: the call reaches the object and says so.
  const r = await pitr({
    object: "account",
    name: "ax-pitr",
    at: new Date(Date.now() - 60_000).toISOString(),
  });
  expect(r.status).toBe(422);
  expect(((await r.json()) as { error: string }).error).toMatch(
    /point-in-time recovery refused/,
  );
});

it("restores a person's sign-in identities and the invites, with their times, and refuses what doesn't fit", async () => {
  const ada = await post("/api/users", { login: "ax-id" });
  expect(ada.status).toBe(201);
  await post("/api/users", { login: "ax-id2" });
  await post("/api/principals", {
    name: "ax-id-bot",
    kind: "agent",
    owner: "ax-id",
    token: false,
  });
  const id = {
    provider: "github",
    issuer: "https://github.com",
    subject: "4242",
    email: "Ada@Example.com",
    createdAt: 1_700_000_000_000,
    lastUsedAt: 1_700_000_500_000,
  };
  const r = await post("/api/admin/accounts/ax-id/identities", id);
  expect([r.status, r.body.status]).toEqual([201, "linked"]);
  expect((await post("/api/admin/accounts/ax-id/identities", id)).status).toBe(
    200,
  );
  // One identity signs in as one account; agents and unknown logins have none.
  expect((await post("/api/admin/accounts/ax-id2/identities", id)).status).toBe(
    409,
  );
  expect(
    (
      await post("/api/admin/accounts/ax-id-bot/identities", {
        ...id,
        subject: "1",
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await post("/api/admin/accounts/no-such/identities", {
        ...id,
        subject: "2",
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await post("/api/admin/accounts/ax-id/identities", {
        ...id,
        subject: "3",
        createdAt: "yesterday",
      })
    ).status,
  ).toBe(400);
  const nobody = await SELF.fetch(
    "http://h/api/admin/accounts/ax-id/identities",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${ada.body.token as string}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...id, subject: "4" }),
    },
  );
  expect(nobody.status).toBe(403);

  const p = (await get("/api/admin/accounts/ax-id")).body as {
    identities: unknown[];
  };
  expect(p.identities).toEqual([
    {
      provider: "github",
      issuer: "https://github.com",
      subject: "4242",
      email: "ada@example.com",
      createdAt: 1_700_000_000_000,
      lastUsedAt: 1_700_000_500_000,
    },
  ]);
  expect(
    (
      (await get("/api/admin/accounts/ax-id-bot")).body as {
        identities: unknown[];
      }
    ).identities,
  ).toEqual([]);

  // An invite as a backup recorded it: who invited, when, who used it.
  const inv = {
    email: "ax-used@example.com",
    invitedBy: "someone",
    createdAt: 1_600_000_000_000,
    usedBy: "ax-id",
    usedAt: 1_600_000_100_000,
  };
  expect((await post("/api/admin/signin/invites", inv)).status).toBe(201);
  const s = (await get("/api/admin/signin")).body as {
    invites: Record<string, unknown>[];
  };
  expect(s.invites.find((i) => i.email === "ax-used@example.com")).toEqual(inv);
});
