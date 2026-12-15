// Runners (program projects/runner/notebooks/server.md): a person or org registers a runner and
// holds its credential; the runner takes, leases and acks jobs from its own queue, says when a
// session sleeps, and reconciles with a report. Each protocol call is the owner's Account DO and
// the runner's queue, one call each.
import { constructed } from "./construct";
import { gitIdentity } from "../src/accounts/git-identity";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runnerQueueStub } from "../src/env";
import {
  type RunnerQueue,
  serially,
  TELL_PER_ALARM,
} from "../src/runners/runner-queue";
import { lastInvocation } from "../src/budget";
import { CEILINGS } from "../src/ceilings";
import * as Q from "../src/runners/runner-queue-sql";
import { LEASE_MS, MAX_TRIES, type JobSpec } from "../src/runners/runners";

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
const user = async (login: string) =>
  String((await call("POST", "/api/users", { login })).json.token);

async function registered(login: string, capacity = 2) {
  const tok = await user(login);
  const r = await call(
    "POST",
    "/api/v3/user/runners",
    { name: "laptop", capacity },
    as(tok),
  );
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return {
    person: tok,
    id: String(r.json.id),
    runner: String(r.json.token),
    owner: login,
  };
}

/** A job's agent, with its git identity as githost gives it. */
const ag = (login: string) => ({
  login,
  ...gitIdentity({ login }, "localhost"),
});

const start = (agent: string, session: string): JobSpec => ({
  kind: "start",
  agent: ag(agent),
  session,
  goal: { repo: "o/r", number: 1 },
  message: "Begin.",
});

