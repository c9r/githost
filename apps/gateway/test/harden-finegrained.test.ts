// Fine-grained tokens outside repositories (program project/managed, hardening.md): refused on
// every account- and org-level write but creating a repository (GitHub's rule: repositories
// "all" and administration: write); repository lists and the legacy feeds narrowed to the
// token's repositories; legacy code-bearing reads need contents:read.
import { SELF, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { JsonObject } from "../src/json";

const ADMIN = "Bearer test-admin";
const A = "a".repeat(40);

/** The answer's JSON is read as `T` (an object unless a call says otherwise). */
async function call<T = JsonObject>(
  method: string,
  path: string,
  auth: string,
  body?: unknown,
) {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers: {
      authorization: auth,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  let json: unknown = null;
  try {
    json = text !== "" ? JSON.parse(text) : null;
  } catch {
    json = { text };
  }
  return { status: r.status, json: json as T };
}

/** The cross-repository index is fed by queues: poll until `ok` holds (or 10 s pass). */
async function until<T>(
  f: () => Promise<T>,
  ok: (v: T) => boolean,
): Promise<T> {
  const end = Date.now() + 10_000;
  for (;;) {
    const v = await f();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

const ORG = "fgorg";
let owner: string; // the org owner's full-access token
let ro: string; // a read-only token for fgorg/one only

async function mint(
  permissions: Record<string, string>,
  repositories?: string[] | "all",
): Promise<string> {
  const r = await call("POST", "/api/v3/user/tokens", owner, {
    name: "t",
    permissions,
    ...(repositories !== undefined ? { repositories } : {}),
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return bearer(r.json);
}

/** A created token's Authorization value (the answer carries `token`, or the test fails here). */
function bearer(json: JsonObject): string {
  if (typeof json.token !== "string")
    throw new Error(`no token: ${JSON.stringify(json)}`);
  return `Bearer ${json.token}`;
}

const refused = (r: { status: number; json: JsonObject }, what: string) => {
  expect(r.status, `${what}: ${JSON.stringify(r.json)}`).toBe(403);
  expect(r.json.message ?? r.json.error, what).toMatch(
    /^fine-grained tokens can't .*; use a session or a full-access token$/,
  );
};

beforeAll(async () => {
  owner = bearer(
    (await call("POST", "/api/users", ADMIN, { login: "fgo" })).json,
  );
  expect(
    (await call("POST", "/api/users", ADMIN, { login: "fgx" })).status,
  ).toBe(201);
  expect((await call("POST", "/api/orgs", owner, { login: ORG })).status).toBe(
    201,
  );
  for (const name of ["one", "two"])
    expect(
      (await call("POST", "/api/repos", owner, { owner: ORG, name })).status,
    ).toBe(201);
  expect(
    (await call("POST", `/api/v3/orgs/${ORG}/teams`, owner, { name: "t1" }))
      .status,
  ).toBe(201);
  ro = await mint({ metadata: "read", contents: "read", issues: "read" }, [
    `${ORG}/one`,
  ]);
});

describe("fine-grained tokens on account- and org-level writes", () => {
  it("refuses an org owner's one-repo read token everywhere outside the repository", async () => {
    refused(
      await call("PUT", `/api/v3/orgs/${ORG}/memberships/fgx`, ro, {
        role: "admin",
      }),
      "v3 membership",
    );
    refused(
      await call("PATCH", `/api/v3/orgs/${ORG}`, ro, {
        default_repository_permission: "admin",
      }),
      "v3 PATCH org",
    );
    refused(
      await call("PUT", `/api/v3/orgs/${ORG}/teams/t1/repos/${ORG}/two`, ro, {
        permission: "admin",
      }),
      "v3 team repo grant",
    );
    refused(
      await call("POST", `/api/v3/orgs/${ORG}/teams`, ro, { name: "t2" }),
      "v3 team create",
    );
    refused(
      await call("POST", "/api/v3/user/repos", ro, { name: "mine" }),
      "v3 POST /user/repos",
    );
    refused(
      await call("POST", `/api/v3/orgs/${ORG}/repos`, ro, { name: "three" }),
      "v3 POST /orgs/:org/repos",
    );
    refused(
      await call("POST", "/api/v3/user/agents", ro, { login: "fg-bot" }),
      "v3 agent create",
    );
    refused(
      await call("POST", "/api/repos", ro, { owner: ORG, name: "three" }),
      "legacy POST /api/repos",
    );
    refused(
      await call("PUT", `/api/orgs/${ORG}/members/fgx`, ro, { role: "owner" }),
      "legacy org member",
    );
    refused(
      await call("PATCH", `/api/orgs/${ORG}`, ro, { baseRole: "admin" }),
      "legacy PATCH org",
    );
    refused(
      await call("POST", `/api/orgs/${ORG}/teams`, ro, { name: "t3" }),
      "legacy team create",
    );
    refused(
      await call("POST", "/api/orgs", ro, { login: "fg-new-org" }),
      "legacy org create",
    );
    refused(
      await call("POST", "/api/principals/fgo/token", ro),
      "legacy token rotation",
    );
    // Nothing changed.
    expect(
      (await call("GET", `/api/v3/orgs/${ORG}/memberships/fgx`, owner)).status,
    ).toBe(404);
    expect(
      (await call("GET", `/api/v3/orgs/${ORG}`, owner)).json
        .default_repository_permission,
    ).toBe("read");
    // Reads outside the repository stay as they were.
    expect((await call("GET", "/api/v3/user", ro)).json.login).toBe("fgo");
    expect((await call("GET", `/api/v3/orgs/${ORG}`, ro)).status).toBe(200);
  });

  it("still lets a full-access token make the same changes", async () => {
    expect(
      (
        await call("PUT", `/api/v3/orgs/${ORG}/memberships/fgx`, owner, {
          role: "member",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("PATCH", `/api/v3/orgs/${ORG}`, owner, {
          default_repository_permission: "read",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          "PUT",
          `/api/v3/orgs/${ORG}/teams/t1/repos/${ORG}/two`,
          owner,
          { permission: "pull" },
        )
      ).status,
    ).toBe(204);
    expect(
      (await call("POST", "/api/v3/user/repos", owner, { name: "full-mine" }))
        .status,
    ).toBe(201);
    expect(
      (
        await call("POST", "/api/repos", owner, {
          owner: ORG,
          name: "full-three",
        })
      ).status,
    ).toBe(201);
    expect(
      (await call("POST", `/api/orgs/${ORG}/teams`, owner, { name: "t4" }))
        .status,
    ).toBe(201);
  });

  it('creates repositories only with repositories "all" and administration: write', async () => {
    const creator = await mint(
      { metadata: "read", administration: "write" },
      "all",
    );
    expect(
      (await call("POST", "/api/v3/user/repos", creator, { name: "fg-made" }))
        .status,
    ).toBe(201);
    expect(
      (
        await call("POST", `/api/v3/orgs/${ORG}/repos`, creator, {
          name: "fg-made-org",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call("POST", "/api/repos", creator, {
          owner: ORG,
          name: "fg-made-legacy",
        })
      ).status,
    ).toBe(201);
    // The opt-in is creation only: the same token changes nothing else.
    refused(
      await call("PUT", `/api/v3/orgs/${ORG}/memberships/fgx`, creator, {
        role: "admin",
      }),
      "creator token, membership",
    );
    refused(
      await call("POST", `/api/orgs/${ORG}/teams`, creator, { name: "t5" }),
      "creator token, legacy team",
    );

    const listed = await mint(
      { metadata: "read", contents: "read", administration: "write" },
      [`${ORG}/one`],
    );
    const noAdmin = await mint({ metadata: "read", contents: "write" }, "all");
    for (const { t, what } of [
      { t: listed, what: "a repository list" },
      { t: noAdmin, what: "no administration: write" },
    ]) {
      refused(
        await call("POST", "/api/v3/user/repos", t, { name: "nope" }),
        `user repos, ${what}`,
      );
      refused(
        await call("POST", `/api/v3/orgs/${ORG}/repos`, t, { name: "nope" }),
        `org repos, ${what}`,
      );
      refused(
        await call("POST", "/api/repos", t, { owner: ORG, name: "nope" }),
        `legacy repos, ${what}`,
      );
      // A fork is a repository creation too (reading the parent is can()'s).
      refused(
        await call("POST", `/api/v3/repos/${ORG}/one/forks`, t, {}),
        `fork, ${what}`,
      );
    }
  });
});

describe("fine-grained tokens on lists and feeds", () => {
  it("lists only the token's repositories", async () => {
    type Repos = { full_name: string }[];
    const list = (path: string, auth: string) => call<Repos>("GET", path, auth);
    const names = (r: { json: Repos }) =>
      r.json.map((x) => x.full_name.toLowerCase()).sort();
    // The Index is fed by queues: wait until the full credential sees both.
    await until(
      () => list("/api/v3/user/repos?per_page=100", owner),
      (r) => names(r).includes(`${ORG}/two`),
    );
    expect(
      names(await list("/api/v3/user/repos?per_page=100", owner)),
    ).toContain(`${ORG}/two`);
    expect(names(await list("/api/v3/user/repos?per_page=100", ro))).toEqual([
      `${ORG}/one`,
    ]);
    expect(
      names(await list(`/api/v3/orgs/${ORG}/repos?per_page=100`, ro)),
    ).toEqual([`${ORG}/one`]);
    expect(
      names(await list(`/api/v3/users/${ORG}/repos?per_page=100`, ro)),
    ).toEqual([`${ORG}/one`]);
    expect(
      (await call<{ name: string }[]>("GET", "/api/repos", ro)).json.map((x) =>
        x.name.toLowerCase(),
      ),
    ).toEqual([`${ORG}/one`]);
  });

  it("shows nothing of another repository in the legacy feeds", async () => {
    for (const r of ["one", "two"])
      expect(
        (
          await call("POST", `/api/v3/repos/${ORG}/${r}/issues`, owner, {
            title: `in ${r}`,
          })
        ).status,
      ).toBe(201);
    type Feed = { events: { repo: string }[] };
    const feed = (path: string, auth: string) => call<Feed>("GET", path, auth);
    const repos = (r: { json: Feed }) =>
      new Set(r.json.events.map((e) => e.repo.toLowerCase()));
    await until(
      () => feed("/api/events?last=200", owner),
      (r) => repos(r).has(`${ORG}/two`) && repos(r).has(`${ORG}/one`),
    );
    const mine = await feed("/api/events?last=200", ro);
    expect(mine.status).toBe(200);
    expect([...repos(mine)]).toEqual([`${ORG}/one`]);
    expect(
      (await call("GET", `/api/events?repo=${ORG}/two&last=50`, ro)).json
        .events,
    ).toEqual([]);
    expect([
      ...repos(await feed("/api/agents/fgo/activity?last=200", ro)),
    ]).toEqual([`${ORG}/one`]);
    // The feed's agent filter matches the login under any casing.
    expect([
      ...repos(await feed("/api/agents/FGO/activity?last=200", ro)),
    ]).toEqual([`${ORG}/one`]);
    const pulls = await call<{ pulls: { repo: string }[] }>(
      "GET",
      "/api/pulls?state=all&limit=100",
      ro,
    );
    expect(pulls.status).toBe(200);
    expect(
      pulls.json.pulls.every((x) => x.repo.toLowerCase() === `${ORG}/one`),
    ).toBe(true);
    // The old cross-repository list was removed in v0.3.0.
    expect(
      (await call("GET", "/api/reviews?state=all&limit=100", ro)).status,
    ).toBe(404);
  });
});

describe("legacy code-bearing repository reads", () => {
  it("need contents:read, as on /api/v3", async () => {
    const { review } = await repoStub(env, `${ORG}/one`).propose(
      { repo: `${ORG}/one`, name: "fgo", kind: "human" },
      {
        target: "refs/heads/main",
        topic: "",
        head: A,
        title: "t",
        description: null,
        reason: "push",
        association: "OWNER",
      },
    );
    const issuesOnly = await mint({ metadata: "read", issues: "read" }, [
      `${ORG}/one`,
    ]);
    const R = `/api/repos/${encodeURIComponent(`${ORG}/one`)}`;
    // The old review read (removed in v0.3.0) answers 404 to any credential.
    expect(
      (await call("GET", `${R}/reviews/${review.id}`, issuesOnly)).status,
    ).toBe(404);
    expect((await call("GET", `${R}/reviews/${review.id}`, owner)).status).toBe(
      404,
    );
    for (const path of [`${R}/refs`, `${R}/log`]) {
      const r = await call("GET", path, issuesOnly);
      expect(r.status, `${path}: ${JSON.stringify(r.json)}`).toBe(403);
      expect(r.json.error).toMatch(/contents:read/);
    }
    expect((await call("GET", R, issuesOnly)).status).toBe(200);
    expect((await call("GET", `${R}/refs`, ro)).status).toBe(200);
    expect((await call("GET", `${R}/log`, ro)).status).toBe(200);
  });
});
