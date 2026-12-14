// A stranger (no credential) reads a public repository but nothing about people beyond what git
// records: no agent owners, no delegation, no grants, no role (public-reads.md in the program
// repository). A private repository answers exactly as a missing one, and a repository's
// notifications ask for sign-in.
import { SELF } from "cloudflare:test";
import { assert, describe, expect, it } from "vitest";
import { isJsonObject, type Json, parseJson } from "../src/json";
import { forStranger } from "../src/auth/strangers";

const ADMIN = "Bearer test-admin";

async function call(
  method: string,
  path: string,
  body?: Json,
  authorization?: string,
): Promise<{ status: number; json: Json; text: string }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (authorization !== undefined) headers.authorization = authorization;
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, json: text === "" ? null : parseJson(text), text };
}
async function ok(
  method: string,
  path: string,
  body?: Json,
  authorization: string = ADMIN,
): Promise<Json> {
  const r = await call(method, path, body, authorization);
  expect(r.status, `${method} ${path}: ${r.status} ${r.text}`).toBeLessThan(
    300,
  );
  return r.json;
}
function field(v: Json, k: string): Json | undefined {
  assert(isJsonObject(v), `not an object: ${JSON.stringify(v)}`);
  return v[k];
}
/** A string or number field, as text for a path or a header. */
function text(v: Json, k: string): string {
  const x = field(v, k);
  assert(
    typeof x === "string" || typeof x === "number",
    `${k}: ${JSON.stringify(x)}`,
  );
  return String(x);
}
async function user(login: string): Promise<string> {
  return `Bearer ${text(await ok("POST", "/api/users", { login }), "token")}`;
}

describe("forStranger", () => {
  it("drops people's business and keeps GitHub's public shapes", () => {
    const owner = { login: "org", type: "Organization" };
    expect(
      forStranger({
        full_name: "a/b",
        owner: { login: "a", type: "User" },
        grants: [{ login: "x" }],
        teams: [],
        role: "reader",
        permissions: { pull: true },
        statuses: [{ state: "success", creator: { login: "ci" } }],
        milestone: { title: "m", creator: { login: "a", chain: ["a"] } },
        user: { login: "bot", agent_owner: owner, creator: owner },
        commit: { on_behalf_of: "a", chain: ["a"], message: "m" },
      }),
    ).toEqual({
      full_name: "a/b",
      owner: { login: "a", type: "User" },
      grants: null,
      teams: null,
      role: "reader",
      permissions: { pull: true },
      statuses: [{ state: "success", creator: { login: "ci" } }],
      milestone: { title: "m", creator: { login: "a" } },
      user: { login: "bot" },
      commit: { message: "m" },
    });
  });
  it("leaves a role alone where it isn't on a repository", () => {
    expect(forStranger([{ name: "x", role: "admin", chain: 1 }])).toEqual([
      { name: "x", role: "admin", chain: 1 },
    ]);
  });
});