describe("registering a runner", () => {
  it("shows the credential once, lists and shows the runner, and removing it stops the credential", async () => {
    const { person, id, runner } = await registered("rn-maya");
    expect(runner).toMatch(/^ghn_[A-Za-z0-9_-]{43}rn-maya$/);
    const list = await call(
      "GET",
      "/api/v3/user/runners",
      undefined,
      as(person),
    );
    expect(list.json.total_count).toBe(1);
    const row = (list.json.runners as J[])[0]!;
    expect(row).toMatchObject({
      id,
      name: "laptop",
      kind: "local",
      capacity: 2,
      owner: "rn-maya",
    });
    expect(row).not.toHaveProperty("token");
    const shown = await call(
      "GET",
      `/api/v3/user/runners/${id}`,
      undefined,
      as(person),
    );
    expect(shown.json).toMatchObject({
      id,
      sessions: [],
      jobs: [],
      folders: [],
    });
    // The runner's own view of itself.
    const me = await call("GET", "/api/runner", undefined, as(runner));
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({
      id,
      capacity: 2,
      owner: { login: "rn-maya", type: "User" },
    });
    // Capacity is the person's to change.
    const p = await call(
      "PATCH",
      `/api/v3/user/runners/${id}`,
      { capacity: 3 },
      as(person),
    );
    expect(p.json.capacity).toBe(3);
    expect(
      (await call("GET", "/api/runner", undefined, as(runner))).json.capacity,
    ).toBe(3);
    // Removed: the credential stops at once, and the runner is gone from the list.
    expect(
      (
        await call(
          "DELETE",
          `/api/v3/user/runners/${id}`,
          undefined,
          as(person),
        )
      ).status,
    ).toBe(204);
    expect(
      (await call("GET", "/api/runner", undefined, as(runner))).status,
    ).toBe(401);
    expect(
      (await call("GET", "/api/v3/user/runners", undefined, as(person))).json
        .total_count,
    ).toBe(0);
  });

  it("refuses bad input and other people's runners", async () => {
    const { id } = await registered("rn-ana");
    const other = await user("rn-bo");
    expect(
      (await call("POST", "/api/v3/user/runners", { name: "" }, as(other)))
        .status,
    ).toBe(422);
    expect(
      (
        await call(
          "POST",
          "/api/v3/user/runners",
          { name: "x", capacity: 0 },
          as(other),
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await call(
          "POST",
          "/api/v3/user/runners",
          { name: "x", kind: "cloud" },
          as(other),
        )
      ).status,
    ).toBe(422);
    expect(
      (await call("GET", `/api/v3/user/runners/${id}`, undefined, as(other)))
        .status,
    ).toBe(404);
    expect(
      (await call("DELETE", `/api/v3/user/runners/${id}`, undefined, as(other)))
        .status,
    ).toBe(404);
  });

  it("a runner credential authenticates as no account, and no account token is a runner's", async () => {
    const { person, runner } = await registered("rn-cy");
    expect(
      (await call("GET", "/api/v3/user", undefined, as(runner))).status,
    ).toBe(401);
    expect(
      (await call("GET", "/api/runner", undefined, as(person))).status,
    ).toBe(401);
    expect((await call("GET", "/api/runner")).status).toBe(401);
    // A credential of the right shape for the right owner, but not one it issued.
    const forged = `ghn_${"A".repeat(43)}rn-cy`;
    expect(
      (await call("GET", "/api/runner", undefined, as(forged))).status,
    ).toBe(401);
  });

  it("an org's owners register the org's runners", async () => {
    const owner = await user("rn-org-owner");
    const org = await call("POST", "/api/orgs", { login: "rn-org" }, as(owner));
    expect(org.status, JSON.stringify(org.json)).toBeLessThan(300);
    const r = await call(
      "POST",
      "/api/v3/orgs/rn-org/runners",
      { name: "rack" },
      as(owner),
    );
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(String(r.json.token)).toMatch(/rn-org$/);
    const me = await call(
      "GET",
      "/api/runner",
      undefined,
      as(String(r.json.token)),
    );
    expect(me.json).toMatchObject({
      owner: { login: "rn-org", type: "Organization" },
    });
  });
});

describe("the runner protocol", () => {
  it("takes, leases and acks a job; a session sleeps and wakes; a stop ends it", async () => {
    const { owner, id, runner } = await registered("rn-dee");
    const q = await constructed(runnerQueueStub(env, id));
    expect(
      (await call("POST", "/api/runner/jobs/take", { wait: 0 }, as(runner)))
        .json,
    ).toEqual({ job: null });
    expect("id" in (await q.enqueue(start("rn-dee-a", "s-1"), owner))).toBe(
      true,
    );
    const took = await call(
      "POST",
      "/api/runner/jobs/take",
      { wait: 0 },
      as(runner),
    );
    const job = took.json.job as J;
    expect(job).toMatchObject({
      kind: "start",
      agent: ag("rn-dee-a"),
      session: "s-1",
      goal: { repo: "o/r", number: 1 },
      message: "Begin.",
    });
    expect(Number(job.lease_until)).toBeGreaterThan(Date.now());
    // Leased: not offered again.
    expect(
      (await call("POST", "/api/runner/jobs/take", { wait: 0 }, as(runner)))
        .json,
    ).toEqual({ job: null });
    const ack = await call(
      "POST",
      `/api/runner/jobs/${String(job.id)}/ack`,
      { ok: true, native_id: "n-1", workdir: "/w/a" },
      as(runner),
    );
    expect(ack.json).toEqual({
      job: { id: job.id, kind: "start", state: "done" },
      sessions: [{ session: "s-1", state: "running" }],
    });
    // A retried ack changes nothing.
    expect(
      (
        await call(
          "POST",
          `/api/runner/jobs/${String(job.id)}/ack`,
          { ok: true },
          as(runner),
        )
      ).json,
    ).toMatchObject({ sessions: [] });
    expect(
      (
        await call(
          "POST",
          "/api/runner/sessions/s-1/state",
          { state: "asleep" },
          as(runner),
        )
      ).json,
    ).toEqual({ session: "s-1", moved: true });
    expect(
      (
        await call(
          "POST",
          "/api/runner/sessions/nope/state",
          { state: "asleep" },
          as(runner),
        )
      ).status,
    ).toBe(404);
    // A wake: taken, the session runs again.
    await q.enqueue(
      {
        kind: "wake",
        agent: ag("rn-dee-a"),
        session: "s-1",
      },
      owner,
    );
    const wake = (
      await call("POST", "/api/runner/jobs/take", { wait: 0 }, as(runner))
    ).json.job as J;
    expect(wake.kind).toBe("wake");
    await call(
      "POST",
      `/api/runner/jobs/${String(wake.id)}/ack`,
      { ok: true },
      as(runner),
    );
    // A stop: stopping until acked, then ended.
    await q.enqueue(
      {
        kind: "stop",
        agent: ag("rn-dee-a"),
        session: "s-1",
      },
      owner,
    );
    const before = await q.view();
    expect(before!.sessions[0]).toMatchObject({ id: "s-1", state: "stopping" });
    const stop = (
      await call("POST", "/api/runner/jobs/take", { wait: 0 }, as(runner))
    ).json.job as J;
    const done = await call(
      "POST",
      `/api/runner/jobs/${String(stop.id)}/ack`,
      {
        ok: true,
        kept: [
          {
            repo: "o/r",
            ref: "refs/heads/ended/rn-dee-a/20261213T231500Z",
            sha: "a".repeat(40),
          },
        ],
      },
      as(runner),
    );
    expect(done.json.sessions).toEqual([{ session: "s-1", state: "ended" }]);
    expect((await q.view())!.sessions).toEqual([]);
  });

  it("a take waits for a job to be queued", async () => {
    const { owner, id, runner } = await registered("rn-eve");
    const waiting = call(
      "POST",
      "/api/runner/jobs/take",
      { wait: 20 },
      as(runner),
    );
    await new Promise((r) => setTimeout(r, 200));
    await (
      await constructed(runnerQueueStub(env, id))
    ).enqueue(start("rn-eve-a", "s-e"), owner);
    const r = await waiting;
    expect((r.json.job as J).session).toBe("s-e");
  });

  it("refuses a second live session for an agent, and jobs for sessions it doesn't hold", async () => {
    const { owner, id } = await registered("rn-fay");
    const q = await constructed(runnerQueueStub(env, id));
    await q.enqueue(start("rn-fay-a", "s-f1"), owner);
    expect(await q.enqueue(start("rn-fay-a", "s-f2"), owner)).toEqual({
      refused: "busy",
    });
    expect(await q.enqueue(start("rn-fay-b", "s-f1"), owner)).toEqual({
      refused: "session-exists",
    });
    expect(
      await q.enqueue(
        {
          kind: "stop",
          agent: ag("rn-fay-b"),
          session: "s-f1",
        },
        owner,
      ),
    ).toEqual({
      refused: "no-session",
    });
    expect(
      await q.enqueue(
        {
          kind: "wake",
          agent: ag("rn-fay-a"),
          session: "zz",
        },
        owner,
      ),
    ).toEqual({
      refused: "no-session",
    });
  });

  it("reconciles a report: unknown sessions, ones ended here, and running ones it left out", async () => {
    const { id, runner } = await registered("rn-gil", 3);
    await runInDurableObject(
      await constructed(runnerQueueStub(env, id)),
      (_q: RunnerQueue, state) => {
        const sql = state.storage.sql;
        const t = Date.now();
        for (const [agent, s] of [
          ["g-a", "s-a"],
          ["g-b", "s-b"],
          ["g-c", "s-c"],
        ] as const) {
          const j = Q.enqueue(sql, start(agent, s), t, Q.runner(sql)!.owner);
          const taken = Q.takeJob(sql, t);
          expect(taken?.session).toBe(s);
          Q.ackJob(sql, (j as { id: string }).id, { ok: true }, t);
        }
        // s-c ended here (the runner missed its stop somehow).
        Q.moveSession(sql, "s-c", "ended", t, { why: "test" });
      },
    );
    const r = await call(
      "POST",
      "/api/runner/report",
      {
        sessions: [
          { session: "s-a", agent: "g-a", state: "asleep" },
          { session: "s-c", agent: "g-c", state: "running" },
          { session: "s-x", agent: "g-x", state: "running" },
        ],
        folders: [{ agent: "g-a", bytes: 1000 }],
        disk_free: 5e9,
      },
      as(runner),
    );
    expect(r.json).toEqual({ stop: ["s-c"], unknown: ["s-x"] });
    const v = await (await constructed(runnerQueueStub(env, id))).view();
    // s-a asleep as reported; s-b, running here but left out there, asleep: its process exited.
    expect(v!.sessions.map((s) => [s.id, s.state])).toEqual([
      ["s-a", "asleep"],
      ["s-b", "asleep"],
    ]);
    expect(v!.folders).toMatchObject([{ agent: "g-a", bytes: 1000 }]);
    expect(v!.runner.diskFree).toBe(5e9);
    // Too large a report is refused whole.
    const big = await call(
      "POST",
      "/api/runner/report",
      {
        sessions: [],
        folders: Array.from({ length: 501 }, (_, i) => ({
          agent: `a${i}`,
          bytes: 1,
        })),
      },
      as(runner),
    );
    expect(big.status).toBe(413);
  });
});

describe("a runner that restarts", () => {
  it("a report older than a wake's lease leaves the waking session running until the wake is answered", async () => {
    const { id, runner } = await registered("rn-lea", 4);
    const states = async () =>
      (await runnerQueueStub(env, id).view())!.sessions.map((s) => [
        s.id,
        s.state,
      ]);
    await runInDurableObject(
      runnerQueueStub(env, id),
      (_q: RunnerQueue, state) => {
        const sql = state.storage.sql;
        const t = Date.now();
        const j = Q.enqueue(
          sql,
          start("l-a", "s-la"),
          t,
          Q.runner(sql)!.owner,
        ) as {
          id: string;
        };
        Q.takeJob(sql, t);
        Q.ackJob(sql, j.id, { ok: true, native_id: "n-la" }, t);
        Q.sessionState(sql, "s-la", "asleep", t);
        Q.enqueue(
          sql,
          { kind: "wake", agent: ag("l-a"), session: "s-la" },
          t,
          Q.runner(sql)!.owner,
        );
      },
    );
    // The wake is leased: the session runs again.
    const wake = (
      await call("POST", "/api/runner/jobs/take", { wait: 0 }, as(runner))
    ).json.job as J;
    expect(wake.kind).toBe("wake");
    expect(await states()).toEqual([["s-la", "running"]]);
    // A report the runner snapshotted before it took the wake says asleep: it changes nothing yet.
    const stale = {
      sessions: [{ session: "s-la", agent: "l-a", state: "asleep" }],
      folders: [],
    };
    await call("POST", "/api/runner/report", stale, as(runner));
    expect(await states()).toEqual([["s-la", "running"]]);
    // Answered, the wake is done; a later report's word stands again.
    await call(
      "POST",
      `/api/runner/jobs/${String(wake.id)}/ack`,
      { ok: true },
      as(runner),
    );
    await call("POST", "/api/runner/report", stale, as(runner));
    expect(await states()).toEqual([["s-la", "asleep"]]);
  });

  it("loses no asleep session to an empty report; only one it reports ended ends", async () => {
    const { id, runner } = await registered("rn-kai", 4);
    await runInDurableObject(
      await constructed(runnerQueueStub(env, id)),
      (_q: RunnerQueue, state) => {
        const sql = state.storage.sql;
        const t = Date.now();
        for (const [agent, s] of [
          ["k-a", "s-ka"],
          ["k-b", "s-kb"],
          ["k-c", "s-kc"],
        ] as const) {
          const j = Q.enqueue(
            sql,
            start(agent, s),
            t,
            Q.runner(sql)!.owner,
          ) as { id: string };
          Q.takeJob(sql, t);
          Q.ackJob(sql, j.id, { ok: true, native_id: `n-${s}` }, t);
        }
        Q.sessionState(sql, "s-ka", "asleep", t);
        Q.sessionState(sql, "s-kb", "asleep", t);
      },
    );
    // Restarted holding nothing, and its harness lists no stopped sessions: an empty report.
    const empty = await call(
      "POST",
      "/api/runner/report",
      { sessions: [], folders: [] },
      as(runner),
    );
    expect(empty.json).toEqual({ stop: [], unknown: [] });
    const states = async () =>
      (await (
        await constructed(runnerQueueStub(env, id))
      ).view())!.sessions.map((s) => [s.id, s.state]);
    // Nothing ended: the asleep stay asleep, and the running one, no longer running there, sleeps.
    expect(await states()).toEqual([
      ["s-ka", "asleep"],
      ["s-kb", "asleep"],
      ["s-kc", "asleep"],
    ]);
    // What it rebuilds its report from: githost's record, with the native ids to resume.
    const me = await call("GET", "/api/runner", undefined, as(runner));
    expect(me.json.sessions).toEqual([
      { session: "s-ka", agent: "k-a", state: "asleep", native_id: "n-s-ka" },
      { session: "s-kb", agent: "k-b", state: "asleep", native_id: "n-s-kb" },
      { session: "s-kc", agent: "k-c", state: "asleep", native_id: "n-s-kc" },
    ]);
    // It checks what it holds and says which it can no longer resume: only that one ends.
    await call(
      "POST",
      "/api/runner/report",
      {
        sessions: [
          { session: "s-ka", agent: "k-a", state: "asleep" },
          {
            session: "s-kb",
            agent: "k-b",
            state: "ended",
            why: "lost: the saved session is gone",
          },
        ],
        folders: [{ agent: "k-a", bytes: 10 }],
      },
      as(runner),
    );
    expect(await states()).toEqual([
      ["s-ka", "asleep"],
      ["s-kc", "asleep"],
    ]);
    await runInDurableObject(
      await constructed(runnerQueueStub(env, id)),
      (_q: RunnerQueue, state) => {
        expect(Q.session(state.storage.sql, "s-kb")).toMatchObject({
          state: "ended",
          why: "lost: the saved session is gone",
        });
      },
    );
  });
});

describe("the queue's order", () => {
  it("holds a start or wake while the runner is full, without holding up other jobs; one job at a time per agent", async () => {
    const { id } = await registered("rn-hal", 1);
    await runInDurableObject(
      await constructed(runnerQueueStub(env, id)),
      (_q: RunnerQueue, state) => {
        const sql = state.storage.sql;
        const t = Date.now();
        const a = Q.enqueue(
          sql,
          start("h-a", "s-ha"),
          t,
          Q.runner(sql)!.owner,
        ) as { id: string };
        Q.enqueue(sql, start("h-b", "s-hb"), t, Q.runner(sql)!.owner);
        expect(Q.takeJob(sql, t)?.session).toBe("s-ha");
        // h-a's start holds the one place: h-b's start waits.
        expect(Q.takeJob(sql, t)).toBeNull();
        // A stop queued behind h-a's start waits for that start's answer, too.
        Q.enqueue(
          sql,
          { kind: "stop", agent: ag("h-a"), session: "s-ha" },
          t,
          Q.runner(sql)!.owner,
        );
        expect(Q.takeJob(sql, t)).toBeNull();
        // Answered after its stop was queued: the session stays stopping, which frees the place.
        Q.ackJob(sql, a.id, { ok: true, native_id: "n-ha" }, t);
        expect(Q.session(sql, "s-ha")).toMatchObject({
          state: "stopping",
          nativeId: "n-ha",
        });
        // h-b's start (queued first) and h-a's stop both go.
        expect(Q.takeJob(sql, t)?.session).toBe("s-hb");
        expect(Q.takeJob(sql, t)?.kind).toBe("stop");
      },
    );
  });

  it("offers a lapsed lease again, and fails a job after MAX_TRIES leases", async () => {
    const { id } = await registered("rn-ida");
    await runInDurableObject(
      await constructed(runnerQueueStub(env, id)),
      (_q: RunnerQueue, state) => {
        const sql = state.storage.sql;
        let t = Date.now();
        Q.enqueue(sql, start("i-a", "s-i"), t, Q.runner(sql)!.owner);
        for (let i = 0; i < MAX_TRIES; i++) {
          expect(Q.takeJob(sql, t)?.session).toBe("s-i");
          expect(Q.takeJob(sql, t + LEASE_MS - 1)).toBeNull();
          t += LEASE_MS;
        }
        expect(Q.takeJob(sql, t)).toBeNull();
        const s = Q.session(sql, "s-i");
        expect(s?.state).toBe("ended");
        expect(s?.why).toMatch(/not acknowledged/);
      },
    );
  });

  it("a failed start ends its session; a fresh ends the old one and starts the new", async () => {
    const { id } = await registered("rn-jo");
    await runInDurableObject(
      await constructed(runnerQueueStub(env, id)),
      (_q: RunnerQueue, state) => {
        const sql = state.storage.sql;
        const t = Date.now();
        const bad = Q.enqueue(
          sql,
          start("j-a", "s-j0"),
          t,
          Q.runner(sql)!.owner,
        ) as { id: string };
        Q.takeJob(sql, t);
        Q.ackJob(sql, bad.id, { ok: false, error: "no claude" }, t);
        expect(Q.session(sql, "s-j0")).toMatchObject({
          state: "ended",
          why: "failed: no claude",
        });
        const ok = Q.enqueue(
          sql,
          start("j-a", "s-j1"),
          t,
          Q.runner(sql)!.owner,
        ) as { id: string };
        Q.takeJob(sql, t);
        Q.ackJob(sql, ok.id, { ok: true }, t);
        const fresh = Q.enqueue(
          sql,
          {
            kind: "fresh",
            agent: ag("j-a"),
            session: "s-j2",
            ends: "s-j1",
          },
          t,
          Q.runner(sql)!.owner,
        ) as { id: string };
        expect(Q.session(sql, "s-j1")?.state).toBe("stopping");
        expect(Q.takeJob(sql, t)).toMatchObject({
          kind: "fresh",
          session: "s-j2",
          ends: "s-j1",
        });
        Q.ackJob(sql, fresh.id, { ok: true, native_id: "n2" }, t);
        expect(Q.session(sql, "s-j1")).toMatchObject({
          state: "ended",
          why: "renewed",
        });
        expect(Q.session(sql, "s-j2")).toMatchObject({
          state: "running",
          nativeId: "n2",
        });
      },
    );
  });
});

describe("the queue's outbox", () => {
  it("tells TELL_PER_ALARM moves an alarm turn, one Account call each, within its ceiling, and sets the alarm while any are left", async () => {
    const { id } = await registered("rn-out");
    const stub = await constructed(runnerQueueStub(env, id));
    await runInDurableObject(stub, async (_q: RunnerQueue, state) => {
      await state.storage.setAlarm(Date.now());
      for (let i = 0; i < TELL_PER_ALARM + 2; i++)
        state.storage.sql.exec(
          "INSERT INTO outbox (session, agent, state, since) VALUES (?, ?, 'running', 0)",
          `s-out-${i}`,
          `out-agent-${i}`,
        );
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (q: RunnerQueue, state) => {
      expect(Q.untold(state.storage.sql, 100).length).toBe(2);
      const b = lastInvocation(q);
      expect(b?.label).toBe("RunnerQueue.alarm");
      expect(b?.used).toBe(TELL_PER_ALARM);
      expect(b!.used).toBeLessThanOrEqual(CEILINGS.RunnerQueue);
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (_q: RunnerQueue, state) => {
      expect(Q.untold(state.storage.sql, 100)).toEqual([]);
    });
  });
});

describe("the runner protocol's bad credentials", () => {
  it("charge their address: past its limit, 429, while good ones from elsewhere work", async () => {
    const owner = await (
      await SELF.fetch("http://h/api/users", {
        method: "POST",
        headers: {
          authorization: "Bearer test-admin",
          "content-type": "application/json",
        },
        body: JSON.stringify({ login: "rl-bad" }),
      })
    ).json<{ token: string }>();
    expect(owner.token).toBeTruthy();
    const forged = `ghn_${"A".repeat(43)}rl-bad`;
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++)
      statuses.push(
        (
          await SELF.fetch("http://h/api/runner", {
            headers: {
              authorization: `Bearer ${forged}`,
              "cf-connecting-ip": "203.0.113.77",
            },
          })
        ).status,
      );
    expect(statuses.slice(0, 60).every((s) => s === 401)).toBe(true);
    expect(statuses[60]).toBe(429);
    // Another address is still told 401.
    expect(
      (
        await SELF.fetch("http://h/api/runner", {
          headers: {
            authorization: `Bearer ${forged}`,
            "cf-connecting-ip": "203.0.113.78",
          },
        })
      ).status,
    ).toBe(401);
  });
});

describe("telling moves", () => {
  it("runs one pass at a time: a pass started while another awaits begins after it ends", async () => {
    const holder: { telling: Promise<void> | null } = { telling: null };
    const log: string[] = [];
    let release = () => {};
    const first = serially(holder, async () => {
      log.push("a reads");
      await new Promise<void>((r) => (release = r));
      log.push("a sends its last");
    });
    const second = serially(holder, async () => {
      log.push("b reads");
    });
    const third = serially(holder, async () => {
      log.push("c reads");
    });
    await Promise.resolve();
    expect(log).toEqual(["a reads"]);
    release();
    await Promise.all([first, second, third]);
    expect(log).toEqual(["a reads", "a sends its last", "b reads", "c reads"]);
    expect(holder.telling).toBeNull();
    // A pass that throws frees the next.
    await expect(
      serially(holder, () => Promise.reject(new Error("down"))),
    ).rejects.toThrow("down");
    await serially(holder, async () => {
      log.push("d reads");
    });
    expect(log.at(-1)).toBe("d reads");
  });
});
