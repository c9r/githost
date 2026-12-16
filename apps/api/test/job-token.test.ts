// A CI job's token (GITHUB_TOKEN) at api: opened here and never sent to auth, charged and checked
// live at its repository, its seal passed to that repository alone, and refused as no account is.
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import type { State as RateState } from "@githost/lib/ratelimit";
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type FakeWorld, type Sent } from "./fakes.ts";
import { call } from "./http.ts";
import { testServiceKeys } from "../../../packages/lib/test/fixtures/keys.ts";

const R = "/api/v3/repos/acceptance/pin";

async function jobSeal(
  over: { readonly kind?: "job" | "dispatch" } = {},
): Promise<string> {
  const key = await importSigningKey(testServiceKeys("repo"), {
    iss: "repo",
    ring: "service",
  });
  return await signClaims(key, {
    sub:
      over.kind === "dispatch"
        ? { kind: "dispatch", repoId: 501, dispatch: "d1" }
        : {
            kind: "job",
            repoId: 501,
            run: 1,
            job: 2,
            attempt: 1,
            perms: { issues: "write", contents: "write" },
          },
    aud: ["api", "repo"],
    exp: Date.now() + 60_000,
    rid: "job-test",
  });
}

const bucket = (used: number) => ({
  limit: 1000,
  used,
  remaining: 1000 - used,
  reset: 2_000_000_000,
});

const state = (refused: RateState["refused"] = null): RateState => ({
  core: bucket(refused === null ? 3 : 1000),
  graphql: bucket(0),
  web: { limit: 0, used: 0, remaining: 0, reset: 2_000_000_000 },
  resource: "core",
  refused,
  retryAfter: refused === null ? 0 : 60,
});

/** A world whose repository answers the job's charge with `rate`. */
const jobWorld = (
  rate: Answer = { status: 200, body: state() },
  repo?: (s: Sent) => Answer | undefined,
): FakeWorld =>
  fakeWorld({
    repo: (s) => (s.path === "/ci/job/rate" ? rate : repo?.(s)),
  });

const to = (w: FakeWorld) => w.sent.map((s) => s.to);

describe("a job's token", () => {
  it("is charged at its repository, never sent to auth, and its answer says GitHub's limit", async () => {
    const w = jobWorld();
    const seal = await jobSeal();
    const r = await call(w, "GET", "/api/v3/rate_limit", {
      auth: "Bearer " + seal,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.get("x-ratelimit-limit")).toBe("1000");
    expect(r.headers.get("x-ratelimit-remaining")).toBe("997");
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatchObject({
      to: "repo",
      name: "r501",
      authorization: "Bearer " + seal,
      body: { meter: { resource: "core", cost: 0, write: false }, late: false },
    });
  });

  it("writes to its repository on its own seal, by REST or Basic as git and gh send it", async () => {
    const seal = await jobSeal();
    for (const auth of [
      "Bearer " + seal,
      "Basic " + btoa("x-access-token:" + seal),
    ]) {
      const w = jobWorld(undefined, (s) =>
        s.path === "/commits"
          ? {
              status: 201,
              body: {
                commit: "c".repeat(40),
                tree: "d".repeat(40),
                old: null,
                blobs: {},
              },
            }
          : undefined,
      );
      const r = await call(w, "POST", R + "/files", {
        auth,
        body: {
          branch: "t",
          from: "main",
          edits: [{ path: "a.md", content: "a\n" }],
        },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const write = w.sent.find((s) => s.path === "/commits");
      expect(write?.authorization).toBe("Bearer " + seal);
      expect(to(w)).not.toContain("auth");
      expect(to(w)).not.toContain("account");
    }
  });

  it("is 403 for what's an account's, wherever it is, with nothing asked of auth", async () => {
    const auth = "Bearer " + (await jobSeal());
    for (const [method, path] of [
      ["GET", "/api/v3/user"],
      ["GET", "/api/v3/user/repos"],
      ["GET", "/api/v3/notifications"],
      ["GET", "/api/me"],
      ["POST", "/api/v3/user/repos"],
      ["POST", "/api/v3/orgs/acceptance/repos"],
      ["PUT", R + "/subscription"],
      ["PUT", R + "/actions/secrets/A"],
      ["GET", R + "/collaborators"],
      ["POST", R + "/decisions"],
    ] as const) {
      const w = jobWorld();
      const r = await call(w, method, path, {
        auth,
        ...(method === "GET" ? {} : { body: {} }),
      });
      expect([path, r.status]).toEqual([path, 403]);
      expect(to(w).filter((t) => t !== "repo" && t !== "directory")).toEqual(
        [],
      );
    }
  });

  it("is a bad credential once its job ends, past its limit 403, and any other seal refused", async () => {
    const auth = "Bearer " + (await jobSeal());
    const ended = jobWorld({
      status: 401,
      body: { type: "unauthenticated", message: "Bad credentials" },
    });
    const e = await call(ended, "GET", R + "/issues", { auth });
    expect([e.status, (e.body as { message: string }).message]).toEqual([
      401,
      "Bad credentials",
    ]);
    const over = await call(
      jobWorld({ status: 200, body: state("primary") }),
      "GET",
      R + "/issues",
      { auth },
    );
    expect(over.status).toBe(403);
    expect(over.headers.get("x-ratelimit-remaining")).toBe("0");
    const dispatch = jobWorld();
    const d = await call(dispatch, "GET", R + "/issues", {
      auth: "Bearer " + (await jobSeal({ kind: "dispatch" })),
    });
    expect(d.status).toBe(401);
    expect(dispatch.sent).toEqual([]);
    const forged = jobWorld();
    const f = await call(forged, "GET", R + "/issues", {
      auth: auth.slice(0, -6) + "AAAAAA",
    });
    expect(f.status).toBe(401);
    expect(forged.sent).toEqual([]);
  });

  it("is github-actions[bot] to GraphQL, and creates no repository there", async () => {
    const auth = "Bearer " + (await jobSeal());
    const w = jobWorld();
    const r = await call(w, "POST", "/api/graphql", {
      auth,
      body: { query: "{ viewer { login } }" },
    });
    expect(r.body).toEqual({
      data: { viewer: { login: "github-actions[bot]" } },
    });
    const create = await call(w, "POST", "/api/graphql", {
      auth,
      body: {
        query:
          'mutation { createRepository(input: {name: "x", visibility: PRIVATE}) { repository { name } } }',
      },
    });
    expect(JSON.stringify(create.body)).toContain("not accessible");
    expect(to(w)).not.toContain("repo-service");
  });
});
