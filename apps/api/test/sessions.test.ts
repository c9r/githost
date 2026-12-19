// An agent's sessions over REST through api (src/rest/sessions-ops.ts): auth's session routes at
// the agent's Account on the caller's seal, main's shapes back, people by login; a route naming a
// session acts only when it is the live one.
import { describe, expect, it } from "vitest";
import { agentAccount } from "./agent-fakes.ts";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";
import { SESSION, sessionAccount } from "./session-fakes.ts";

const AGENT = "/api/v3/users/mona/scout/sessions";
const world = () => fakeWorld({ account: sessionAccount });
const toAccount = (w: ReturnType<typeof world>) =>
  w.sent
    .filter((s) => s.to === "account" && s.path !== "/rate/charge")
    .map((s) => [s.method, s.path]);

describe("REST v3 agent sessions", () => {
  it("lists the sessions in main's shape, people by login, Link to the next page", async () => {
    const w = world();
    const r = await call(w, "GET", AGENT + "?per_page=1", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      state: "asleep",
      session: SESSION,
      pruned_before: null,
      sessions: [
        {
          id: SESSION,
          agent: "mona/scout",
          started_by: "mona",
          goal_set_by: "mona",
          reported_usage: {
            models: [
              {
                model: "m",
                uncached_input_tokens: 6,
                cached_input_tokens: 5,
                output_tokens: 3,
              },
            ],
          },
        },
      ],
    });
    expect(r.headers.get("link")).toContain("before=1000");
    expect(toAccount(w)).toEqual([["GET", "/session/list?limit=1"]]);
  });

  it("reads one session by id, as the list shows it; 404 for one it hasn't", async () => {
    const w = world();
    const r = await call(w, "GET", AGENT + "/" + SESSION, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      id: SESSION,
      agent: "mona/scout",
      started_by: "mona",
      reported_usage: { activity: "idle" },
    });
    expect(toAccount(w)).toEqual([["GET", "/session/" + SESSION]]);
    const other = SESSION.slice(0, -1) + (SESSION.endsWith("0") ? "1" : "0");
    const none = await call(w, "GET", AGENT + "/" + other, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(none.status).toBe(404);
  });

  it("the agent's login in one segment reaches the same", async () => {
    const w = world();
    const r = await call(w, "GET", "/api/v3/users/mona%2Fscout/sessions", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it("starts, resuming unless fresh; a bad goal is refused before any call", async () => {
    const w = world();
    const r = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { goal: { repo: "acceptance/pin", number: 3 }, message: "hi" },
    });
    // Recorded, its runner's job still to queue.
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body).toMatchObject({
      state: "starting",
      agent: "mona/scout",
      pending: ["runner"],
    });
    expect(w.sent.find((s) => s.path === "/session")?.body).toEqual({
      runner: null,
      goal: { repo: "acceptance/pin", number: 3 },
      message: "hi",
      role: null,
      fresh: false,
      resume: true,
    });
    const bad = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { goal: { repo: "nope" } },
    });
    expect(bad.status).toBe(422);
    const badSize = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { size: "huge" },
    });
    expect(badSize.status).toBe(422);
    const badImage = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { image: "safari" },
    });
    expect(badImage.status).toBe(422);
    expect(toAccount(w)).toEqual([["POST", "/session"]]);
    // The same start asked again answers the session it started.
    const again = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { message: "same" },
    });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ state: "starting", pending: [] });
  });

  it("starts on githost's own container when asked by name, and refuses a runner that isn't one", async () => {
    const w = world();
    const r = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { runner: "githost" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(w.sent.find((s) => s.path === "/session")?.body).toMatchObject({
      runner: "githost",
    });
    const bad = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { runner: "laptop" },
    });
    expect(bad.status).toBe(422);
    expect(toAccount(w)).toEqual([["POST", "/session"]]);
  });

  it("passes a size and an image on to the start", async () => {
    const w = world();
    const r = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { size: "standard-4", image: "web" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(w.sent.find((s) => s.path === "/session")?.body).toMatchObject({
      size: "standard-4",
      image: "web",
    });
  });

  it("passes a model and an effort on to a start and a renew, null with them, and refuses what isn't a name", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const bad = await call(w, "POST", AGENT, { auth, body: { effort: 3 } });
    expect(bad.status).toBe(422);
    const body = { model: null, effort: "high" };
    for (const path of [AGENT, `${AGENT}/${SESSION}/renew`]) {
      const r = await call(w, "POST", path, { auth, body });
      expect(r.status, JSON.stringify(r.body)).toBe(202);
    }
    expect(
      w.sent.filter((s) => s.path === "/session" && s.method === "POST"),
    ).toMatchObject([{ body }, { body }]);
  });

  it("passes remote_control on to the start, and refuses one that isn't true or false", async () => {
    const w = world();
    const bad = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { remote_control: "yes" },
    });
    expect(bad.status).toBe(422);
    const r = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { remote_control: true },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(w.sent.find((s) => s.path === "/session")?.body).toMatchObject({
      remoteControl: true,
    });
  });

  it("acts on a named session only when it is the live one", async () => {
    const w = world();
    const other = "f".repeat(20);
    for (const act of ["cancel", "wake", "renew"]) {
      const r = await call(w, "POST", `${AGENT}/${other}/${act}`, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, act).toBe(404);
    }
    expect(toAccount(w)).toEqual([
      ["GET", "/session"],
      ["GET", "/session"],
      ["GET", "/session"],
    ]);
  });

  it("cancels, wakes, renews and sets the goal of the live session", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const stop = await call(w, "POST", `${AGENT}/${SESSION}/cancel`, { auth });
    expect(stop.status).toBe(202);
    expect(stop.body).toEqual({ id: SESSION, state: "stopping" });
    const wake = await call(w, "POST", `${AGENT}/${SESSION}/wake`, { auth });
    expect(wake.status).toBe(202);
    const renew = await call(w, "POST", `${AGENT}/${SESSION}/renew`, {
      auth,
      body: { message: "again" },
    });
    expect(renew.status).toBe(202);
    const goal = await call(w, "PATCH", `${AGENT}/${SESSION}`, {
      auth,
      body: { goal: null },
    });
    expect(goal.status).toBe(200);
    expect(goal.body).toMatchObject({ goal_version: 1, waking: true });
    expect(toAccount(w)).toEqual([
      ["GET", "/session"],
      ["DELETE", "/session"],
      ["GET", "/session"],
      ["POST", "/session/wake"],
      ["GET", "/session"],
      ["POST", "/session"],
      ["GET", "/session"],
      ["PUT", "/session/goal"],
    ]);
    expect(
      w.sent.filter((s) => s.path === "/session" && s.method === "POST")[0]
        ?.body,
    ).toMatchObject({ fresh: true, resume: false, message: "again" });
  });

  it("reads a transcript page, Link to the rest", async () => {
    const w = world();
    const r = await call(w, "GET", `${AGENT}/${SESSION}/transcript`, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-githost-transcript-complete")).toBe("false");
    expect(r.headers.get("link")).toContain("offset=16");
    const bad = await call(
      w,
      "GET",
      `${AGENT}/${SESSION}/transcript?offset=x`,
      {
        auth: "Bearer " + w.accounts.person.token,
      },
    );
    expect(bad.status).toBe(422);
  });

  it("downloads the whole transcript byte for byte once it's assembled, and says to wait until then (program#390)", async () => {
    const w = world();
    const r = await call(w, "GET", `${AGENT}/${SESSION}/transcript.jsonl`, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toBe('{"type":"user"}\n{"type":"assistant"}\n');
    expect(r.headers.get("content-disposition")).toBe(
      `attachment; filename="${SESSION}.jsonl"`,
    );
    expect(r.headers.get("x-githost-transcript-complete")).toBe("true");
    expect(toAccount(w).at(-1)).toEqual([
      "GET",
      `/transcripts/${SESSION}/whole`,
    ]);
    const waiting = fakeWorld({
      account: (s) =>
        s.path === `/transcripts/${SESSION}/whole`
          ? {
              status: 202,
              body: { ready: false, done: 5242880, of: 12582912, failed: null },
            }
          : sessionAccount(s),
    });
    const later = await call(
      waiting,
      "GET",
      `${AGENT}/${SESSION}/transcript.jsonl`,
      { auth: "Bearer " + waiting.accounts.person.token },
    );
    expect(later.status).toBe(202);
    expect(later.headers.get("retry-after")).toBe("3");
    expect(later.body).toMatchObject({ done: 5242880, of: 12582912 });
  });

  it("opens the download to no one without a credential, whatever key the URL carries", async () => {
    const w = world();
    const r = await call(
      w,
      "GET",
      `${AGENT}/${SESSION}/transcript.jsonl?key=k-1`,
    );
    expect(r.status).toBe(401);
    expect(toAccount(w)).toEqual([]);
  });

  it("takes the agent's usage report in main's terms, as auth's", async () => {
    const w = world();
    const r = await call(w, "POST", `/api/v3/user/sessions/${SESSION}/usage`, {
      auth: "Bearer " + w.accounts.agent.token,
      body: {
        turns: [
          {
            turn: "t1",
            state: "idle",
            at: "2026-12-15T00:00:00Z",
            usage: [{ model: "m", input_tokens: 7 }],
          },
        ],
      },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      exhausted: false,
      budget: { budget_usd: 5, spent_usd: 1 },
    });
    expect(w.sent.find((s) => s.path === "/session/usage")?.body).toEqual({
      session: SESSION,
      turns: [
        {
          turn: "t1",
          state: "idle",
          at: Date.parse("2026-12-15T00:00:00Z"),
          usage: [
            {
              model: "m",
              input: 7,
              output: 0,
              cacheCreation: 0,
              cacheRead: 0,
              cacheCreation1h: 0,
            },
          ],
        },
      ],
    });
  });

  it("says how fast the agent is spending, and since when its money is low", async () => {
    const w = fakeWorld({ account: agentAccount });
    const r = await call(w, "GET", "/api/v3/users/mona/scout/budget", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      pace: { usd_per_hour: 2, usd_last_day: 9.5 },
      low_since: "2023-11-14T22:13:20Z",
    });
    // Who it came from, and whose budget it spends from.
    const mona: unknown = expect.any(String);
    expect(Reflect.get(Object(r.body), "funded_by")).toEqual([
      { by: mona, usd: 3 },
      { by: null, usd: 2 },
    ]);
    expect(Reflect.get(Object(r.body), "spends_from")).toEqual(mona);
    // $3.50 left at $9.50 a day is a little under nine hours.
    const out: unknown = Reflect.get(Object(r.body), "runs_out_at");
    const hours = (Date.parse(String(out)) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(8.7);
    expect(hours).toBeLessThan(8.9);
  });

  it("gives what the agent spent on each goal, and what it spent with none as not said", async () => {
    const w = fakeWorld({ account: agentAccount });
    const r = await call(
      w,
      "GET",
      "/api/v3/users/mona/scout/usage/goals?per_page=5",
      { auth: "Bearer " + w.accounts.person.token },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(w.sent.some((s) => s.path === "/usage/goals?limit=5")).toBe(true);
    expect(r.body).toEqual({
      goals: [
        {
          goal: "acceptance/pin#3",
          spent_usd: 1.25,
          first_at: "2026-12-14T00:00:00Z",
          last_at: "2026-12-15T00:00:00Z",
        },
      ],
      others_usd: 0,
      not_said_usd: 0.5,
      total_usd: 1.75,
    });
  });

  it("gives the agent's use by day and model, its tokens by what they cost", async () => {
    const w = fakeWorld({ account: agentAccount });
    const r = await call(w, "GET", "/api/v3/users/mona/scout/usage?days=7", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(w.sent.some((s) => s.path === "/usage/days?days=7")).toBe(true);
    expect(r.body).toEqual({
      days: [
        {
          day: "2026-12-14",
          spent_usd: 1.5,
          models: [
            {
              model: "claude-opus-5-5",
              uncached_input_tokens: 40,
              cached_input_tokens: 40,
              output_tokens: 20,
            },
          ],
        },
      ],
    });
    const bad = await call(w, "GET", "/api/v3/users/mona/scout/usage?days=0", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(bad.status).toBe(422);
  });

  it("reads a retired agent as it was left, and writes to it never", async () => {
    const w = world();
    const gone = "/api/v3/users/mona/gone";
    const auth = "Bearer " + w.accounts.person.token;
    const listed = await call(w, "GET", gone + "/sessions", { auth });
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const b = fakeWorld({ account: agentAccount });
    const budget = await call(b, "GET", gone + "/budget", {
      auth: "Bearer " + b.accounts.person.token,
    });
    expect(budget.status, JSON.stringify(budget.body)).toBe(200);
    const started = await call(w, "POST", gone + "/sessions", {
      auth,
      body: { goal: { repo: "acceptance/pin", number: 3 }, message: "hi" },
    });
    expect(started.status).toBe(404);
  });

  it("refuses a stranger and an unknown agent", async () => {
    const w = world();
    expect((await call(w, "GET", AGENT, {})).status).toBe(401);
    const r = await call(w, "GET", "/api/v3/users/mona/nobody/sessions", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(404);
  });
});
