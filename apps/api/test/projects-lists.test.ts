// GitHub's REST lists of Projects (rest/projects-ops.ts getProjects): an owner's Projects, open and
// closed, newest number first, those the caller may see, paged by `after` and the Link header. The
// fake directory answers listedProjects as SQLite does (packages/directory/test/fixtures).
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type FakeWorld, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

/** The owner's Tenant on Projects: who the caller is to it. */
const standing =
  (s: "owner" | "outside") =>
  (sent: Sent): Answer | undefined =>
    sent.path === "/projects/standing"
      ? { status: 200, body: { standing: s } }
      : undefined;

interface Listed {
  readonly status: number;
  readonly numbers: readonly number[];
  readonly closed: readonly number[];
  /** The Link header's next page, its path and query. */
  readonly next: string | undefined;
  readonly body: unknown;
}

async function listed(
  w: FakeWorld,
  path: string,
  token: string = w.accounts.admin.token,
): Promise<Listed> {
  const r = await call(w, "GET", path, { auth: "Bearer " + token });
  const rows = Array.isArray(r.body)
    ? (r.body as { number: number; state: string }[])
    : [];
  const link = /<([^>]+)>; rel="next"/.exec(r.headers.get("link") ?? "");
  return {
    status: r.status,
    numbers: rows.map((p) => p.number),
    closed: rows.filter((p) => p.state === "closed").map((p) => p.number),
    next:
      link?.[1] === undefined
        ? undefined
        : new URL(link[1]).pathname + new URL(link[1]).search,
    body: r.body,
  };
}

// mona's Projects in the fake directory: 1 Board, 2 Secret plans (private), 3 Old road (closed),
// 4 Alpha.
describe("GET /users/{user}/projectsV2 and /orgs/{org}/projectsV2", () => {
  it("lists open and closed together, newest number first", async () => {
    const w = fakeWorld({ tenant: standing("owner") });
    const got = await listed(w, "/api/v3/users/mona/projectsV2");
    expect(got.status).toBe(200);
    expect(got.numbers).toEqual([4, 3, 2, 1]);
    expect(got.closed).toEqual([3]);
    expect(got.next).toBeUndefined();
  });

  it("hides a private Project from a stranger, and shows it to its owner", async () => {
    const w = fakeWorld({ tenant: standing("outside") });
    const stranger = await listed(
      w,
      "/api/v3/users/mona/projectsV2",
      w.accounts.person.token,
    );
    expect(stranger.numbers).toEqual([4, 3, 1]);
    expect(w.sent.filter((s) => s.to === "tenant").length).toBe(1);
    // mona herself, on a full credential: her own, with no Tenant asked.
    const before = w.sent.length;
    expect((await listed(w, "/api/v3/users/mona/projectsV2")).numbers).toEqual([
      4, 3, 2, 1,
    ]);
    expect(w.sent.slice(before).filter((s) => s.to === "tenant")).toEqual([]);
  });

  it("shows an organization's private Projects to its people only, as its Tenant says", async () => {
    const inside = fakeWorld({ tenant: standing("owner") });
    const outside = fakeWorld({ tenant: standing("outside") });
    for (const w of [inside, outside]) {
      const got = await listed(
        w,
        "/api/v3/orgs/acceptance/projectsV2",
        w.accounts.person.token,
      );
      expect(got.numbers).toEqual([1]);
    }
  });

  it("pages by the Link header's after, with no Project repeated or lost", async () => {
    const w = fakeWorld({ tenant: standing("owner") });
    const one = await listed(w, "/api/v3/users/mona/projectsV2?per_page=3");
    expect(one.numbers).toEqual([4, 3, 2]);
    expect(one.next).toMatch(/[?&]after=[A-Za-z0-9_-]+/);
    expect(one.next).toContain("per_page=3");
    const two = await listed(w, one.next ?? "");
    expect(two.numbers).toEqual([1]);
    expect(two.next).toBeUndefined();
  });

  it("refuses an older list's cursor, a Project's number, rather than answer another page", async () => {
    const w = fakeWorld({ tenant: standing("owner") });
    const got = await listed(w, "/api/v3/users/mona/projectsV2?after=3");
    expect(got.status).toBe(422);
    expect(JSON.stringify(got.body)).toContain("older list of projects");
    expect(
      (await listed(w, "/api/v3/users/mona/projectsV2?after=@@")).status,
    ).toBe(422);
  });
});
