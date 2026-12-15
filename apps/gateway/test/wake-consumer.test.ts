// The wake consumer (program projects/runner/notebooks/server.md, "Waking"): notify's "a delivery is
// waiting" (src/events/wake.ts) wakes an agent's asleep session only when an author is inside its
// tree (its chain, its person, or an agent below it); a running session nothing takes for is shown
// `unheard`, never woken; many messages wake a session once.
import type { MessageBatch } from "@cloudflare/workers-types";
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { fakeBatch, fakeMessage } from "./batch";
import {
  WAKE_BATCH,
  wakeConsumer,
  wakeOne,
} from "../src/runners/wake-consumer";
import { Budget, BUDGET, budgeted, runWith } from "../src/budget";
import { BINDINGS, CONSUMERS } from "../src/index";
import { Q } from "../src/events/queue";
import type { QueueBody } from "../src/events/emit";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const as = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});
type J = Record<string, unknown>;
type H = Record<string, string>;

async function ok(method: string, path: string, body: unknown, headers: H) {
  const r = await SELF.fetch(`http://h${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
  const text = await r.text();
  expect(r.status, `${method} ${path}: ${text}`).toBeLessThan(300);
  return (text !== "" ? JSON.parse(text) : null) as J;
}
const user = async (login: string) =>
  as(String((await ok("POST", "/api/users", { login }, ADMIN)).token));
const tokenFor = async (agent: string) =>
  as(
    String(
      (
        await ok(
          "POST",
          `/api/principals/${encodeURIComponent(agent)}/token`,
          undefined,
          ADMIN,
        )
      ).token,
    ),
  );
const take = async (runner: H) =>
  (await ok("POST", "/api/runner/jobs/take", { wait: 0 }, runner))
    .job as J | null;

/** A person, their agent with a session running on their runner. */
async function running(p: string) {
  const person = await user(p);
  // The person's agent: `<person>/<person>-agent` (scoped agents).
  const agent = `${p}/${p}-agent`;
  await ok("POST", "/api/v3/user/agents", { login: agent }, person);
  const r = await ok("POST", "/api/v3/user/runners", { name: "box" }, person);
  const runner = as(String(r.token));
  const s = await ok(
    "POST",
    `/api/v3/users/${agent}/sessions`,
    { runner: r.id },
    person,
  );
  const job = (await take(runner))!;
  await ok(
    "POST",
    `/api/runner/jobs/${String(job.id)}/ack`,
    { ok: true },
    runner,
  );
  return { person, agent, runner, session: String(s.id) };
}
async function asleep(p: string) {
  const x = await running(p);
  await ok(
    "POST",
    `/api/runner/sessions/${x.session}/state`,
    { state: "asleep" },
    x.runner,
  );
  return x;
}
const state = async (person: H, agent: string) =>
  (await ok("GET", `/api/v3/users/${agent}/sessions`, undefined, person)).state;
/** The agent's row in its person's list: its `session`, the compact state. */
async function listed(person: H, agent: string) {
  const rows: unknown = await ok(
    "GET",
    "/api/v3/user/agents",
    undefined,
    person,
  );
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
const msg = (agent: string, authors: string[]) => ({
  agent,
  authors,
  at: Date.now(),
});

describe("waking an agent", () => {
  it("wakes an asleep session for its person, once however many messages", async () => {
    const { agent, runner, session } = await asleep("wk-maya");
    const a = await wakeOne(env, msg(agent, ["wk-maya"]));
    expect(a).toMatchObject({ woke: session });
    const b = await wakeOne(env, msg(agent, ["wk-maya"]));
    expect(b).toEqual(a);
    const job = (await take(runner))!;
    expect(job).toMatchObject({ kind: "wake", session });
    expect(await take(runner)).toBeNull();
  });

  it("doesn't wake for an author outside its tree, itself alone, or no author", async () => {
    const { person, agent, runner } = await asleep("wk-out");
    await user("wk-stranger");
    expect(await wakeOne(env, msg(agent, ["wk-stranger"]))).toEqual({
      skipped: "no author inside its tree",
    });
    expect(await wakeOne(env, msg(agent, [agent]))).toEqual({
      skipped: "no author inside its tree",
    });
    expect(await wakeOne(env, msg(agent, []))).toEqual({
      skipped: "no author inside its tree",
    });
    expect(await take(runner)).toBeNull();
    expect(await state(person, agent)).toBe("asleep");
    // A person's Inbox sends one too: not an agent.
    expect(await wakeOne(env, msg("wk-out", ["wk-stranger"]))).toEqual({
      skipped: "not an agent",
    });
  });

  it("wakes for a teammate in `writers` once the agent writes in `repo` too; never for itself alone, nor where the agent can't write", async () => {
    const { person, agent, runner, session } = await asleep("wk-team");
    const mate = await user("wk-mate");
    await ok("POST", "/api/v3/user/repos", { name: "notes" }, person);
    await ok("POST", "/api/v3/user/repos", { name: "own" }, mate);
    // The agent writes in its person's notes: a direct grant, accepted when it's an invitation.
    // An invitation answers with its id; a direct add answers with nothing.
    const g = (await ok(
      "PUT",
      `/api/v3/repos/wk-team/notes/collaborators/${encodeURIComponent(agent)}`,
      { permission: "push" },
      person,
    )) as J | null;
    const invitation = g?.id;
    if (typeof invitation === "number")
      await ok(
        "PATCH",
        `/api/v3/users/${encodeURIComponent(agent)}/repository_invitations/${invitation}`,
        undefined,
        await tokenFor(agent),
      );
    // The agent itself as the only writer is no teammate: the tree rule, as without writers.
    expect(
      await wakeOne(env, {
        ...msg(agent, [agent]),
        writers: [agent],
        repo: "wk-team/notes",
      }),
    ).toEqual({ skipped: "no author inside its tree" });
    // A writer in a repository the agent can't write in: the tree rule, so not woken.
    expect(
      await wakeOne(env, {
        ...msg(agent, ["wk-mate"]),
        writers: ["wk-mate"],
        repo: "wk-mate/own",
      }),
    ).toEqual({ skipped: "no author inside its tree" });
    // No repository named: nothing to check the agent against, so the tree rule.
    expect(
      await wakeOne(env, { ...msg(agent, ["wk-mate"]), writers: ["wk-mate"] }),
    ).toEqual({ skipped: "no author inside its tree" });
    expect(await take(runner)).toBeNull();
    // A writer where the line is, where the agent writes too: its teammate.
    const budget = new Budget(1000);
    const out = await runWith(budget, () =>
      wakeOne(budgeted(env, budget, BINDINGS), {
        ...msg(agent, ["wk-mate"]),
        writers: ["wk-mate"],
        repo: "wk-team/notes",
      }),
    );
    expect(out).toMatchObject({ woke: session });
    // The agent's account and its role in the repository (3), its Account's judging, its runner's queue.
    expect(budget.used).toBe(5);
    expect((await take(runner))!).toMatchObject({ kind: "wake", session });
  });

  it("a message wakes it from a peer under the same root, never from a stranger's agent", async () => {
    const { person, agent, runner, session } = await asleep("wk-peer");
    // A peer: another agent of the same person, outside its tree.
    await ok(
      "POST",
      "/api/v3/user/agents",
      { login: "wk-peer/wk-peer-other" },
      person,
    );
    const stranger = await user("wk-peer-stranger");
    await ok(
      "POST",
      "/api/v3/user/agents",
      { login: "wk-peer-stranger/wk-peer-strangers" },
      stranger,
    );
    const message = (authors: string[]) => ({
      ...msg(agent, authors),
      reasons: ["message"],
    });
    // Not a message: the tree rule, so a peer doesn't wake it.
    expect(await wakeOne(env, msg(agent, ["wk-peer/wk-peer-other"]))).toEqual({
      skipped: "no author inside its tree",
    });
    expect(
      await wakeOne(env, message(["wk-peer-stranger/wk-peer-strangers"])),
    ).toEqual({
      skipped: "no author inside its tree",
    });
    expect(await take(runner)).toBeNull();
    expect(
      await wakeOne(env, message(["wk-peer/wk-peer-other"])),
    ).toMatchObject({
      woke: session,
    });
    expect(await take(runner)).toMatchObject({ kind: "wake", session });
  });

  it("wakes for an agent it made, and one further below, by that agent's chain", async () => {
    const { agent, runner, session } = await asleep("wk-tree");
    const sub = `${agent}-sub`;
    await ok(
      "POST",
      "/api/v3/user/agents",
      {
        login: sub,
        grant: { permissions: { contents: "read" }, repositories: [] },
      },
      await tokenFor(agent),
    );
    // Its own agent, though a stranger is named first: from its own list, no look-up.
    expect(
      await wakeOne(env, msg(agent, ["wk-stranger-2", sub])),
    ).toMatchObject({
      woke: session,
    });
    const w = (await take(runner))!;
    expect(w).toMatchObject({ kind: "wake", session });
    await ok(
      "POST",
      `/api/runner/jobs/${String(w.id)}/ack`,
      { ok: true },
      runner,
    );
    await ok(
      "POST",
      `/api/runner/sessions/${session}/state`,
      { state: "asleep" },
      runner,
    );
    // One further below: its chain names the agent (one look-up).
    const deep = `${sub}-deep`;
    await ok(
      "POST",
      "/api/v3/user/agents",
      {
        login: deep,
        grant: { permissions: { contents: "read" }, repositories: [] },
      },
      await tokenFor(sub),
    );
    expect(await wakeOne(env, msg(agent, [deep]))).toMatchObject({
      woke: session,
    });
    expect((await take(runner))!).toMatchObject({ kind: "wake", session });
  });

  it("marks a running session nothing takes for unheard, never wakes it, and clears when it moves", async () => {
    const { person, agent, runner, session } = await running("wk-deaf");
    expect(await wakeOne(env, msg(agent, ["wk-deaf"]))).toEqual({
      skipped: "running, unheard",
    });
    expect(await take(runner)).toBeNull();
    const view = await ok(
      "GET",
      `/api/v3/users/${agent}/sessions`,
      undefined,
      person,
    );
    expect(view.state).toBe("unheard");
    expect((view.sessions as J[])[0]).toMatchObject({ state: "running" });
    expect(String((view.sessions as J[])[0]!.unheard_since)).toMatch(/^\d{4}-/);
    expect(await listed(person, agent)).toMatchObject({ state: "unheard" });
    // notify says it's taking again: heard, once.
    expect(await wakeOne(env, { agent, took: true })).toEqual({ heard: true });
    expect(await state(person, agent)).toBe("running");
    expect(await listed(person, agent)).toMatchObject({ state: "running" });
    expect(await wakeOne(env, { agent, took: true })).toEqual({ heard: false });
    expect(await wakeOne(env, { agent: "wk-nobody", took: true })).toEqual({
      heard: false,
    });
    expect(await wakeOne(env, msg(agent, ["wk-deaf"]))).toEqual({
      skipped: "running, unheard",
    });
    // It sleeps: no longer unheard.
    await ok(
      "POST",
      `/api/runner/sessions/${session}/state`,
      { state: "asleep" },
      runner,
    );
    expect(await state(person, agent)).toBe("asleep");
  });

  it("a took delivered before the wake it followed leaves the session heard; a later wake marks it", async () => {
    const { person, agent } = await running("wk-order");
    const said = Date.now();
    // The Inbox said the wake, then the agent took; the queue delivers the took first.
    expect(await wakeOne(env, { agent, took: true, at: said + 10 })).toEqual({
      heard: false,
    });
    expect(
      await wakeOne(env, { ...msg(agent, ["wk-order"]), at: said }),
    ).toEqual({ skipped: "running, heard since" });
    expect(await state(person, agent)).toBe("running");
    expect(await listed(person, agent)).toMatchObject({ state: "running" });
    // An older took, delivered late, doesn't move the mark back.
    await wakeOne(env, { agent, took: true, at: said - 10 });
    expect(
      await wakeOne(env, { ...msg(agent, ["wk-order"]), at: said + 5 }),
    ).toEqual({ skipped: "running, heard since" });
    // A wake after the take: nothing has taken since, so it's unheard.
    expect(
      await wakeOne(env, { ...msg(agent, ["wk-order"]), at: said + 20 }),
    ).toEqual({ skipped: "running, unheard" });
    expect(await state(person, agent)).toBe("unheard");
  });

  it("a batch: each message on its own, all acked", async () => {
    const { agent, session } = await asleep("wk-batch");
    const ms = [
      fakeMessage(msg(agent, ["wk-batch"])),
      fakeMessage(msg("wk-no-such-agent", ["x"])),
      fakeMessage(msg(agent, ["wk-batch"])),
    ];
    await wakeConsumer(fakeBatch("githost-wake", ms), env);
    expect(ms.map((m) => [m.acked, m.retried])).toEqual([
      [true, null],
      [true, null],
      [true, null],
    ]);
    expect(session).toMatch(/^[0-9a-f]{20}$/);
  });

  it("a message that fails is retried later each time; past max_retries the queue dead-letters it", async () => {
    // The Account namespace is down: wakeOne's first call throws.
    const down: typeof env = {
      ...env,
      get ACCOUNT(): never {
        throw new Error("Account down");
      },
    };
    const ms = [1, 2, 3, 4].map((n) => fakeMessage(msg("wk-retry", ["x"]), n));
    await wakeConsumer(fakeBatch("githost-wake", ms), down);
    expect(ms.map((m) => [m.acked, m.retried])).toEqual([
      [false, { delaySeconds: 2 }],
      [false, { delaySeconds: 10 }],
      [false, { delaySeconds: 30 }],
      [false, { delaySeconds: 30 }],
    ]);
  });
});

describe("the wake consumer's subrequests", () => {
  it("a full batch at its worst (a teammate's repository the agent can't write in, then an author below, then a wake) stays within 7 a message, under the budget", async () => {
    const bodies = [];
    for (let i = 0; i < WAKE_BATCH; i++) {
      const { agent } = await asleep(`wk-bud${i}`);
      const sub = `${agent}-s`;
      await ok(
        "POST",
        "/api/v3/user/agents",
        {
          login: sub,
          grant: { permissions: { contents: "read" }, repositories: [] },
        },
        await tokenFor(agent),
      );
      const deep = `${sub}-d`;
      await ok(
        "POST",
        "/api/v3/user/agents",
        {
          login: deep,
          grant: { permissions: { contents: "read" }, repositories: [] },
        },
        await tokenFor(sub),
      );
      await ok(
        "POST",
        "/api/v3/user/repos",
        { name: `x${i}` },
        await user(`wk-bx${i}`),
      );
      bodies.push({
        ...msg(agent, [deep, `wk-bx${i}`]),
        writers: [`wk-bx${i}`],
        repo: `wk-bx${i}/x${i}`,
      });
    }
    const budget = new Budget(1000);
    const e = budgeted(env, budget, BINDINGS);
    const ms = bodies.map((x) => fakeMessage(x));
    const batch = fakeBatch(Q.wake, ms);
    const consumer = CONSUMERS[Q.wake]!;
    // As src/index.ts hands a queue's batch to its consumer: the consumer checks what its bodies are.
    const raw: MessageBatch<unknown> = batch;
    await runWith(budget, () => consumer(raw as MessageBatch<QueueBody>, e));
    expect(ms.every((m) => m.acked)).toBe(true);
    expect(budget.used).toBe(7 * WAKE_BATCH);
    expect(budget.used).toBeLessThanOrEqual(BUDGET);
  });

  it("a session going asleep ends the take its plugin held: it answers at once, with nothing", async () => {
    const x = await running("wk-sleepy");
    const self = await tokenFor(x.agent);
    // The plugin's long poll, as a session's plugin holds it.
    const t0 = Date.now();
    const held = SELF.fetch("http://h/api/v3/notifications?wait=50", {
      headers: self,
    });
    await new Promise((r) => setTimeout(r, 200));
    await ok(
      "POST",
      `/api/runner/sessions/${x.session}/state`,
      { state: "asleep" },
      x.runner,
    );
    const r = await held;
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ delivery: null });
    // Ended by the move (Account.sessionMoved → Inbox.asleep), not by its 50 s wait.
    expect(Date.now() - t0).toBeLessThan(20_000);
  });
});
