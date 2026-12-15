// An org agent's chain counts only while each person in it is still a member of the org (rev-authority
// A2): someone removed keeps nothing over the agents they made there, at any depth: no sessions,
// transcripts, budget, fund, token or retire. And a site administrator's revocation is undone only by
// an administrator, never by the agent's owner.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
type H = Record<string, string>;
const as = (token: string): H => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: H = ADMIN,
): Promise<{ status: number; json: unknown }> {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  let json: unknown = null;
  try {
    json = text !== "" ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: r.status, json };
}

async function ok(
  method: string,
  path: string,
  body?: unknown,
  headers?: H,
): Promise<unknown> {
  const r = await call(method, path, body, headers);
  expect(
    r.status,
    `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`,
  ).toBeLessThan(300);
  return r.json;
}

async function user(login: string): Promise<H> {
  const made = await ok("POST", "/api/users", { login });
  const token: unknown =
    typeof made === "object" && made !== null
      ? Reflect.get(made, "token")
      : undefined;
  if (typeof token !== "string") throw new Error("no token");
  return as(token);
}

/** An org `org` owned by `owner`, with `member` an owner (so it may make the org's agents). */
async function orgWith(org: string, owner: H, member: string, auth: H) {
  await ok("POST", "/api/orgs", { login: org }, owner);
  await ok(
    "PUT",
    `/api/orgs/${org}/members/${member}`,
    { role: "owner" },
    owner,
  );
  await ok(
    "PATCH",
    `/api/v3/user/memberships/orgs/${org}`,
    { state: "active" },
    auth,
  );
}

describe("an org agent's chain", () => {
  it("answers its creator only while they're a member of the org", async () => {
    const owner = await user("cs-own");
    const p = await user("cs-p");
    await orgWith("cs-org", owner, "cs-p", p);
    await ok("POST", "/api/v3/orgs/cs-org/agents", { login: "cs-bot" }, p);
    const agent = "cs-org/cs-bot";
    // A member, no longer an owner: the chain still answers.
    await ok("PUT", "/api/orgs/cs-org/members/cs-p", { role: "member" }, owner);
    for (const path of [
      `/api/v3/users/${agent}/budget`,
      `/api/v3/users/${agent}/sessions`,
    ])
      expect((await call("GET", path, undefined, p)).status, path).toBe(200);

    // Removed from the org: nothing over the agent it made there.
    await ok("DELETE", "/api/v3/orgs/cs-org/members/cs-p", undefined, owner);
    for (const path of [
      `/api/v3/users/${agent}/budget`,
      `/api/v3/users/${agent}/sessions`,
    ])
      expect(
        (await call("GET", path, undefined, p)).status,
        path,
      ).toBeGreaterThanOrEqual(400);
    const minted = await call(
      "POST",
      `/api/v3/users/${agent}/tokens`,
      { name: "kept", full: true },
      p,
    );
    expect(minted.status).toBeGreaterThanOrEqual(400);
    const retired = await call("POST", `/api/v3/users/${agent}/retire`, {}, p);
    expect(retired.status).toBeGreaterThanOrEqual(400);
  });
});

describe("restoring an agent", () => {
  it("a site administrator's revocation is undone by an administrator, not by its owner", async () => {
    const owner = await user("rr-own");
    await ok("POST", "/api/v3/user/agents", { login: "rr-bot" }, owner);
    const agent = "rr-own/rr-bot";
    await ok("DELETE", `/api/principals/${encodeURIComponent(agent)}/token`);
    const byOwner = await call(
      "POST",
      "/api/v3/user/agents/rr-bot/restore",
      undefined,
      owner,
    );
    expect(byOwner.status).toBe(403);
    // The owner's own revocation the owner undoes.
    await ok("POST", "/api/v3/user/agents", { login: "rr-two" }, owner);
    await ok("DELETE", "/api/v3/user/agents/rr-two", undefined, owner);
    await ok("POST", "/api/v3/user/agents/rr-two/restore", undefined, owner);
  });
});

describe("a site administrator's fine-grained token", () => {
  it("carries no administrator power; their full token does", async () => {
    const admin = await user("na-adm");
    await runInDurableObject(
      env.ACCOUNT.get(env.ACCOUNT.idFromName("na-adm")),
      (_instance, state) => {
        state.storage.sql.exec("UPDATE account SET site_admin = 1");
      },
    );
    await user("na-target");
    const minted = await ok(
      "POST",
      "/api/v3/user/tokens",
      { name: "narrow", permissions: { contents: "read" } },
      admin,
    );
    const token: unknown =
      typeof minted === "object" && minted !== null
        ? Reflect.get(minted, "token")
        : undefined;
    if (typeof token !== "string") throw new Error("no token");
    // The administrators' revoke of a principal: refused on the narrow token.
    const narrow = await call(
      "DELETE",
      "/api/principals/na-target/token",
      undefined,
      as(token),
    );
    expect(narrow.status).toBe(403);
    expect(
      (
        await call(
          "DELETE",
          "/api/principals/na-target/token",
          undefined,
          admin,
        )
      ).status,
    ).toBe(204);
  });
});