describe("a stranger on a public repository", () => {
  it("reads it without who has access, who owns an agent, or a role", async () => {
    const ina = await user("st-ina");
    await ok("POST", "/api/orgs", { login: "st-guild" }, ina);
    await ok(
      "POST",
      "/api/v3/orgs/st-guild/agents",
      { login: "st-triage" },
      ina,
    );
    await ok(
      "POST",
      "/api/repos",
      { owner: "st-ina", name: "site", visibility: "public" },
      ina,
    );
    await ok(
      "POST",
      "/api/repos",
      { owner: "st-ina", name: "den", visibility: "private" },
      ina,
    );
    const inv = await ok(
      "PUT",
      "/api/v3/repos/st-ina/site/collaborators/st-guild%2Fst-triage",
      { permission: "triage" },
      ina,
    );
    await ok(
      "PATCH",
      `/api/v3/users/st-guild%2Fst-triage/repository_invitations/${text(inv, "id")}`,
      undefined,
      ina,
    );
    const minted = await ok(
      "POST",
      "/api/v3/users/st-guild%2Fst-triage/tokens",
      {
        name: "t",
        permissions: { issues: "write", metadata: "read" },
        repositories: ["st-ina/site"],
        expires_at: null,
      },
      ina,
    );
    const bot = `Bearer ${text(minted, "token")}`;
    const issue = await ok(
      "POST",
      "/api/v3/repos/st-ina/site/issues",
      { title: "t" },
      ina,
    );
    const n = text(issue, "number");
    await ok(
      "POST",
      `/api/v3/repos/st-ina/site/issues/${n}/comments`,
      { body: "on it" },
      bot,
    );

    // Signed in, the agent's owner shows; signed out, it doesn't, nor anything else about people.
    const comments = `/api/v3/repos/st-ina/site/issues/${n}/comments`;
    expect(JSON.stringify(await ok("GET", comments, undefined, ina))).toContain(
      "agent_owner",
    );
    const anon = await call("GET", comments);
    expect(anon.status).toBe(200);
    expect(anon.text).toContain("on it");
    expect(anon.text).toContain("st-guild/st-triage");
    expect(anon.text).not.toContain("agent_owner");
    // The agent's own login names its owner, spelled out or in a URL; nothing else does.
    const bare = anon.text
      .replaceAll("st-guild/st-triage", "")
      .replaceAll("st-guild%2Fst-triage", "");
    expect(bare).not.toContain("st-guild");

    const repo = await call("GET", "/api/repos/st-ina%2Fsite");
    expect(repo.status).toBe(200);
    expect(field(repo.json, "full_name")).toBe("st-ina/site");
    expect(field(repo.json, "grants")).toBeNull();
    expect(field(repo.json, "teams")).toBeNull();

    // A private repository answers a stranger exactly as one that doesn't exist.
    const den = await call("GET", "/api/v3/repos/st-ina/den");
    const none = await call("GET", "/api/v3/repos/st-ina/nothing");
    expect(den.status).toBe(none.status);
    expect(den.text).toBe(none.text);

    // A repository's notifications are someone's own.
    const notes = "/api/v3/repos/st-ina/site/notifications";
    expect((await call("GET", notes)).status).toBe(401);
    expect((await call("PUT", notes, {})).status).toBe(401);
    expect((await call("GET", notes, undefined, ina)).status).toBe(200);
  });
});

describe("a signed-in outsider on a public repository", () => {
  it("sees the owner, not who else has access; anyone in the repository keeps the list", async () => {
    const own = await user("so-own");
    const out = await user("so-out");
    const rdr = await user("so-rdr");
    await ok("POST", "/api/orgs", { login: "so-org" }, own);
    await ok(
      "POST",
      "/api/repos",
      { owner: "so-org", name: "lib", visibility: "public" },
      own,
    );
    const inv = await ok(
      "PUT",
      "/api/v3/repos/so-org/lib/collaborators/so-rdr",
      { permission: "pull" },
      own,
    );
    await ok(
      "PATCH",
      `/api/v3/user/repository_invitations/${text(inv, "id")}`,
      undefined,
      rdr,
    );
    const detail = (who: string) =>
      ok("GET", "/api/repos/so-org%2Flib", undefined, who);
    const names = (v: Json | undefined) =>
      Array.isArray(v) ? v.map((g) => text(g, "name")) : v;

    // The outsider reads the repository but not its access lists.
    const o = await detail(out);
    expect(field(o, "full_name")).toBe("so-org/lib");
    expect(field(o, "grants")).toBeNull();
    expect(field(o, "teams")).toBeNull();
    const collab = await call(
      "GET",
      "/api/v3/repos/so-org/lib/collaborators",
      undefined,
      out,
    );
    expect(collab.status).toBe(403);
    expect(field(collab.json, "message")).toBe(
      "Must have push access to view repository collaborators.",
    );

    // An explicit reader is in the repository: direct grants, but not the org's teams.
    const r = await detail(rdr);
    expect(names(field(r, "grants"))).toEqual(["so-rdr"]);
    expect(field(r, "teams")).toBeNull();
    expect(
      (
        await call(
          "GET",
          "/api/v3/repos/so-org/lib/collaborators",
          undefined,
          rdr,
        )
      ).status,
    ).toBe(200);

    // The owner sees both.
    const w = await detail(own);
    expect(names(field(w, "grants"))).toEqual(["so-rdr"]);
    expect(Array.isArray(field(w, "teams"))).toBe(true);
  });
});
