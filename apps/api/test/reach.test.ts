// GET /api/v3/users/:agent/reach (rest/reach-ops.ts): what a comment box shows about an agent,
// judged for the viewer on the comment's repository, within its route's bound. The Account's and
// the Tenant's halves are tested in auth and repo; here, how api joins them.
import { describe, expect, it } from "vitest";
import { stateOf } from "@githost/rest/reach";
import { API_ROUTES } from "../src/routes.ts";
import { SCOUT_ID, fakeWorld, type FakeReach } from "./fakes.ts";
import { call } from "./http.ts";

const PATH = "/api/v3/users/mona%2Fscout/reach?repo=acceptance/pin";
const MONA = 101;
const HUBOT = 102;
const bound =
  API_ROUTES.find(
    (r) => r.method === "GET" && r.path === "/api/v3/users/:agent/reach",
  )?.subrequests ?? 0;

const world = (reach: Partial<FakeReach> = {}) =>
  fakeWorld({
    reach: {
      session: {
        state: "running",
        goal: { repo: "acceptance/pin", number: 7 },
        machine: false,
      },
      exhausted: false,
      roles: { [MONA]: "admin", [SCOUT_ID]: "write" },
      ...reach,
    },
  });

describe("judging reach", () => {
  const base = { exhausted: false, here: "o/r" };
  const live = (state: "running" | "asleep", repo: string | null) => ({
    state,
    goal: repo === null ? null : { repo, number: 1 },
    machine: false,
  });

  it("names the state: exhausted, stopped, asleep, elsewhere, working", () => {
    expect(
      stateOf({ ...base, session: live("running", "o/r"), exhausted: true }),
    ).toBe("exhausted");
    expect(stateOf({ ...base, session: null })).toBe("stopped");
    expect(stateOf({ ...base, session: live("asleep", "x/y") })).toBe("asleep");
    expect(stateOf({ ...base, session: live("running", "x/y") })).toBe(
      "elsewhere",
    );
    expect(stateOf({ ...base, session: live("running", "O/R") })).toBe(
      "working",
    );
    // On a person's own machine: githost can't wake it there, though running it works as any does.
    const own = (state: "running" | "asleep") =>
      stateOf({ ...base, session: { ...live(state, "o/r"), machine: true } });
    expect([own("asleep"), own("running")]).toEqual(["away", "working"]);
  });
});

describe("GET /api/v3/users/:agent/reach", () => {
  it("its person: working here, the goal named with its title, manage; within the bound", async () => {
    const w = world();
    const r = await call(w, "GET", PATH, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({
      login: "mona/scout",
      state: "working",
      goal: { repo: "acceptance/pin", number: 7, title: "Write the plan" },
      owner: "mona",
      funder: "mona",
      manage: true,
    });
    // The worst case: every call, the title's included.
    expect(w.subrequests()).toBeLessThanOrEqual(bound);
    expect(w.sent.map((s) => s.to)).toEqual([
      "auth",
      "directory",
      "account",
      "directory",
      "tenant",
      "repo",
    ]);
  });

  it("tells whoever writes there, where the agent has a role, and one who can't read it nothing", async () => {
    for (const role of ["write", "admin"] as const) {
      const w = world({
        roles: { [MONA]: "admin", [SCOUT_ID]: "read", [HUBOT]: role },
      });
      const r = await call(w, "GET", PATH, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.body, role).toEqual({
        login: "mona/scout",
        state: "working",
        goal: { repo: "acceptance/pin", number: 7, title: "Write the plan" },
        owner: "mona",
        funder: "mona",
        manage: false,
      });
    }
    const outsider = world();
    expect(
      (
        await call(outsider, "GET", PATH, {
          auth: "Bearer " + outsider.accounts.person.token,
        })
      ).status,
    ).toBe(404);
  });

  it("on a public repository, an agent that doesn't work there answers a stranger as a made-up name does", async () => {
    const at = async (
      agent: string,
      reach: Partial<FakeReach>,
    ): Promise<{ readonly status: number; readonly body: unknown }> => {
      const w = world({ open: true, roles: { [MONA]: "admin" }, ...reach });
      const r = await call(
        w,
        "GET",
        "/api/v3/users/" +
          encodeURIComponent(agent) +
          "/reach?repo=acceptance/pin",
        { auth: "Bearer " + w.accounts.person.token },
      );
      return { status: r.status, body: r.body };
    };
    const nobody = await at("mona/nobody", {});
    expect(nobody.status).toBe(404);
    expect(await at("mona/scout", {})).toEqual(nobody);
    // Its own grant leaves this repository out: it works nowhere here, whatever it was given.
    const roles = { [MONA]: "admin", [SCOUT_ID]: "write" } as const;
    expect(
      await at("mona/scout", {
        roles,
        grant: { repos: [999], refs: null, paths: null },
      }),
    ).toEqual(nobody);
    // Given a role there, or to someone who reads its sessions, it's told.
    expect((await at("mona/scout", { roles })).status).toBe(200);
    expect((await at("mona/scout", { sees: [HUBOT] })).status).toBe(200);
  });

  it("tells someone outside the same whatever is so: no state, funder or goal", async () => {
    for (const over of [
      {},
      { exhausted: true },
      { session: null },
      { session: { state: "asleep" as const, goal: null, machine: false } },
      { session: { state: "asleep" as const, goal: null, machine: true } },
    ])
      for (const there of [
        { roles: { [MONA]: "admin", [SCOUT_ID]: "write", [HUBOT]: "read" } },
        { open: true, roles: { [MONA]: "admin", [SCOUT_ID]: "read" } },
      ] as const) {
        const w = world({ ...over, ...there });
        const r = await call(w, "GET", PATH, {
          auth: "Bearer " + w.accounts.person.token,
        });
        expect(r.body).toEqual({
          login: "mona/scout",
          state: "uncertain",
          owner: "mona",
        });
        expect(w.subrequests()).toBeLessThanOrEqual(bound);
      }
  });

  it("elsewhere names no goal and fetches no title; exhausted and stopped say so", async () => {
    const elsewhere = world({
      session: {
        state: "running",
        goal: { repo: "other/repo", number: 3 },
        machine: false,
      },
    });
    const r = await call(elsewhere, "GET", PATH, {
      auth: "Bearer " + elsewhere.accounts.admin.token,
    });
    expect(r.body).toMatchObject({ state: "elsewhere", goal: null });
    expect(elsewhere.sent.some((s) => s.to === "repo")).toBe(false);
    for (const [over, state] of [
      [{ exhausted: true }, "exhausted"],
      [{ session: null }, "stopped"],
    ] as const) {
      const w = world(over);
      expect(
        (
          await call(w, "GET", PATH, {
            auth: "Bearer " + w.accounts.admin.token,
          })
        ).body,
      ).toMatchObject({ state });
    }
  });

  it("refuses the anonymous 401, no repo 422, and an unknown agent 404", async () => {
    const w = world();
    expect((await call(w, "GET", PATH)).status).toBe(401);
    expect(
      (
        await call(w, "GET", "/api/v3/users/mona%2Fscout/reach", {
          auth: "Bearer " + w.accounts.admin.token,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(
          w,
          "GET",
          "/api/v3/users/mona%2Fnobody/reach?repo=acceptance/pin",
          { auth: "Bearer " + w.accounts.admin.token },
        )
      ).status,
    ).toBe(404);
  });
});
