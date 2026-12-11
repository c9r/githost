// The accounts backup's server side (docs/BACKUP.md, docs/API.md): the admin listing and profile
// never carry a credential, and an account made for a restore has none.
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

const ADMIN = { authorization: "Bearer test-admin", "content-type": "application/json" };
const get = async (path: string, headers: Record<string, string> = ADMIN) => {
  const r = await SELF.fetch(`http://h${path}`, { headers });
  return { status: r.status, body: r.status < 300 ? await r.json() : null, link: r.headers.get("link") };
};
const post = async (path: string, body: unknown) => {
  const r = await SELF.fetch(`http://h${path}`, { method: "POST", headers: ADMIN, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

it("lists every account and reads one, with no token, session or secret", async () => {
  const ada = await post("/api/users", { login: "ax-ada", bio: "writes compilers" });
  expect(ada.status).toBe(201);
  expect((await post("/api/orgs", { login: "ax-org", baseRole: "write", owners: ["ax-ada"] })).status).toBe(201);
  const bot = await post("/api/principals", { name: "ax-bot", kind: "agent", owner: "ax-ada", token: false });
  expect([bot.status, bot.body.token]).toEqual([201, null]);

  const page = await get("/api/admin/accounts?after=ax-&limit=3");
  expect((page.body as { name: string; type: string }[]).map((a) => [a.name, a.type])).toEqual([
    ["ax-ada", "User"],
    ["ax-bot", "Bot"],
    ["ax-org", "Organization"],
  ]);
  expect(page.link).toContain("after=ax-org");
  // The export's pages come from the Registry DO itself: the same accounts.
  const fromDo = await get("/api/admin/export/accounts?after=ax-&limit=3");
  expect((fromDo.body as { name: string }[]).map((a) => a.name)).toEqual(["ax-ada", "ax-bot", "ax-org"]);

  const p = (await get("/api/admin/accounts/ax-ada")).body as Record<string, unknown>;
  expect([p.login, p.type, p.bio, p.revoked]).toEqual(["ax-ada", "User", "writes compilers", false]);
  const o = (await get("/api/admin/accounts/ax-org")).body as Record<string, unknown>;
  expect([o.type, o.baseRole]).toEqual(["Organization", "write"]);
  const text = JSON.stringify([page.body, p, o]);
  expect(text).not.toMatch(/ghp_|gho_|token|hash|secret|session/i);

  // The agent made for a restore has no credential, and its owner lists it.
  const listed = await SELF.fetch("http://h/api/v3/user/agents", { headers: { authorization: `Bearer ${ada.body.token}` } });
  expect(((await listed.json()) as { login: string }[]).map((a) => a.login)).toContain("ax-bot");

  expect((await get("/api/admin/accounts", { authorization: `Bearer ${ada.body.token}` })).status).toBe(403);
  expect((await get("/api/admin/accounts/no-such-login")).status).toBe(404);
});

it("point-in-time recovery: administrators only, a moment or a bookmark, and workerd refuses it", async () => {
  const pitr = (body: unknown, headers: Record<string, string> = ADMIN) => SELF.fetch("http://h/api/admin/pitr", { method: "POST", headers, body: JSON.stringify(body) });
  const ada = await post("/api/users", { login: "ax-pitr" });
  expect((await pitr({ object: "registry", at: new Date().toISOString() }, { authorization: `Bearer ${ada.body.token}`, "content-type": "application/json" })).status).toBe(403);
  expect((await pitr({ object: "table", at: new Date().toISOString() })).status).toBe(400);
  expect((await pitr({ object: "repo", name: "acceptance/x" })).status).toBe(400);
  // Local development has no history to recover from: the call reaches the object and says so.
  const r = await pitr({ object: "account", name: "ax-pitr", at: new Date(Date.now() - 60_000).toISOString() });
  expect(r.status).toBe(422);
  expect(((await r.json()) as { error: string }).error).toMatch(/point-in-time recovery refused/);
});
