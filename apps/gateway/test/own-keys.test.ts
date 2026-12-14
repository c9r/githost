// Tables of our own indexed by a string from outside read own keys only (src/own.ts): a name every
// object has, `constructor`, finds nothing rather than Object's prototype.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
type H = Record<string, string>;

async function call(method: string, path: string, body: unknown, headers: H) {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, text };
}
async function ok(method: string, path: string, body: unknown, headers: H) {
  const r = await call(method, path, body, headers);
  expect(r.status, `${method} ${path}: ${r.status} ${r.text}`).toBeLessThan(
    300,
  );
  return r.text !== "" ? (JSON.parse(r.text) as Record<string, unknown>) : {};
}
const user = async (login: string) =>
  as(String((await ok("POST", "/api/users", { login }, ADMIN)).token));

describe("a permission named like an Object property", () => {
  it("is refused as unknown, for a collaborator and for a team", async () => {
    const own = await user("ok-own");
    await user("ok-bea");
    await ok("POST", "/api/orgs", { login: "ok-org" }, own);
    await ok(
      "POST",
      "/api/repos",
      { owner: "ok-org", name: "app", visibility: "private" },
      own,
    );
    await ok("POST", "/api/orgs/ok-org/teams", { name: "Core" }, own);
    for (const permission of ["constructor", "toString", "__proto__"]) {
      const person = await call(
        "PUT",
        "/api/v3/repos/ok-org/app/collaborators/ok-bea",
        { permission },
        own,
      );
      expect(person.status, person.text).toBe(422);
      const team = await call(
        "PUT",
        "/api/v3/orgs/ok-org/teams/core/repos/ok-org/app",
        { permission },
        own,
      );
      expect(team.status, team.text).toBe(422);
    }
  });
});

describe("an agent named like an Object property", () => {
  it("lists with its own stats", async () => {
    const own = await user("ok-ada");
    await ok("POST", "/api/v3/user/agents", { login: "constructor" }, own);
    const r = await call("GET", "/api/v3/user/agents", undefined, own);
    expect(r.status, r.text).toBe(200);
    const rows = JSON.parse(r.text) as Record<string, unknown>[];
    const c = rows.find((a) => a.login === "ok-ada/constructor");
    expect(c, r.text).toBeDefined();
    expect(c?.repos_count, r.text).toBe(0);
  });
});
