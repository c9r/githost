// Subrequests per request for the accounts endpoints (charter: a small, fixed number), as the
// gateway counts them (x-githost-subrequests, authentication included). Each is pinned at its
// measured worst case (2026-12-10), so a change that adds per-item calls fails here, not in
// production. Org create is the only one with a list: owners, capped at 2, each invited (api/orgs.ts; threat review H6).
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

it("accounts endpoints stay within their measured subrequest counts", async () => {
  const seen: Record<string, number> = {};
  const call = async (
    k: string,
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: unknown,
  ) => {
    const r = await SELF.fetch(`http://h${path}`, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
    });
    expect(r.status, `${k}: ${r.status}`).toBeLessThan(300);
    seen[k] = Number(r.headers.get("x-githost-subrequests"));
    return r.status === 204 ? null : r.json();
  };
  const users: { name: string; token: string }[] = [];
  for (let i = 0; i < 4; i++)
    users.push(
      (await call("user create", "POST", "/api/users", ADMIN, {
        login: `bud${i}`,
      })) as never,
    );
  await call(
    "org create, 2 invited owners and a base role",
    "POST",
    "/api/orgs",
    ADMIN,
    {
      login: "bud-org3",
      baseRole: "write",
      owners: users.slice(0, 2).map((u) => u.name),
    },
  );
  const three = await SELF.fetch("http://h/api/orgs", {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({
      login: "bud-org4",
      owners: users.slice(0, 3).map((u) => u.name),
    }),
  });
  expect(three.status, "a 3rd owner is refused").toBe(400);
  const [first] = users;
  if (first === undefined) throw new Error("no user was created");
  const me = as(first.token);
  await call("org create by a person", "POST", "/api/orgs", me, {
    login: "bud-orgp",
  });
  await call("PATCH /user", "PATCH", "/api/v3/user", me, { bio: "b" });
  await call("agent create", "POST", "/api/v3/user/agents", me, {
    login: "bud-bot",
  });
  await call("org agent create", "POST", "/api/v3/orgs/bud-orgp/agents", me, {
    login: "bud-obot",
  });
  await call("agent revoke", "DELETE", "/api/v3/user/agents/bud-bot", me);
  await call(
    "agent restore",
    "POST",
    "/api/v3/user/agents/bud-bot/restore",
    me,
  );
  await call("agents list", "GET", "/api/v3/user/agents", me);
  await call("org agents list", "GET", "/api/v3/orgs/bud-orgp/agents", me);
  await call(
    "agent token mint",
    "POST",
    "/api/v3/users/bud-orgp%2Fbud-obot/tokens",
    me,
    {
      name: "t",
      permissions: { metadata: "read" },
    },
  );
  await call(
    "org agent revoke",
    "DELETE",
    "/api/v3/orgs/bud-orgp/agents/bud-obot",
    me,
  );
  await call(
    "org agent restore",
    "POST",
    "/api/v3/orgs/bud-orgp/agents/bud-obot/restore",
    me,
  );
  await call(
    "admin rotate",
    "POST",
    "/api/principals/bud0%2Fbud-bot/token",
    ADMIN,
  );
  await call(
    "admin revoke",
    "DELETE",
    "/api/principals/bud0%2Fbud-bot/token",
    ADMIN,
  );
  await call(
    "admin agent create, owned, no token",
    "POST",
    "/api/principals",
    ADMIN,
    { name: "bud-abot", kind: "agent", owner: "bud0", token: false },
  );
  await call("accounts page", "GET", "/api/admin/accounts", ADMIN);
  await call(
    "accounts export page",
    "GET",
    "/api/admin/export/accounts",
    ADMIN,
  );
  await call("account profile", "GET", "/api/admin/accounts/bud0", ADMIN);
  await call(
    "identity restore",
    "POST",
    "/api/admin/accounts/bud0/identities",
    ADMIN,
    { provider: "github", issuer: "https://github.com", subject: "9" },
  );
  await call("invite restore", "POST", "/api/admin/signin/invites", ADMIN, {
    email: "bud@example.com",
    invitedBy: "bud0",
    usedBy: "bud1",
    usedAt: 1,
  });
  const max: Record<string, number> = {
    "user create": 3,
    "org create, 2 invited owners and a base role": 11,
    "org create by a person": 6,
    "PATCH /user": 2,
    "agent create": 5,
    "org agent create": 6,
    "agent revoke": 5,
    "agent restore": 5,
    "agents list": 3, // + the caller's Tenant (repos_count, pushed_at)
    "org agents list": 4, // + the org's Tenant (repos_count, pushed_at)
    "agent token mint": 4,
    "org agent revoke": 6,
    "org agent restore": 6,
    "admin rotate": 5, // + the owner's agents list
    "admin revoke": 3, // + the owner's agents list (revokeAll names the owner)
    "admin agent create, owned, no token": 6,
    "accounts page": 1,
    "accounts export page": 1,
    "account profile": 3, // a person's identities: one more Registry read
    "identity restore": 2,
    "invite restore": 2,
  };
  for (const [k, n] of Object.entries(max))
    expect(seen[k], k).toBeLessThanOrEqual(n);
});
