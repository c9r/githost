// Starting an agent on a runner (program projects/runner/notebooks/server.md): an act of its own,
// "started by X, goal Y, on runner Z", recorded on the session in the agent's Account DO; at most
// one live session per agent; the runner's answers reach the agent's record and its compact state,
// and the owner's list shows that state without fetching sessions.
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
type J = Record<string, unknown>;

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = ADMIN,
) {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  return {
    status: r.status,
    json: (text !== "" ? JSON.parse(text) : null) as J,
  };
}
async function ok(
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string>,
) {
  const r = await call(method, path, body, headers);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.json)}`).toBeLessThan(
    300,
  );
  return r.json;
}
const user = async (login: string) =>
  as(String((await ok("POST", "/api/users", { login }, ADMIN)).token));
const tokenFor = async (agent: string) =>
  as(
    String(
      (await ok("POST", `/api/principals/${agent}/token`, undefined, ADMIN))
        .token,
    ),
  );

/** A person, their agent, and their runner. */
async function setup(p: string, capacity = 2) {
  const person = await user(p);
  const agent = `${p}-agent`;
  await ok("POST", "/api/v3/user/agents", { login: agent }, person);
  const r = await ok(
    "POST",
    "/api/v3/user/runners",
    { name: "box", capacity },
    person,
  );
  return { person, agent, runnerId: String(r.id), runner: as(String(r.token)) };
}

const take = async (runner: Record<string, string>) =>
  (await ok("POST", "/api/runner/jobs/take", { wait: 0 }, runner))
    .job as J | null;
const ack = (runner: Record<string, string>, job: J, body: J) =>
  ok("POST", `/api/runner/jobs/${String(job.id)}/ack`, body, runner);
const sessions = async (who: Record<string, string>, agent: string) =>
  ok("GET", `/api/v3/users/${agent}/sessions`, undefined, who);
/** The agent's row in its person's list: its `session`, the compact state. */
async function listed(person: Record<string, string>, agent: string) {
  const rows: unknown = (
    await call("GET", "/api/v3/user/agents", undefined, person)
  ).json;
  if (!Array.isArray(rows)) throw new Error("the agents list isn't a list");
  for (const r of rows as unknown[])
    if (
      typeof r === "object" &&
      r !== null &&
      "login" in r &&
      r.login === agent
    )
      return "session" in r ? (r.session as J) : undefined;
  return undefined;
}

describe("starting an agent on a runner", () => {
  it("records who started it, its goal and words, on which runner; the runner's answers reach the agent and its owner's list", async () => {
    const { person, agent, runnerId, runner } = await setup("ss-maya");
    expect(await listed(person, agent)).toEqual({ state: "none", since: null });
    const s = await ok(
      "POST",
      `/api/v3/users/${agent}/sessions`,
      {
        runner: runnerId,
        goal: { repo: "ss-maya/notes", number: 7 },
        message: "Start with the index.",
      },
      person,
    );
    expect(s).toMatchObject({
      agent,
      runner: runnerId,
      state: "starting",
      started_by: "ss-maya",
      goal: { repo: "ss-maya/notes", number: 7 },
      message: "Start with the index.",
      renews: null,
    });
    const id = String(s.id);
    expect(id).toMatch(/^[0-9a-f]{20}$/);
    expect(await listed(person, agent)).toMatchObject({ state: "starting" });
    // One live session per agent.
    const again = await call(
      "POST",
      `/api/v3/users/${agent}/sessions`,
      { runner: runnerId },
      person,
    );
    expect(again.status).toBe(409);
    // The runner's job carries the start.
    const job = (await take(runner))!;
    expect(job).toMatchObject({
      kind: "start",
      agent: { login: agent },
      session: id,
      goal: { repo: "ss-maya/notes", number: 7 },
      message: "Start with the index.",
    });
    await ack(runner, job, {
      ok: true,
      native_id: "cc-1",
      workdir: "/w/agent",
    });
    const after = await sessions(person, agent);
    expect(after).toMatchObject({ state: "running", session: id });
    expect((after.sessions as J[])[0]).toMatchObject({
      id,
      state: "running",
      native_id: "cc-1",
      workdir: "/w/agent",
    });
    expect(await listed(person, agent)).toMatchObject({ state: "running" });
    // Asleep, as the runner says.
    await ok(
      "POST",
      `/api/runner/sessions/${id}/state`,
      { state: "asleep" },
      runner,
    );
    expect(await listed(person, agent)).toMatchObject({ state: "asleep" });
    // The agent reads its own sessions, but can't start itself.
    const self = await tokenFor(agent);
    expect((await sessions(self, agent)).state).toBe("asleep");
    // A wake, by its person.
    expect(
      (
        await call(
          "POST",
          `/api/v3/users/${agent}/sessions/${id}/wake`,
          undefined,
          person,
        )
      ).status,
    ).toBe(202);
    const w = (await take(runner))!;
    expect(w).toMatchObject({ kind: "wake", session: id });
    await ack(runner, w, { ok: true });
    expect(await listed(person, agent)).toMatchObject({ state: "running" });
    // Stop: stopping until the runner answers, then ended, with why.
    expect(
      (
        await call(
          "POST",
          `/api/v3/users/${agent}/sessions/${id}/stop`,
          undefined,
          person,
        )
      ).status,
    ).toBe(202);
    expect((await sessions(person, agent)).state).toBe("stopping");
    const st = (await take(runner))!;
    expect(st).toMatchObject({ kind: "stop", session: id });
    await ack(runner, st, { ok: true });
    const ended = await sessions(person, agent);
    expect(ended.state).toBe("none");
    expect((ended.sessions as J[])[0]).toMatchObject({
      state: "ended",
      ended_why: "stopped",
      ended_by: "ss-maya",
    });
    expect(await listed(person, agent)).toMatchObject({ state: "none" });
  });

  it("sets a live session's goal anew, as an act: an asleep one wakes to it, an ended one can't", async () => {
    const { person, agent, runnerId, runner } = await setup("ss-ines");
    const s = await ok(
      "POST",
      `/api/v3/users/${agent}/sessions`,
      { runner: runnerId, goal: { repo: "ss-ines/notes", number: 1 } },
      person,
    );
    const id = String(s.id);
    expect(s).toMatchObject({ goal_set_by: "ss-ines", goal_version: 0 });
    expect(s.goal_set_at).toBe(s.started_at);
    await ack(runner, (await take(runner))!, { ok: true });
    const path = `/api/v3/users/${agent}/sessions/${id}`;
    // Running: set, and no job; the session reads it at its next turn.
    expect((await call("PATCH", path, { message: "hi" }, person)).status).toBe(
      422,
    );
    const set = await ok(
      "PATCH",
      path,
      {
        goal: { repo: "ss-ines/notes", path: "TODO.md" },
        message: "Now this.",
      },
      person,
    );
    expect(set).toMatchObject({
      state: "running",
      goal: { repo: "ss-ines/notes", path: "TODO.md" },
      message: "Now this.",
      goal_set_by: "ss-ines",
      goal_version: 1,
      waking: false,
    });
    expect(await take(runner)).toBeNull();
    // A stranger is told there's no such agent.
    const stranger = await user("ss-olek");
    expect((await call("PATCH", path, { goal: null }, stranger)).status).toBe(
      404,
    );
    // Asleep: set, and woken to it.
    await ok(
      "POST",
      `/api/runner/sessions/${id}/state`,
      { state: "asleep" },
      runner,
    );
    expect(await ok("PATCH", path, { goal: null }, person)).toMatchObject({
      goal: null,
      message: null,
      goal_version: 2,
      waking: true,
    });
    const w = (await take(runner))!;
    expect(w).toMatchObject({ kind: "wake", session: id });
    await ack(runner, w, { ok: true });
    // Ended: refused.
    await call("POST", `${path}/stop`, undefined, person);
    await ack(runner, (await take(runner))!, { ok: true });
    expect((await call("PATCH", path, { goal: null }, person)).status).toBe(
      404,
    );
  });

  it("renews: the old session stops and the new one starts in its folder, on its runner", async () => {
    const { person, agent, runnerId, runner } = await setup("ss-ren");
    const goal = { repo: "ss-ren/notes", number: 3 };
    const s = await ok(
      "POST",
      `/api/v3/users/${agent}/sessions`,
      { runner: runnerId, goal },
      person,
    );
    await ack(runner, (await take(runner))!, { ok: true, native_id: "old" });
    const fresh = await ok(
      "POST",
      `/api/v3/users/${agent}/sessions/${String(s.id)}/renew`,
      { message: "Bring your record current first." },
      person,
    );
    // Left out, the goal carries over.
    expect(fresh).toMatchObject({
      state: "starting",
      renews: s.id,
      runner: runnerId,
      goal,
    });
    const job = (await take(runner))!;
    expect(job).toMatchObject({
      kind: "fresh",
      session: fresh.id,
      ends: s.id,
      goal,
      message: "Bring your record current first.",
    });
    await ack(runner, job, { ok: true, native_id: "new" });
    const all = (await sessions(person, agent)).sessions as J[];
    expect(all.map((x) => [x.id, x.state, x.ended_why, x.ended_by])).toEqual([
      [fresh.id, "running", null, null],
      [s.id, "ended", "renewed", "ss-ren"],
    ]);
    // A null goal clears it.
    const cleared = await ok(
      "POST",
      `/api/v3/users/${agent}/sessions/${String(fresh.id)}/renew`,
      { goal: null },
      person,
    );
    expect(cleared.goal).toBeNull();
    expect((await take(runner))!.goal).toBeUndefined();
  });

  it("only its person or chain may start it, and only on its owner's runner; a refused start leaves nothing live", async () => {
    const { person, agent, runnerId } = await setup("ss-own");
    const other = await setup("ss-other");
    // Someone else: as for no such agent.
    expect(
      (
        await call(
          "POST",
          `/api/v3/users/${agent}/sessions`,
          { runner: runnerId },
          other.person,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "GET",
          `/api/v3/users/${agent}/sessions`,
          undefined,
          other.person,
        )
      ).status,
    ).toBe(404);
    // Its person, on someone else's runner: refused, and nothing is left live.
    const wrong = await call(
      "POST",
      `/api/v3/users/${agent}/sessions`,
      { runner: other.runnerId },
      person,
    );
    expect(wrong.status).toBe(422);
    const after = await sessions(person, agent);
    expect(after.state).toBe("none");
    expect((after.sessions as J[])[0]).toMatchObject({
      state: "ended",
      ended_why: "refused by the runner: wrong-owner",
    });
    expect(await take(other.runner)).toBeNull();
    // Bad input.
    expect(
      (await call("POST", `/api/v3/users/${agent}/sessions`, {}, person))
        .status,
    ).toBe(422);
    expect(
      (
        await call(
          "POST",
          `/api/v3/users/${agent}/sessions`,
          { runner: runnerId, goal: { repo: "x" } },
          person,
        )
      ).status,
    ).toBe(422);
    // A person isn't started.
    expect(
      (
        await call(
          "POST",
          "/api/v3/users/ss-own/sessions",
          { runner: runnerId },
          person,
        )
      ).status,
    ).toBe(404);
    // Its own start now goes.
    expect(
      (
        await call(
          "POST",
          `/api/v3/users/${agent}/sessions`,
          { runner: runnerId },
          person,
        )
      ).status,
    ).toBe(201);
  });

  it("an agent starts an agent it made, on its person's runner", async () => {
    const { person, agent, runnerId, runner } = await setup("ss-tree");
    const lead = await tokenFor(agent);
    const sub = `${agent}-sub`;
    await ok(
      "POST",
      "/api/v3/user/agents",
      {
        login: sub,
        grant: { permissions: { contents: "read" }, repositories: [] },
      },
      lead,
    );
    const s = await ok(
      "POST",
      `/api/v3/users/${sub}/sessions`,
      { runner: runnerId },
      lead,
    );
    expect(s).toMatchObject({ agent: sub, started_by: agent });
    expect((await take(runner))!).toMatchObject({
      kind: "start",
      agent: { login: sub },
    });
    // The person sees it too, and its list row.
    expect((await sessions(person, sub)).state).toBe("starting");
  });
});
