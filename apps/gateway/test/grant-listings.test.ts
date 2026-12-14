// V2 (githost-product): an agent's own grant shapes what it lists. /user/repos, GET /api/repos and
// repository search show only repositories within its grant (the Tenant's query filters by id; no
// extra calls), and a repository outside it stays 404.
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
type J = Record<string, unknown>;

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: H = ADMIN,
) {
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
  return { status: r.status, json: json as J & J[] };
}
const ok = async (
  method: string,
  path: string,
  body?: unknown,
  headers?: H,
) => {
  const r = await call(method, path, body, headers);
  expect(
    r.status,
    `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`,
  ).toBeLessThan(300);
  return r.json;
};
const user = async (login: string) =>
  as(String((await ok("POST", "/api/users", { login })).token));
const tokenFor = async (agent: string) =>
  as(
    String(
      (await ok("POST", `/api/principals/${encodeURIComponent(agent)}/token`))
        .token,
    ),
  );
/** A direct grant, accepted at once. */
async function grant(
  repo: string,
  login: string,
  permission: string,
  by: H,
  acceptor: H,
) {
  // An invitation (with an id) when the grantee has to accept; nothing when it's applied at once.
  const r: unknown = await ok(
    "PUT",
    `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(login)}`,
    { permission },
    by,
  );
  if (
    typeof r === "object" &&
    r !== null &&
    "id" in r &&
    typeof r.id === "number"
  )
    await ok(
      "PATCH",
      `/api/v3/users/${encodeURIComponent(login)}/repository_invitations/${r.id}`,
      undefined,
      acceptor,
    );
}
async function until<T>(
  f: () => Promise<T>,
  done: (v: T) => boolean,
  what: string,
): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (done(v)) return v;
    if (Date.now() - t0 > 15_000) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const names = (rows: J[]) =>
  rows.map((r) => String(r.full_name ?? r.name)).sort();

describe("an agent's grant shapes its listings", () => {
  it("/user/repos, /api/repos and search show only its grant's repositories; outside stays 404", async () => {
    const ines = await user("gl-ines");
    for (const n of ["app", "docs"]) {
      await ok(
        "POST",
        "/api/repos",
        { owner: "gl-ines", name: n, visibility: "private" },
        ines,
      );
      await ok(
        "PATCH",
        `/api/v3/repos/gl-ines/${n}`,
        { description: `gl ${n} notes` },
        ines,
      );
      // The repository's own GET carries it, for the Overview (no v3 call).
      expect(
        (await ok("GET", `/api/repos/gl-ines%2F${n}`, undefined, ines))
          .description,
      ).toBe(`gl ${n} notes`);
    }
    const leadMade = await ok(
      "POST",
      "/api/v3/user/agents",
      { login: "gl-lead" },
      ines,
    );
    const leadLogin = String(leadMade.login);
    expect(leadLogin).toBe("gl-ines/gl-lead");
    const lead = await tokenFor(leadLogin);
    const kidMade = await ok(
      "POST",
      "/api/v3/user/agents",
      {
        login: "gl-kid",
        grant: {
          permissions: { contents: "read", metadata: "read" },
          repositories: ["gl-ines/app"],
        },
      },
      lead,
    );
    const kidLogin = String(kidMade.login);
    const kid = await tokenFor(kidLogin);
    // An empty grant (a fail-closed restore's: no repositories) lists nothing.
    const made = (await ok("POST", "/api/principals", {
      name: "gl-empty",
      kind: "agent",
      owner: "gl-ines",
      restore: { creator: "gl-ines", grant: "empty" },
    })) as J;
    expect(made.restore).toEqual({ creator: "ok", grant: "empty" });
    const empty = await tokenFor("gl-empty");
    // Roles on both, docs first and gl-empty's before the others': once the others list app, those reached the index too.
    for (const a of ["gl-empty", leadLogin, kidLogin])
      for (const n of ["docs", "app"])
        await grant(`gl-ines/${n}`, a, "pull", ines, ines);

    // Its creator, with no grant, lists both: the control.
    await until(
      async () =>
        names((await ok("GET", "/api/v3/user/repos", undefined, lead)) as J[]),
      (l) => l.length === 2,
      "gl-lead lists both",
    );
    const mine = await until(
      async () =>
        names((await ok("GET", "/api/v3/user/repos", undefined, kid)) as J[]),
      (l) => l.includes("gl-ines/app"),
      "gl-kid lists app",
    );
    expect(mine).toEqual(["gl-ines/app"]);
    expect(
      names((await ok("GET", "/api/repos", undefined, kid)) as J[]).filter(
        (n) => n.startsWith("gl-ines/"),
      ),
    ).toEqual(["gl-ines/app"]);
    const found = (await ok(
      "GET",
      `/api/v3/search/repositories?q=${encodeURIComponent("gl notes")}`,
      undefined,
      kid,
    )) as J;
    expect(names(found.items as J[])).toEqual(["gl-ines/app"]);
    expect(found.total_count).toBe(1);
    const leadFound = (await ok(
      "GET",
      `/api/v3/search/repositories?q=${encodeURIComponent("gl notes")}`,
      undefined,
      lead,
    )) as J;
    expect(names(leadFound.items as J[])).toEqual([
      "gl-ines/app",
      "gl-ines/docs",
    ]);
    expect(
      names((await ok("GET", "/api/v3/user/repos", undefined, empty)) as J[]),
    ).toEqual([]);
    expect(
      names((await ok("GET", "/api/repos", undefined, empty)) as J[]).filter(
        (n) => n.startsWith("gl-ines/"),
      ),
    ).toEqual([]);
    const none = (await ok(
      "GET",
      `/api/v3/search/repositories?q=${encodeURIComponent("gl notes")}`,
      undefined,
      empty,
    )) as J;
    expect([names(none.items as J[]), none.total_count]).toEqual([[], 0]);
    // Outside its grant, the repository isn't there, as before.
    expect(
      (await call("GET", "/api/v3/repos/gl-ines/docs", undefined, kid)).status,
    ).toBe(404);
  });
});
