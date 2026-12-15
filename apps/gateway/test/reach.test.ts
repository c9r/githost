// The reach read (src/runners/reach-routes.ts): what a comment box shows about an agent, judged
// for the viewer on the repository the comment is in, within a fixed subrequest ceiling.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { judge, REACH_CALLS } from "../src/runners/reach-routes";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
type H = Record<string, string>;
type J = Record<string, unknown>;
const as = (token: string): H => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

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
  return {
    status: r.status,
    json: (text !== "" ? JSON.parse(text) : {}) as J,
    cost: Number(r.headers.get("x-githost-subrequests")),
  };
}
async function ok(method: string, path: string, body: unknown, headers: H) {
  const r = await call(method, path, body, headers);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.json)}`).toBeLessThan(
    300,
  );
  return r.json;
}
const user = async (login: string) =>
  as(String((await ok("POST", "/api/users", { login }, ADMIN)).token));
/** A direct grant, accepted when it's an invitation. */
async function grant(
  repo: string,
  login: string,
  permission: string,
  by: H,
  acceptor: H,
) {
  const r = await ok(
    "PUT",
    `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(login)}`,
    { permission },
    by,
  );
  if (typeof r.id === "number")
    await ok(
      "PATCH",
      `/api/v3/users/${encodeURIComponent(login)}/repository_invitations/${r.id}`,
      undefined,
      acceptor,
    );
}
const reach = (agent: string, repo: string, who: H) =>
  call(
    "GET",
    `/api/v3/users/${encodeURIComponent(agent)}/reach?repo=${repo}`,
    undefined,
    who,
  );

describe("judging reach", () => {
  const base = { exhausted: false, here: "o/r", tree: false, writers: false };
  const live = (state: string, repo: string | null) => ({
    state,
    goal: repo === null ? null : { repo, number: 1 },
  });

  it("names the state: exhausted over everything, then stopped, asleep, elsewhere, working", () => {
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
    expect(judge({ ...base, session: live("starting", null) }).state).toBe(
      "working",
    );
  });

  it("lets its tree or a teammate reach it now, never a stopped or exhausted one", () => {
    for (const who of [{ tree: true }, { writers: true }]) {
      expect(
        judge({ ...base, ...who, session: live("running", "o/r") }),
      ).toMatchObject({
        mayNow: true,
        default: "now",
      });
      expect(judge({ ...base, ...who, session: null })).toMatchObject({
        mayNow: false,
        default: "send",
      });
      expect(
        judge({
          ...base,
          ...who,
          exhausted: true,
          session: live("running", "o/r"),
        }),
      ).toMatchObject({ mayNow: false, default: "send" });
    }
    expect(judge({ ...base, session: live("running", "o/r") })).toMatchObject({
      mayNow: false,
      default: "send",
    });
  });

  it("starts an asleep agent's box on now only for its tree: a wake spends someone else's budget", () => {
    expect(
      judge({ ...base, tree: true, session: live("asleep", null) }),
    ).toMatchObject({
      mayNow: true,
      default: "now",
    });
    expect(
      judge({ ...base, writers: true, session: live("asleep", null) }),
    ).toMatchObject({
      mayNow: true,
      default: "send",
    });
  });
});

describe("GET /users/:agent/reach", () => {
  it("judges each viewer on the comment's repository, names a goal here, and stays within its ceiling", async () => {
    const maya = await user("rc-maya");
    const agent = "rc-maya/rc-maya-agent";
    await ok("POST", "/api/v3/user/agents", { login: agent }, maya);
    const reg = await ok(
      "POST",
      "/api/v3/user/runners",
      { name: "box", capacity: 2 },
      maya,
    );
    await ok(
      "POST",
      "/api/v3/user/repos",
      { name: "notes", private: true },
      maya,
    );
    const issue = await ok(
      "POST",
      "/api/v3/repos/rc-maya/notes/issues",
      { title: "Write the plan" },
      maya,
    );
    const writer = await user("rc-wes");
    const reader = await user("rc-rea");
    const outsider = await user("rc-out");
    await grant("rc-maya/notes", "rc-wes", "push", maya, writer);
    await grant("rc-maya/notes", "rc-rea", "pull", maya, reader);

    // No live session: stopped, and nobody may reach it now.
    const stopped = await reach(agent, "rc-maya/notes", maya);
    expect(stopped.status, JSON.stringify(stopped.json)).toBe(200);
    expect(stopped.json).toEqual({
      state: "stopped",
      goal: null,
      owner: "rc-maya",
      funder: "rc-maya",
      may_now: false,
      default: "send",
      manage: true,
    });

    await ok(
      "POST",
      `/api/v3/users/${encodeURIComponent(agent)}/sessions`,
      {
        runner: String(reg.id),
        goal: { repo: "rc-maya/notes", number: issue.number },
      },
      maya,
    );
    const goal = {
      repo: "rc-maya/notes",
      number: issue.number,
      title: "Write the plan",
    };

    // Its person: manages it, may reach it now.
    expect((await reach(agent, "rc-maya/notes", maya)).json).toMatchObject({
      state: "working",
      goal,
      may_now: true,
      default: "now",
      manage: true,
    });

    // A writer where the agent can't write: not its teammate. The worst case all the same:
    // the viewer writes, so the agent's own role is read, and the goal's title is fetched.
    const notYet = await reach(agent, "rc-maya/notes", writer);
    expect(notYet.json).toMatchObject({
      state: "working",
      goal,
      may_now: false,
      manage: false,
    });
    expect(notYet.cost).toBeGreaterThan(0);
    expect(notYet.cost).toBeLessThanOrEqual(REACH_CALLS);

    // Once the agent writes here too, the writer is its teammate.
    await grant("rc-maya/notes", agent, "push", maya, maya);
    const mate = await reach(agent, "rc-maya/notes", writer);
    expect(mate.json).toMatchObject({
      may_now: true,
      default: "now",
      manage: false,
    });
    // Pinned at what it costs, authentication included: a change shows here first.
    expect(mate.cost).toBe(6);
    expect(mate.cost).toBeLessThanOrEqual(REACH_CALLS);

    // A reader sees it, but may only send.
    expect((await reach(agent, "rc-maya/notes", reader)).json).toMatchObject({
      state: "working",
      may_now: false,
      default: "send",
      manage: false,
    });

    // From another repository, its goal is elsewhere and isn't named.
    await ok("POST", "/api/v3/user/repos", { name: "site" }, maya);
    expect((await reach(agent, "rc-maya/site", maya)).json).toMatchObject({
      state: "elsewhere",
      goal: null,
      may_now: true,
      manage: true,
    });

    // Someone who can't read the repository learns nothing; no repo, or not an agent, is refused.
    expect((await reach(agent, "rc-maya/notes", outsider)).status).toBe(404);
    expect(
      (
        await call(
          "GET",
          `/api/v3/users/${encodeURIComponent(agent)}/reach`,
          undefined,
          maya,
        )
      ).status,
    ).toBe(422);
    expect((await reach("rc-wes", "rc-maya/notes", maya)).status).toBe(404);
    expect(
      (
        await call(
          "GET",
          `/api/v3/users/${encodeURIComponent(agent)}/reach?repo=rc-maya/notes`,
          undefined,
          {},
        )
      ).status,
    ).toBe(401);
  });
});
