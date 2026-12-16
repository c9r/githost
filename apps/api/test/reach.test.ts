// GET /api/v3/users/:agent/reach (rest/reach-ops.ts): what a comment box shows about an agent,
// judged for the viewer on the comment's repository, within its route's bound. The Account's and
// the Tenant's halves are tested in auth and repo; here, how api joins them.
import { describe, expect, it } from "vitest";
import { judge } from "../src/rest/reach-ops.ts";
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
      },
      exhausted: false,
      roles: { [MONA]: "admin", [SCOUT_ID]: "write" },
      ...reach,
    },
  });

describe("judging reach", () => {
  const base = { exhausted: false, here: "o/r", tree: false, writers: false };
  const live = (state: "running" | "asleep", repo: string | null) => ({
    state,
    goal: repo === null ? null : { repo, number: 1 },
  });

  it("names the state: exhausted, stopped, asleep, elsewhere, working", () => {
    expect(
      judge({ ...base, session: live("running", "o/r"), exhausted: true })
        .state,
    ).toBe("exhausted");
    expect(judge({ ...base, session: null }).state).toBe("stopped");
    expect(judge({ ...base, session: live("asleep", "x/y") }).state).toBe(
      "asleep",
    );
    expect(judge({ ...base, session: live("running", "x/y") }).state).toBe(
      "elsewhere",
    );
    expect(judge({ ...base, session: live("running", "O/R") }).state).toBe(
      "working",
    );
  });

  it("starts an asleep agent's box on now only for its tree", () => {
    expect(
      judge({ ...base, tree: true, session: live("asleep", null) }).default,
    ).toBe("now");
    expect(
      judge({ ...base, writers: true, session: live("asleep", null) }),
    ).toMatchObject({ mayNow: true, default: "send" });
  });
});

describe("GET /api/v3/users/:agent/reach", () => {
  it("its person: working here, the goal named with its title, now, manage; within the bound", async () => {
    const w = world();
    const r = await call(w, "GET", PATH, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({
      state: "working",
      goal: { repo: "acceptance/pin", number: 7, title: "Write the plan" },
      owner: "mona",
      funder: "mona",
      may_now: true,
      default: "now",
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

  it("a writer here is its teammate only where the agent writes too", async () => {
    const mate = world({
      roles: { [MONA]: "admin", [SCOUT_ID]: "write", [HUBOT]: "write" },
    });
    expect(
      (
        await call(mate, "GET", PATH, {
          auth: "Bearer " + mate.accounts.person.token,
        })
      ).body,
    ).toMatchObject({ may_now: true, default: "now", manage: false });
    // The agent reads only, or its chain caps it: not a teammate.
    for (const roles of [
      { [MONA]: "admin", [SCOUT_ID]: "read", [HUBOT]: "write" },
      { [MONA]: "read", [SCOUT_ID]: "write", [HUBOT]: "write" },
    ] as const) {
      const w = world({ roles });
      expect(
        (
          await call(w, "GET", PATH, {
            auth: "Bearer " + w.accounts.person.token,
          })
        ).body,
      ).toMatchObject({ may_now: false, default: "send" });
    }
  });

  it("a reader may only send; one who can't read the repository learns nothing", async () => {
    const reader = world({
      roles: { [MONA]: "admin", [SCOUT_ID]: "write", [HUBOT]: "read" },
    });
    expect(
      (
        await call(reader, "GET", PATH, {
          auth: "Bearer " + reader.accounts.person.token,
        })
      ).body,
    ).toMatchObject({ state: "working", may_now: false, default: "send" });
    const outsider = world();
    expect(
      (
        await call(outsider, "GET", PATH, {
          auth: "Bearer " + outsider.accounts.person.token,
        })
      ).status,
    ).toBe(404);
  });

  it("elsewhere names no goal and fetches no title; exhausted and stopped reach nobody now", async () => {
    const elsewhere = world({
      session: { state: "running", goal: { repo: "other/repo", number: 3 } },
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
      ).toMatchObject({ state, may_now: false, default: "send" });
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
