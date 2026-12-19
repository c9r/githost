// REST v3's forks through api: the create's 202 on S(api, create), and the list's page.
import { describe, expect, it } from "vitest";
import type * as Reads from "@githost/repo/reads";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

describe("forks", () => {
  it("forks with repo's service on S(api, create), answering 202 with the repository", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/repos/acceptance/pin/forks", {
      auth: "Bearer " + w.accounts.person.token,
      body: { name: "pin-fork", default_branch_only: true },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body).toMatchObject({ id: 501, full_name: "acceptance/pin" });
    const made = w.sent.find((s) => s.to === "repo-service");
    expect(made?.path).toBe("/forks");
    expect(made?.body).toMatchObject({
      parent: { id: 501 },
      name: "pin-fork",
      defaultBranchOnly: true,
    });
  });

  it("forks an owned agent's fork into its owner's account, as its own repositories go (an agent owns none)", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/repos/acceptance/pin/forks", {
      auth: "Bearer " + w.accounts.agent.token,
      body: { name: "pin-fork" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const made = w.sent.find((s) => s.to === "repo-service");
    expect(made?.body).toMatchObject({ owner: { id: 101 }, name: "pin-fork" });
    // A person's goes under their own account.
    const p = fakeWorld();
    await call(p, "POST", "/api/v3/repos/acceptance/pin/forks", {
      auth: "Bearer " + p.accounts.person.token,
      body: { name: "pin-fork" },
    });
    expect(p.sent.find((s) => s.to === "repo-service")?.body).toMatchObject({
      owner: { id: 102 },
    });
  });

  it("reads no body as an empty one, as gh's fork sends it", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/repos/acceptance/pin/forks", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(w.sent.find((s) => s.to === "repo-service")?.path).toBe("/forks");
  });

  it("still refuses a body that isn't JSON", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/repos/acceptance/pin/forks", {
      auth: "Bearer " + w.accounts.person.token,
      raw: "{",
    });
    expect(r.status).toBe(400);
  });

  it("refuses a fork to an anonymous caller, asking repo nothing", async () => {
    const w = fakeWorld();
    const r = await call(w, "POST", "/api/v3/repos/acceptance/pin/forks", {
      body: {},
    });
    expect(r.status).toBe(401);
    expect(w.sent.filter((s) => s.to === "repo-service")).toEqual([]);
  });

  it("lists the forks as minimal repositories marked fork, each as it is now", async () => {
    // Pin's other forks as the directory has them now, each made under acceptance: a private one
    // transferred to octo-org, a public one transferred to mona and renamed, and a public one made
    // private since (504, still acceptance's), and a private one renamed since (505), which the
    // parent lists to the caller as its maker. The caller reads 501 and 503 (repo's readable).
    const reads = (
      repoId: number,
      ownerId: number,
      ownerLogin: string,
      name: string,
    ) => ({
      asked: ownerLogin + "/" + name,
      repo: {
        repoId,
        name,
        ownerId,
        ownerLogin,
        visibility: "public" as const,
        createdAt: 1,
        description: null,
        defaultBranch: "main",
        parentId: 501,
        updatedAt: 2,
        pushedAt: null,
        lastPush: null,
        refs: 1,
        openPulls: 0,
        role: "read" as const,
      },
    });
    const w = fakeWorld({
      repos: [
        { id: 502, owner_id: 3, name: "pin-private" },
        { id: 503, owner_id: 101, name: "renamed" },
        { id: 504, owner_id: 1, name: "pin-hidden" },
        { id: 505, owner_id: 1, name: "pin-renamed" },
      ],
      service: (s) =>
        s.method === "POST" && s.path === "/reads/readable"
          ? {
              status: 200,
              body: {
                asOf: 0,
                unread: { names: [], ids: [] },
                found: [
                  reads(501, 1, "acceptance", "pin"),
                  reads(503, 101, "mona", "renamed"),
                ],
              } satisfies Reads.ReadableAnswer,
            }
          : undefined,
    });
    const r = await call(w, "GET", "/api/v3/repos/acceptance/pin/forks", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // 502 was private and made under acceptance; transferred to octo-org, neither its maker nor its
    // old owner sees it any more. 503, public, is listed where it lives now. 504's row says public,
    // but the caller doesn't read it now: it was made private since, and isn't listed.
    expect(r.body).toMatchObject([
      { id: 501, full_name: "acceptance/pin", fork: true, private: false },
      {
        id: 503,
        full_name: "mona/renamed",
        owner: { login: "mona", id: 101 },
        fork: true,
      },
      // The maker, no longer reading it, sees it as it made it: not the name it has now.
      { id: 505, full_name: "acceptance/pin-made", private: true, fork: true },
    ]);
    expect((r.body as unknown[]).length).toBe(3);
    expect(r.headers.get("link")).toBeNull();
    expect(
      (
        await call(w, "GET", "/api/v3/repos/acceptance/pin/forks?sort=oldest", {
          auth: "Bearer " + w.accounts.person.token,
        })
      ).status,
    ).toBe(422);
  });

  it("syncs a fork's branch, answering GitHub's merge-upstream", async () => {
    const w = fakeWorld();
    const r = await call(
      w,
      "POST",
      "/api/v3/repos/acceptance/pin/merge-upstream",
      {
        auth: "Bearer " + w.accounts.person.token,
        body: { branch: "main" },
      },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({
      message: "This branch is not behind the upstream acceptance:main.",
      merge_type: "none",
      base_branch: "acceptance:main",
    });
  });
});
