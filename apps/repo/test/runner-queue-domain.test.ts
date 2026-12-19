// The RunnerQueue Domain itself: every contract fixture replayed against it, and what the queue
// promises: jobs in order one at a time per agent, the capacity, a wake asked for many times queued
// once, leases that lapse and fail, sessions moved by answers and reconciles, every move the runner
// made reaching the outbox and sent in seq order (and kept when the send fails), the channel's
// ready frame, and who may call what.
//
// The ports are fakes, so each send and each Tenant read is visible. The world is built through the
// routes, except the fixtures' running session and queued wake, which only a runner's answers and a
// generated id could make: those two rows are written directly.
import { devcontainerStart } from "@githost/lib/devcontainer";
import * as Inbound from "@githost/lib/inbound";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import * as JobsOps from "../src/runner-queue/jobs/jobs-ops.ts";
import * as JobsSql from "../src/runner-queue/jobs/jobs-sql.ts";
import * as UntakenActor from "../src/runner-queue/jobs/untaken-actor.ts";
import * as LinkActor from "../src/runner-queue/link/link-actor.ts";
import * as LinkOps from "../src/runner-queue/link/link-ops.ts";
import * as RunnerQueueParse from "../src/runner-queue/runner-queue-parse.ts";
import * as RunnerQueueSql from "../src/runner-queue/runner-queue-sql.ts";
import type * as Ctx from "../src/runner-queue/runner-queue-context.ts";
import { portsFromEnv } from "../src/runner-queue/runner-queue-ports.ts";
import type { RunnerQueueDomain } from "../src/runner-queue/runner-queue-domain.ts";
import type * as RunnerQueue from "../src/runner-queue/runner-queue.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as OutboxActor from "../src/runner-queue/outbox/outbox-actor.ts";
import * as OutboxSql from "../src/runner-queue/outbox/outbox-sql.ts";
import * as SessionsOps from "../src/runner-queue/sessions/sessions-ops.ts";
import * as SessionsSql from "../src/runner-queue/sessions/sessions-sql.ts";
import { expectFixtureAnswer } from "./domain-replay.ts";
import { ACCOUNTS, type Caller } from "./fixtures/fixture.ts";
import { RUNNER_QUEUE_FIXTURES } from "./fixtures/runner-queue.ts";
import { TEST_KEYS } from "./keys.ts";
import FAILED_CAUSES from "../migrations/runner-queue/causes/0001-failed-causes.sql";
import { testSeal } from "./seal.ts";

const A = ACCOUNTS;

interface Fakes {
  readonly sent: Inbound.SessionMovedMessage[];
  /** Each send's message count, in turn. */
  readonly batches: number[];
  readonly disks: Inbound.RunnerDiskMessage[];
  readonly removed: Inbound.RunnerRemovedMessage[];
  readonly machines: Inbound.RunnerMachineMessage[];
  readonly reads: string[];
  readonly boots: Ctx.Boot[];
  readonly forgets: Ctx.Boot[];
  /** Whether the engine takes the next forgets. */
  forgot: boolean;
  /** What the next boots answer. */
  booted: Ctx.Booted;
  failSends: boolean;
  orgOwners: Map<number, readonly number[]>;
  /** Minutes charged: the payer, and the charge. */
  charges: { tenantId: number; body: unknown }[];
  /** What the payer's Tenant says to a container's start: null, or why not. */
  minutesRefused: string | null;
  admits: number[];
  /** Whether the payer's places are all taken, or its Tenant doesn't answer; each ask, as it came. */
  placesFull: boolean;
  placesAway: boolean;
  placeAsks: { holds: boolean; wants: boolean }[];
}

function fakes(): Fakes & { readonly ports: Ctx.Ports } {
  const f: Fakes = {
    sent: [],
    batches: [],
    disks: [],
    removed: [],
    machines: [],
    reads: [],
    boots: [],
    forgets: [],
    booted: { kind: "up", error: null },
    forgot: true,
    failSends: false,
    orgOwners: new Map(),
    charges: [],
    minutesRefused: null,
    admits: [],
    placesFull: false,
    placesAway: false,
    placeAsks: [],
  };
  return {
    ...f,
    get failSends() {
      return f.failSends;
    },
    set failSends(v: boolean) {
      f.failSends = v;
    },
    get forgot() {
      return f.forgot;
    },
    set forgot(v: boolean) {
      f.forgot = v;
    },
    get booted() {
      return f.booted;
    },
    get placesAway() {
      return f.placesAway;
    },
    set placesAway(v: boolean) {
      f.placesAway = v;
    },
    get placesFull() {
      return f.placesFull;
    },
    set placesFull(v: boolean) {
      f.placesFull = v;
    },
    get minutesRefused() {
      return f.minutesRefused;
    },
    set minutesRefused(v: string | null) {
      f.minutesRefused = v;
    },
    set booted(v: Ctx.Booted) {
      f.booted = v;
    },
    ports: {
      async machine(runner, op) {
        return Response.json({ runner, op });
      },
      async forget(runner) {
        f.forgets.push(runner);
        return f.forgot;
      },
      async boot(runner) {
        f.boots.push(runner);
        return f.booted;
      },
      async sendMoves(messages) {
        if (f.failSends) throw new Error("queue unavailable");
        f.batches.push(messages.length);
        f.sent.push(...messages);
      },
      async sendDisk(message) {
        if (f.failSends) throw new Error("queue unavailable");
        f.disks.push(message);
      },
      async sendMachine(message) {
        if (f.failSends) throw new Error("queue unavailable");
        f.machines.push(message);
      },
      async sendRemoved(message) {
        if (f.failSends) throw new Error("queue unavailable");
        f.removed.push(message);
      },
      async orgOwners(orgId, ids) {
        f.reads.push("owners " + String(orgId));
        const owners = f.orgOwners.get(orgId) ?? [];
        return ids.filter((id) => owners.includes(id));
      },
      async askPlace(_tenantId, holder, ask) {
        f.placeAsks.push(ask);
        if (f.placesAway) return undefined;
        return {
          granted: ask.wants && !f.placesFull ? [holder] : [],
          places: 2,
          taken: f.placesFull ? 2 : 1,
          until: Date.now() + 15 * 60_000,
        };
      },
      async admitMinutes(tenantId) {
        f.admits.push(tenantId);
        return f.minutesRefused;
      },
      async chargeMinutes(tenantId, body) {
        if (f.failSends) throw new Error("tenant unavailable");
        f.charges.push({ tenantId, body });
      },
    },
  };
}

const user = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});

const agentClaims = (
  id: number,
  owner: number,
  grantVersion: number,
): Sealed => ({
  kind: "claims",
  claims: {
    kind: "agent",
    id,
    login: "a" + String(id),
    owner,
    chain: [],
    token: null,
    credential: { kind: "token", id: "t-agent", expiresAt: null },
    session: null,
    grantVersion,
  },
});

/** Claims a test seals as they are, for what the fixture callers don't name. */
interface Sealed {
  readonly kind: "claims";
  readonly claims: Parameters<typeof testSeal>[0]["sub"];
}

async function sealOf(caller: Caller | Sealed): Promise<string | null> {
  if ("claims" in caller)
    return testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: caller.claims,
    });
  switch (caller.kind) {
    case "anonymous":
      return null;
    case "seal":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: user(A[caller.as]),
      });
    case "runner":
      return testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "runner",
          runner: caller.runner,
          owner: A[caller.owner],
          queues: [],
        },
      });
    case "service":
      return testSeal({
        iss: caller.iss,
        key:
          caller.iss === "repo" ? TEST_KEYS.repoPrivate : TEST_KEYS.authPrivate,
        sub: {
          kind: "service",
          purpose: caller.purpose,
          ...(caller.for === null
            ? { anonymous: true as const }
            : { for: A[caller.for] }),
        },
      });
    default:
      return null;
  }
}

async function call(
  object: string,
  method: string,
  path: string,
  caller: Caller | Sealed,
  body: unknown = null,
  headers: Record<string, string> = {},
): Promise<Response> {
  const seal = await sealOf(caller);
  return env.RunnerQueueDomain.getByName(object).fetch(
    "https://queue.local" + path,
    {
      method,
      headers: {
        ...headers,
        ...(seal === null ? {} : { Authorization: "Bearer " + seal }),
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    },
  );
}

async function ok(
  object: string,
  method: string,
  path: string,
  caller: Caller | Sealed,
  body: unknown = null,
): Promise<unknown> {
  const res = await call(object, method, path, caller, body);
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      method + " " + path + " → " + String(res.status) + " " + text,
    );
  return text === "" ? null : JSON.parse(text);
}

const runnerSeal: Caller = { kind: "runner", runner: "rn1", owner: "person" };
const person: Caller = { kind: "seal", as: "person" };
const session = (purpose: string): Caller => ({
  kind: "service",
  iss: "auth",
  purpose,
  for: null,
});
const RN1 = "rrn1";

const agent: RunnerQueue.JobAgent = {
  login: "mona-agent",
  name: "mona-agent",
  email: "mona-agent@agents.githost.test",
  budget: false,
};

/** Wipe a queue and give it fresh fakes, before anything else touches it. */
async function fresh(name: string): Promise<ReturnType<typeof fakes>> {
  const f = fakes();
  const stub = env.RunnerQueueDomain.getByName(name);
  await runInDurableObject(
    stub,
    async (instance: RunnerQueueDomain, state: DurableObjectState) => {
      await state.storage.deleteAll();
      // A socket a test left open would be handed the next test's jobs.
      for (const ws of state.getWebSockets())
        try {
          ws.close(1000, "test over");
        } catch {
          // Closing already.
        }
      instance.context = undefined;
      instance.schema.forget();
      instance.ports = f.ports;
      instance.askedAt = undefined;
    },
  );
  return f;
}

async function register(name: string, capacity: number): Promise<void> {
  await ok(name, "POST", "/", person, {
    runnerId: name.slice(1),
    ownerId: A.person,
    ownerType: "User",
    name: "studio",
    kind: "local",
    capacity,
  });
}

/** The fixtures' world: rn1 (capacity 2), s-1 running for person's agent, and the wake j-1 queued. */
async function buildWorld(): Promise<ReturnType<typeof fakes>> {
  await fresh("rrn2");
  const f = await fresh(RN1);
  await register(RN1, 2);
  await runInDurableObject(
    env.RunnerQueueDomain.getByName(RN1),
    (_instance: RunnerQueueDomain, state: DurableObjectState) => {
      const sql = state.storage.sql;
      SessionsSql.insertSession(sql, {
        id: "s-1",
        agentId: A.agent,
        agentLogin: "mona-agent",
        state: "running",
        since: 0,
        why: null,
      });
      SessionsSql.setNativeId(sql, "s-1", "n-1");
      JobsSql.insertJob(
        sql,
        {
          id: "j-1",
          agentId: A.agent,
          spec: { kind: "wake", agent, session: "s-1" },
        },
        0,
      );
    },
  );
  return f;
}

describe("the RunnerQueue against its contract fixtures", () => {
  beforeEach(async () => {
    await buildWorld();
  });
  for (const [key, f] of Object.entries(RUNNER_QUEUE_FIXTURES))
    it(key + ": " + f.name, async () => {
      await expectFixtureAnswer(
        f,
        await call(f.object.name, f.method, f.path, f.caller, f.body),
      );
    });
});

const start = (
  sessionId: string,
  agentId: number,
  login: string,
): RunnerQueue.EnqueueBody => ({
  spec: {
    kind: "start",
    agent: { login, name: login, email: login + "@x.test", budget: false },
    session: sessionId,
  },
  agentId,
  ownerId: A.person,
});

async function take(): Promise<RunnerQueue.Job | null> {
  const answer = await ok(RN1, "POST", "/jobs/take", runnerSeal);
  const job: unknown = Reflect.get(Object(answer), "job");
  if (job === null) return null;
  const id: unknown = Reflect.get(Object(job), "id");
  const kind: unknown = Reflect.get(Object(job), "kind");
  const sessionId: unknown = Reflect.get(Object(job), "session");
  if (
    typeof id !== "string" ||
    typeof kind !== "string" ||
    typeof sessionId !== "string"
  )
    throw new Error("not a job: " + JSON.stringify(job));
  return {
    id,
    kind: kind === "start" ? "start" : kind === "stop" ? "stop" : "wake",
    agent,
    session: sessionId,
    lease_until: 0,
  };
}

/** Run the queue's alarm now (the outbox's send). */
async function drain(): Promise<void> {
  await runInDurableObject(
    env.RunnerQueueDomain.getByName(RN1),
    async (instance: RunnerQueueDomain) => {
      await instance.alarm();
    },
  );
}

describe("jobs", () => {
  it("runs an agent's jobs one at a time, and starts only while there's room", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("b-1", 902, "bob"),
    );
    const first = await take();
    expect(first?.session).toBe("a-1");
    // capacity 1, a start leased: bob's start waits.
    expect(await take()).toBeNull();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    // a-1 running fills the place.
    expect(await take()).toBeNull();
    // Queuing ann's stop has a-1 stopping, which frees its place: the stop goes first, though bob's
    // start was queued earlier, and his start after it.
    await ok(RN1, "POST", "/jobs", session("session"), {
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "a-1",
      },
      agentId: 901,
      ownerId: A.person,
    });
    const stop = await take();
    expect(stop?.kind).toBe("stop");
    expect((await take())?.session).toBe("b-1");
    await ok(RN1, "POST", "/jobs/" + (stop?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
    });
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent.map((m) => [m.session, m.state])).toEqual([
      ["a-1", "running"],
      ["a-1", "ended"],
    ]);
    expect(f.sent.map((m) => m.seq)).toEqual(
      [...f.sent.map((m) => m.seq)].toSorted((x, y) => x - y),
    );
  });

  it("carries an agent's Remote Control on its job, only when it's true", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const ann = start("a-1", 901, "ann");
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...ann,
      spec: { ...ann.spec, agent: { ...ann.spec.agent, remote_control: true } },
    });
    const bob = start("b-1", 902, "bob");
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...bob,
      spec: {
        ...bob.spec,
        agent: { ...bob.spec.agent, remote_control: "yes" },
      },
    });
    const agentOf = async (): Promise<unknown> =>
      Reflect.get(
        Object(
          Reflect.get(
            Object(await ok(RN1, "POST", "/jobs/take", runnerSeal)),
            "job",
          ),
        ),
        "agent",
      );
    expect(await agentOf()).toMatchObject({
      login: "ann",
      remote_control: true,
    });
    expect(await agentOf()).toEqual({
      login: "bob",
      name: "bob",
      email: "bob@x.test",
      budget: false,
    });
  });

  it("sets the machine's idle timeout as a job is taken: 0 under Remote Control, githostd's own otherwise", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const ann = start("a-1", 901, "ann");
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...ann,
      spec: {
        ...ann.spec,
        agent: { ...ann.spec.agent, remote_control: true },
        // A caller's own value is never taken: githost decides it from one rule (jobs/idle-timeout.ts).
        idle_timeout_minutes: 30,
      },
    });
    const bob = start("b-1", 902, "bob");
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...bob,
      spec: { ...bob.spec, idle_timeout_minutes: 0 },
    });
    const takeJob = async (): Promise<unknown> =>
      Reflect.get(
        Object(await ok(RN1, "POST", "/jobs/take", runnerSeal)),
        "job",
      );
    expect(await takeJob()).toMatchObject({
      agent: { login: "ann" },
      idle_timeout_minutes: 0,
    });
    expect(await takeJob()).not.toHaveProperty("idle_timeout_minutes");
  });

  it("queues a wake asked for many times once", async () => {
    await buildWorld();
    const wake = {
      spec: { kind: "wake", agent, session: "s-1" },
      agentId: A.agent,
      ownerId: A.person,
    };
    const one = await ok(RN1, "POST", "/jobs", session("wake"), wake);
    const two = await ok(RN1, "POST", "/jobs", session("wake"), wake);
    expect(one).toEqual({ jobId: "j-1" });
    expect(two).toEqual({ jobId: "j-1" });
  });

  it("refuses a second live session for an agent, and a job for another owner's agent", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const busy = await call(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-2", 901, "ann"),
    );
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ type: "busy" });
    const other = await call(RN1, "POST", "/jobs", session("session"), {
      ...start("c-1", 903, "cy"),
      ownerId: A.stranger,
    });
    expect(await other.json()).toMatchObject({ type: "wrong-owner" });
  });

  it("answers the same session's start asked again with its job, taken or with the queue full; another agent's is refused", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const first = await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    // Its sender's retry, after an answer lost on the way: the same job, nothing queued again.
    expect(
      await ok(
        RN1,
        "POST",
        "/jobs",
        session("session"),
        start("a-1", 901, "ann"),
      ),
    ).toEqual(first);
    expect(await take()).toMatchObject({ kind: "start", session: "a-1" });
    expect(
      await ok(
        RN1,
        "POST",
        "/jobs",
        session("session"),
        start("a-1", 901, "ann"),
      ),
    ).toEqual(first);
    // The first try counts toward the limits; its retry is never refused by them.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_instance: RunnerQueueDomain, state: DurableObjectState) => {
        for (let i = 0; i < JobsSql.MAX_OPEN_JOBS; i++)
          JobsSql.insertJob(
            state.storage.sql,
            {
              id: "seed-job-" + String(i),
              agentId: 10_000 + i,
              spec: { kind: "wake", agent, session: "seed-" + String(i) },
            },
            i,
          );
      },
    );
    expect(
      await ok(
        RN1,
        "POST",
        "/jobs",
        session("session"),
        start("a-1", 901, "ann"),
      ),
    ).toEqual(first);
    expect(
      await runInDurableObject(
        env.RunnerQueueDomain.getByName(RN1),
        (_instance: RunnerQueueDomain, state: DurableObjectState) =>
          state.storage.sql
            .exec("SELECT job_id FROM jobs WHERE session = 'a-1'")
            .toArray().length,
      ),
    ).toBe(1);
    // The same session id for another agent isn't a retry.
    const other = await call(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 902, "bo"),
    );
    expect(other.status).toBe(409);
  });

  it("refuses by name, naming the cap, a start past MAX_LIVE_SESSIONS and a job past MAX_OPEN_JOBS", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const seed = (sessions: number, jobs: number): Promise<void> =>
      runInDurableObject(
        env.RunnerQueueDomain.getByName(RN1),
        (_instance: RunnerQueueDomain, state: DurableObjectState) => {
          const sql = state.storage.sql;
          for (let i = 0; i < sessions; i++)
            SessionsSql.insertSession(sql, {
              id: "seed-" + String(i),
              agentId: 10_000 + i,
              agentLogin: "seed-" + String(i),
              state: "asleep",
              since: i,
              why: null,
            });
          for (let i = 0; i < jobs; i++)
            JobsSql.insertJob(
              sql,
              {
                id: "seed-job-" + String(i),
                agentId: 10_000 + i,
                spec: { kind: "wake", agent, session: "seed-" + String(i) },
              },
              i,
            );
        },
      );
    await seed(SessionsSql.MAX_LIVE_SESSIONS, 0);
    const sessions = await call(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    expect(sessions.status).toBe(409);
    const sessionsBody: unknown = await sessions.json();
    expect(sessionsBody).toMatchObject({ type: "sessions-full" });
    expect(String(Reflect.get(Object(sessionsBody), "message"))).toContain(
      String(SessionsSql.MAX_LIVE_SESSIONS) + " sessions",
    );
    await seed(0, JobsSql.MAX_OPEN_JOBS);
    const jobs = await call(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "wake", agent, session: "seed-0" },
      agentId: 10_000,
      ownerId: A.person,
    });
    expect(jobs.status).toBe(409);
    const jobsBody: unknown = await jobs.json();
    expect(jobsBody).toMatchObject({ type: "jobs-full" });
    expect(String(Reflect.get(Object(jobsBody), "message"))).toContain(
      String(JobsSql.MAX_OPEN_JOBS) + " jobs waiting",
    );
    // A stop is never refused for them, and goes ahead of every other agent's jobs.
    const stop = await call(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "stop", agent, session: "seed-7" },
      agentId: 10_007,
      ownerId: A.person,
    });
    expect(stop.status).toBe(201);
    expect(await take()).toMatchObject({ kind: "stop", session: "seed-7" });
  });

  const ofAnn = (
    spec: Omit<RunnerQueue.JobSpec, "agent">,
  ): RunnerQueue.EnqueueBody => ({
    ...start("", 901, "ann"),
    spec: { agent: start("", 901, "ann").spec.agent, ...spec },
  });
  const send = (body: RunnerQueue.EnqueueBody): Promise<unknown> =>
    ok(RN1, "POST", "/jobs", session("session"), body);

  it("ends a session stopped before its start was taken, without starting it", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await send(ofAnn({ kind: "resume", session: "a-1", native_id: "n-9" }));
    await send(ofAnn({ kind: "stop", session: "a-1" }));
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "ended", why: "stopped", nativeId: "n-9" },
    ]);
  });

  it("stops the old session when a renewal is stopped before it was taken", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await send(start("a-1", 901, "ann"));
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-1",
    });
    await send(ofAnn({ kind: "fresh", session: "a-2", ends: "a-1" }));
    await send(ofAnn({ kind: "stop", session: "a-2" }));
    const stop = await take();
    expect(stop).toMatchObject({ kind: "stop", session: "a-1" });
    await ok(RN1, "POST", "/jobs/" + (stop?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
    });
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "running" },
      { session: "a-2", state: "ended", why: "stopped" },
      { session: "a-1", state: "ended", why: "stopped" },
    ]);
  });

  it("stops a sleeping session whose wake waits for room, once however often it's asked", async () => {
    await buildWorld();
    const stop = {
      spec: { kind: "stop", agent, session: "s-1" },
      agentId: A.agent,
      ownerId: A.person,
    };
    const one = await ok(RN1, "POST", "/jobs", session("session"), stop);
    expect(await ok(RN1, "POST", "/jobs", session("session"), stop)).toEqual(
      one,
    );
    expect(await take()).toMatchObject({ kind: "stop", session: "s-1" });
    expect(await take()).toBeNull();
  });

  it("says a stop its runner failed isn't confirmed", async () => {
    const f = await buildWorld();
    await ok(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "stop", agent, session: "s-1" },
      agentId: A.agent,
      ownerId: A.person,
    });
    const stop = await take();
    await ok(RN1, "POST", "/jobs/" + (stop?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "claude stop failed",
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "ended",
      why: "stopped, not confirmed: claude stop failed",
    });
  });

  it("fails a job whose lease lapsed MAX_TRIES times, and ends its session", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec(
            "UPDATE jobs SET state = 'leased', lease_until = 1, tries = ? RETURNING seq",
            JobsSql.MAX_TRIES,
          )
          .toArray();
      },
    );
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent).toMatchObject([{ session: "a-1", state: "ended" }]);
    expect(f.sent[0]?.why).toContain("not acknowledged");
  });

  it("fails a taken job its runner never answered, however few times it was taken, and the stop behind it goes", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    // Taken once, and the runner went quiet holding it: no other take of it comes.
    expect(await take()).toMatchObject({ kind: "start", session: "a-1" });
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...start("a-1", 901, "ann"),
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "a-1",
      },
    });
    // Behind its agent's start, the stop waits while the start's lease is young.
    expect(await take()).toBeNull();
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec(
            "UPDATE jobs SET lease_until = ? WHERE kind = 'start' RETURNING seq",
            Date.now() - JobsSql.SILENT_MS - 1,
          )
          .toArray();
      },
    );
    expect(await take()).toMatchObject({ kind: "stop", session: "a-1" });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({ session: "a-1", state: "ended" });
    expect(f.sent.at(-1)?.why).toContain("never answered");
  });

  it("makes a renew of a start no runner took the agent's start, and ends the old one as renewed", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const renew = await ok(RN1, "POST", "/jobs", session("session"), {
      ...start("a-2", 901, "ann"),
      spec: {
        kind: "fresh",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "a-2",
        ends: "a-1",
      },
    });
    expect(typeof Reflect.get(Object(renew), "jobId")).toBe("string");
    expect(await take()).toMatchObject({ kind: "start", session: "a-2" });
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "ended", why: "renewed" },
    ]);
  });

  /** Ann's a-1 running, and a renewal of it (a-2) taken: its job. */
  const renewing = async (): Promise<RunnerQueue.Job | null> => {
    await register(RN1, 2);
    await send(start("a-1", 901, "ann"));
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-1",
    });
    await send(ofAnn({ kind: "fresh", session: "a-2", ends: "a-1" }));
    const renewal = await take();
    // take() reads a renewal as a wake: its session is what matters here.
    expect(renewal).toMatchObject({ session: "a-2" });
    return renewal;
  };

  it("ends a renewed session as renewed once its runner says it ended it, even when the new one failed", async () => {
    const f = await fresh(RN1);
    const renewal = await renewing();
    await ok(RN1, "POST", "/jobs/" + (renewal?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "claude didn't start",
      ended: { ok: true, kept: [] },
    });
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "running" },
      { session: "a-1", state: "ended", why: "renewed" },
      { session: "a-2", state: "ended", why: "failed: claude didn't start" },
    ]);
  });

  it("leaves a session running when its renewal failed before its runner ended it", async () => {
    const f = await fresh(RN1);
    const renewal = await renewing();
    await ok(RN1, "POST", "/jobs/" + (renewal?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "githostd failed on this job",
    });
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "running" },
      { session: "a-2", state: "ended" },
      { session: "a-1", state: "running", why: Inbound.NOT_RENEWED },
    ]);
  });

  it("leaves a session running when its renewal was never answered, for the reconcile to settle", async () => {
    const f = await fresh(RN1);
    await renewing();
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec(
            "UPDATE jobs SET lease_until = ? WHERE kind = 'fresh' RETURNING seq",
            Date.now() - JobsSql.SILENT_MS - 1,
          )
          .toArray();
      },
    );
    expect(await take()).toBeNull();
    await drain();
    expect(f.sent).toMatchObject([
      { session: "a-1", state: "running" },
      { session: "a-2", state: "ended" },
      { session: "a-1", state: "running", why: Inbound.NOT_RENEWED },
    ]);
    expect(f.sent.at(-2)?.why).toContain("never answered");
    // The runner no longer holds it: asleep, to be woken, rather than renewed and gone.
    await ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [],
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({ session: "a-1", state: "asleep" });
  });

  it("puts a session that was asleep back to sleep when its renewal is refused, never to work", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await send(start("a-1", 901, "ann"));
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-1",
    });
    await ok(RN1, "PUT", "/sessions/a-1/state", runnerSeal, {
      state: "asleep",
    });
    await send(ofAnn({ kind: "fresh", session: "a-2", ends: "a-1" }));
    const renewal = await take();
    await ok(RN1, "POST", "/jobs/" + (renewal?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "ann's budget can't be kept here",
    });
    await drain();
    expect(f.sent.slice(-2)).toMatchObject([
      { session: "a-2", state: "ended" },
      { session: "a-1", state: "asleep", why: Inbound.NOT_RENEWED },
    ]);
    // Its computer says it holds it running after all: running here too, so a wake can't start a second.
    await ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [{ session: "a-1", agent: "ann", state: "running" }],
      folders: [],
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({ session: "a-1", state: "running" });
  });

  it("refuses a renewal of a renewal not answered yet, so the first still settles the session under it", async () => {
    const f = await fresh(RN1);
    const renewal = await renewing();
    const again = await call(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      ofAnn({ kind: "fresh", session: "a-3", ends: "a-2" }),
    );
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ type: "no-session" });
    await ok(RN1, "POST", "/jobs/" + (renewal?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "no room",
    });
    await drain();
    expect(f.sent.slice(-2)).toMatchObject([
      { session: "a-2", state: "ended" },
      { session: "a-1", state: "running", why: Inbound.NOT_RENEWED },
    ]);
  });

  it("answers a retried ack as the first, and 404 for a job that isn't this runner's", async () => {
    await buildWorld();
    await take();
    const first = await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, {
      ok: true,
      native_id: "n-2",
    });
    const again = await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, {
      ok: false,
      error: "late",
    });
    expect(again).toEqual(first);
    expect(first).toMatchObject({
      job: { id: "j-1", state: "done", tries: 1, result: { ok: true } },
    });
    const none = await call(RN1, "POST", "/jobs/nope/ack", runnerSeal, {
      ok: true,
    });
    expect(none.status).toBe(404);
  });
});

describe("the outbox", () => {
  it("keeps the moves when a send fails, and sends them in order once it works", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    await ok(RN1, "PUT", "/sessions/a-1/state", runnerSeal, {
      state: "asleep",
    });
    f.failSends = true;
    await drain();
    expect(f.sent).toEqual([]);
    f.failSends = false;
    // The failed send queued its successor at backoff; run it as the alarm would, later.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec("UPDATE actor_queue SET scheduled = 0 RETURNING messageId")
          .toArray();
      },
    );
    await drain();
    expect(
      f.sent.map((m) => [m.session, m.state, m.runner, m.agentId]),
    ).toEqual([
      ["a-1", "running", "rn1", 901],
      ["a-1", "asleep", "rn1", 901],
    ]);
    await drain();
    expect(f.sent).toHaveLength(2);
  });
});

describe("the outbox", () => {
  it("sends what fits a batch's bytes, the rest next, and cuts a move too large for one message", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    // Kept work at the parse caps, in a script of three bytes a character in JSON.
    const note = "字".repeat(300);
    const kept = (n: number): RunnerQueue.KeptWork[] =>
      Array.from({ length: n }, (_, i) => ({
        repo: "r" + String(i),
        repository: "ann/r" + String(i),
        ref: "refs/heads/main",
        sha: "a".repeat(40),
        notes: [note, note, note],
      }));
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        for (const [session, n] of [
          ["s-1", 30],
          ["s-2", 30],
          ["s-3", 30],
          ["s-4", 50],
        ] as const)
          OutboxSql.insertMove(sql, {
            session,
            agentId: 901,
            state: "ended",
            why: null,
            nativeId: null,
            workdir: null,
            remoteControlUrl: null,
            ran: null,
            incident: null,
            kept: kept(n),
            until: null,
          });
        // As queueSend does: the mark, and the send.
        if (OutboxSql.markSend(sql))
          QueueSql.enqueue<OutboxActor.Message>(
            sql,
            { type: "outbox/send" },
            { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
          );
      },
    );
    for (let i = 0; i < 6; i++) await drain();
    const bytes = (m: unknown): number =>
      new TextEncoder().encode(JSON.stringify(m)).byteLength;
    // About 82 KB each for the first three: two fit 200 KB, so the third waits for the next send.
    expect(f.sent.map((m) => m.session)).toEqual(["s-1", "s-2", "s-3", "s-4"]);
    expect(f.batches.length).toBeGreaterThan(1);
    for (const m of f.sent) expect(bytes(m)).toBeLessThanOrEqual(100 * 1024);
    // The last was over a message: its kept work goes without notes, whole if that fits.
    const last = f.sent.at(-1);
    expect(last?.kept?.every((k) => k.notes.length === 0)).toBe(true);
    expect(last?.state).toBe("ended");
  });
});

describe("a session's Remote Control link", () => {
  it("tells a new link, from the ack or a later report, once, and drops anything that isn't one", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    // The start's ack, before the link printed: nothing to tell of it yet.
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
      remote_control_url: "https://evil.test/code/x",
    });
    const report = (link: string | undefined): Promise<unknown> =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [
          {
            session: "a-1",
            agent: "ann",
            state: "running",
            ...(link === undefined ? {} : { remote_control_url: link }),
          },
        ],
        folders: [],
      });
    const first = "https://claude.ai/code/session_01AbC-d_9";
    await report(first);
    // Said again on every report, and by a respawn: nobody hears it twice.
    await report(first);
    await report(undefined);
    await report("javascript:alert(1)");
    // A resume that couldn't reattach makes a new one.
    const second = "https://claude.ai/code/session_02XyZ";
    await report(second);
    await drain();
    expect(
      f.sent.map((m) => [m.session, m.state, m.remoteControlUrl ?? null]),
    ).toEqual([
      ["a-1", "running", null],
      ["a-1", "running", first],
      ["a-1", "running", second],
    ]);
  });
});

describe("what a session really ran on", () => {
  it("tells each change a report says, once, and drops what isn't one", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    const report = (ran: unknown): Promise<unknown> =>
      ok(RN1, "POST", "/report", runnerSeal, {
        sessions: [{ session: "a-1", agent: "ann", state: "running", ran }],
        folders: [],
      });
    const opus = { model: "claude-opus-5-5", effort: "medium" };
    const haiku = { model: "claude-haiku-4-5", effort: null };
    await report(undefined);
    await report(opus);
    await report(opus);
    await report({ model: "--print", effort: "high" });
    await report(haiku);
    await drain();
    expect(f.sent.map((m) => [m.session, m.state, m.ran])).toEqual([
      ["a-1", "running", null],
      ["a-1", "running", opus],
      ["a-1", "running", haiku],
    ]);
  });
});

describe("a RunnerQueue made before the Remote Control link", () => {
  it("migrates before it reads, so its first ack and report after the upgrade carry the link", async () => {
    const f = await fresh(RN1);
    await register(RN1, 2);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const job = await take();
    // Back to the schema before sessions v4 and outbox v3, as a queue last run by older code holds it,
    // and a new isolate (no context yet).
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (instance: RunnerQueueDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        sql.exec("ALTER TABLE sessions DROP COLUMN remote_control_url");
        sql.exec("ALTER TABLE outbox DROP COLUMN remote_control_url");
        sql.exec(
          "DELETE FROM _migrations WHERE (aspect = 'sessions' AND version = 4) " +
            "OR (aspect = 'outbox' AND version = 3)",
        );
        // Older code recorded no version of this list (lib/migrate.ts Schema); a new isolate
        // remembers nothing.
        sql.exec("DELETE FROM _schema");
        instance.context = undefined;
        instance.schema.forget();
      },
    );
    const link = "https://claude.ai/code/session_upgraded";
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
      remote_control_url: link,
    });
    await ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [
        {
          session: "a-1",
          agent: "ann",
          state: "asleep",
          remote_control_url: link,
        },
      ],
      folders: [],
    });
    await drain();
    expect(
      f.sent.map((m) => [m.session, m.state, m.remoteControlUrl ?? null]),
    ).toEqual([
      ["a-1", "running", link],
      ["a-1", "asleep", link],
    ]);
  });
});

describe("a runner that can't keep a budget", () => {
  const agentWith = (budget: boolean) => ({
    login: "ann",
    name: "ann",
    email: "ann@x.test",
    budget,
  });
  const report = (budgets?: boolean): Promise<unknown> =>
    ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [],
      budgets,
    });
  const open = (id: string, budget: boolean) =>
    call(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "start", agent: agentWith(budget), session: id },
      agentId: 901,
      ownerId: A.person,
    });

  it("is refused a start at once, and takes it once it can", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    await report(false);
    const refused = await open("a-1", true);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ type: "no-plugin" });
    // Saying nothing is saying it can't.
    await report();
    expect((await open("a-1", true)).status).toBe(409);
    await report(true);
    expect((await open("a-1", true)).status).toBe(201);
  });

  it("runs an agent with no budget, and a renew it refuses leaves the old session running", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    await report(false);
    expect((await open("a-1", false)).status).toBe(201);
    const job = await take();
    await ok(RN1, "POST", "/jobs/" + (job?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    const renew = await call(RN1, "POST", "/jobs", session("session"), {
      spec: {
        kind: "fresh",
        agent: agentWith(true),
        session: "a-2",
        ends: "a-1",
      },
      agentId: 901,
      ownerId: A.person,
    });
    expect(await renew.json()).toMatchObject({ type: "no-plugin" });
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      sessions: [{ id: "a-1", state: "running" }],
    });
  });

  it("a job kept without saying is read as an agent with a budget; one sent without is refused", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const silent = { login: "ann", name: "ann", email: "ann@x.test" };
    const sent = await call(RN1, "POST", "/jobs", session("session"), {
      spec: { kind: "start", agent: silent, session: "a-1" },
      agentId: 901,
      ownerId: A.person,
    });
    expect(sent.status).toBe(400);
    expect((await open("a-1", false)).status).toBe(201);
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql
          .exec(
            "UPDATE jobs SET spec = json_remove(spec, '$.agent.budget') RETURNING job_id",
          )
          .toArray();
      },
    );
    expect(await ok(RN1, "POST", "/jobs/take", runnerSeal)).toMatchObject({
      job: { agent: { login: "ann", budget: true } },
    });
  });
});

describe("a wake the runner refused", () => {
  it("leaves its session asleep and says why, so it isn't taken for one that just went to sleep", async () => {
    const f = await buildWorld();
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
    });
    const wake = await take();
    expect(wake?.kind).toBe("wake");
    await ok(RN1, "POST", "/jobs/" + (wake?.id ?? "") + "/ack", runnerSeal, {
      ok: false,
      error: "the disk is nearly full",
    });
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "asleep",
      why: "failed: the disk is nearly full",
    });
  });
});

describe("a turn its computer stopped under", () => {
  /** The job githostd is handed next, as it sees it. */
  const handed = async (): Promise<unknown> =>
    Reflect.get(Object(await ok(RN1, "POST", "/jobs/take", runnerSeal)), "job");
  const ackOk = async (job: unknown): Promise<void> => {
    await ok(
      RN1,
      "POST",
      "/jobs/" + String(Reflect.get(Object(job), "id")) + "/ack",
      runnerSeal,
      { ok: true, native_id: "n-1" },
    );
  };
  const stopped = async (): Promise<void> => {
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
      machineStopped: true,
    });
    await drain();
  };
  const HOW = "its machine stopped in the middle of its turn";

  it("puts it to sleep saying how, for its Account to wake, and fails it the third time in a row", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    for (let i = 0; i < 2; i++) {
      await stopped();
      // The queue wakes nothing itself: only the Account knows what holds the agent.
      expect(await handed()).toBeNull();
      expect(f.sent.at(-1)).toMatchObject({
        session: "s-1",
        state: "asleep",
        why: null,
        cut: HOW,
      });
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "running",
      });
    }
    await stopped();
    expect(f.sent.at(-1)).toMatchObject({
      session: "s-1",
      state: "asleep",
      why:
        "failed: stopped 3 times in a row while it worked, the last time because " +
        HOW,
    });
    expect(f.sent.at(-1)).not.toHaveProperty("cut");
  });

  it("starts the count again once it went to sleep at rest", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    await stopped();
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "running",
    });
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
    });
    await drain();
    expect(f.sent.at(-1)).not.toHaveProperty("cut");
    for (let i = 0; i < 2; i++) {
      await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
        state: "running",
      });
      await stopped();
      expect(f.sent.at(-1)).toMatchObject({ state: "asleep", cut: HOW });
    }
  });

  it("moves nothing for a session that isn't running", async () => {
    const f = await buildWorld();
    await ackOk(await handed());
    await ok(RN1, "PUT", "/sessions/s-1/state", runnerSeal, {
      state: "asleep",
    });
    await drain();
    const told = f.sent.length;
    await stopped();
    expect(f.sent.length).toBe(told);
    expect(
      (
        await call(RN1, "PUT", "/sessions/nope/state", runnerSeal, {
          state: "asleep",
          machineStopped: true,
        })
      ).status,
    ).toBe(404);
  });
});

describe("sessions", () => {
  it("reconciles: unknown reported back, ended told to stop, a running one left out is asleep", async () => {
    const f = await buildWorld();
    await take();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_i: RunnerQueueDomain, state: DurableObjectState) => {
        SessionsSql.insertSession(state.storage.sql, {
          id: "s-old",
          agentId: 902,
          agentLogin: "bob",
          state: "ended",
          since: Date.now(),
          why: "stopped",
        });
      },
    );
    const answer = await ok(RN1, "POST", "/report", runnerSeal, {
      sessions: [
        { session: "s-old", agent: "bob", state: "running" },
        { session: "s-new", agent: "cy", state: "running" },
      ],
      folders: [{ agent: "Mona-Agent", bytes: 10 }],
      disk_free: 5,
    });
    expect(answer).toEqual({ stop: ["s-old"], unknown: ["s-new"] });
    const view = await ok(RN1, "GET", "/", runnerSeal);
    expect(view).toMatchObject({
      sessions: [{ id: "s-1", state: "asleep" }],
      folders: [{ agent: "mona-agent", bytes: 10 }],
      runner: { diskFree: 5 },
    });
    await drain();
    expect(f.sent.map((m) => m.state)).toEqual(["asleep"]);
  });

  it("writes nothing for a report that changes nothing, and shows what it heard", async () => {
    const f = await buildWorld();
    await take();
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    await drain();
    const told = f.sent.length;
    const body = (
      diskFree: number,
      bytes: number,
      conditions: readonly string[] = [],
    ): RunnerQueue.Report => ({
      sessions: [
        {
          session: "s-1",
          agent: "mona-agent",
          state: "running",
          native_id: "n-1",
        },
      ],
      folders: [{ agent: "mona-agent", bytes }],
      disk_free: diskFree,
      budgets: true,
      conditions,
    });
    /** The rows a report writes in the object, alarm and outbox included. */
    const written = (report: RunnerQueue.Report): Promise<number> =>
      runInDurableObject(
        env.RunnerQueueDomain.getByName(RN1),
        (instance: RunnerQueueDomain) => {
          const context = instance.initContext();
          if (context === undefined) throw new Error("no queue");
          const cursors: { readonly rowsWritten: number }[] = [];
          const sql = new Proxy(context.sql, {
            get(target, key, receiver) {
              if (key !== "exec")
                return Reflect.get(target, key, receiver) as unknown;
              return (query: string, ...bindings: unknown[]) => {
                const cursor = target.exec(query, ...bindings);
                cursors.push(cursor);
                return cursor;
              };
            },
          });
          const counted = { ...context, sql };
          context.storage.transactionSync(() =>
            SessionsOps.reconcile(counted, report, Date.now()),
          );
          // What it heard, and the row as it now stands, it holds: the next request reads them.
          instance.context = {
            ...context,
            heard: counted.heard,
            entity: counted.entity,
          };
          return cursors.reduce((n, c) => n + c.rowsWritten, 0);
        },
      );
    // The first report since the object started writes what it heard.
    expect(await written(body(50e9, 10e6))).toBeGreaterThan(0);
    // Then the same, every minute: nothing.
    expect(await written(body(50e9, 10e6))).toBe(0);
    // Nor a disk and folder that moved a little, which the view shows all the same.
    expect(await written(body(50e9 - 1e6, 11e6))).toBe(0);
    const view = await ok(RN1, "GET", "/", runnerSeal);
    expect(view).toMatchObject({
      runner: { diskFree: 50e9 - 1e6 },
      folders: [{ agent: "mona-agent", bytes: 11e6 }],
      sessions: [{ id: "s-1", state: "running", nativeId: "n-1" }],
    });
    await drain();
    // Account heard nothing of a session that didn't move.
    expect(f.sent.length).toBe(told);
    // A disk that dropped by more than its step is written: it's what's read once the runner is gone.
    expect(await written(body(40e9, 11e6))).toBeGreaterThan(0);
    // What stands on the computer is written when it changes, and only then, and the view says it.
    const mode =
      "sessions here run in acceptEdits, not the auto this computer was set to";
    expect(await written(body(40e9, 11e6, [mode]))).toBeGreaterThan(0);
    expect(await written(body(40e9, 11e6, [mode]))).toBe(0);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      runner: { conditions: [mode] },
    });
    // And when it no longer stands, it's gone.
    expect(await written(body(40e9, 11e6))).toBeGreaterThan(0);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      runner: { conditions: [] },
    });
    // And an object started since writes its first report again.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (instance: RunnerQueueDomain) => {
        instance.context = undefined;
      },
    );
    expect(await written(body(40e9, 11e6))).toBeGreaterThan(0);
  });

  it("refuses a report past its caps", async () => {
    await buildWorld();
    const res = await call(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: Array.from({ length: 501 }, (_, i) => ({
        agent: "a" + String(i),
        bytes: 1,
      })),
    });
    expect(res.status).toBe(413);
    // A negative size, or a field past the wire's string bound, is a contract error.
    const negative = await call(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [{ agent: "a", bytes: -1 }],
    });
    expect(negative.status).toBe(400);
    const long = await call(RN1, "POST", "/report", runnerSeal, {
      sessions: [{ session: "s".repeat(65), agent: "a", state: "running" }],
      folders: [],
    });
    expect(long.status).toBe(400);
    const agent = await call(RN1, "POST", "/report", runnerSeal, {
      sessions: [],
      folders: [{ agent: "a".repeat(101), bytes: 1 }],
    });
    expect(agent.status).toBe(400);
  });

  it("holds an ack's fields to main's caps: identifiers refused, reported text cut", () => {
    const result = RunnerQueueParse.parseResult({
      ok: false,
      error: "e".repeat(5000),
      why: "w".repeat(600),
      kept: [{ repo: "r", notes: ["n".repeat(400), "b", "c", "d"] }],
      swept: [{ pid: 1, command: "c".repeat(600) }],
    });
    expect(result.error?.length).toBe(2000);
    expect(result.why?.length).toBe(500);
    expect(result.kept?.[0]?.notes).toEqual(["n".repeat(300), "b", "c"]);
    expect(result.swept?.[0]?.command.length).toBe(500);
    for (const body of [
      { ok: true, workdir: "/".repeat(1001) },
      { ok: true, native_id: "i".repeat(201) },
      { ok: true, kept: [{ repo: "r".repeat(301) }] },
      { ok: true, kept: [{ repo: "r", sha: "0".repeat(65) }] },
      { ok: true, kept: Array.from({ length: 51 }, () => ({ repo: "r" })) },
      { ok: true, reclaimed: { bytes: 1, path: "/".repeat(1001) } },
    ])
      expect(() => RunnerQueueParse.parseResult(body)).toThrow();
  });
});

describe("who may call", () => {
  it("takes the runner's seal only for this runner and its owner, and nothing but the view once revoked", async () => {
    await buildWorld();
    const other = await call(RN1, "POST", "/jobs/take", {
      kind: "runner",
      runner: "rn9",
      owner: "person",
    });
    expect(other.status).toBe(401);
    const wrongOwner = await call(RN1, "POST", "/jobs/take", {
      kind: "runner",
      runner: "rn1",
      owner: "stranger",
    });
    expect(wrongOwner.status).toBe(401);
    await ok(RN1, "POST", "/revoke", person);
    const taken = await call(RN1, "POST", "/jobs/take", runnerSeal);
    expect(taken.status).toBe(403);
    const view = await call(RN1, "GET", "/", runnerSeal);
    expect(view.status).toBe(200);
  });

  it("lets the runner revoke its own queue on its seal, and no other runner's seal", async () => {
    await buildWorld();
    for (const other of [
      { kind: "runner", runner: "rn9", owner: "person" },
      { kind: "runner", runner: "rn1", owner: "stranger" },
    ] as const)
      expect((await call(RN1, "POST", "/revoke", other)).status).toBe(401);
    expect((await call(RN1, "POST", "/jobs/take", runnerSeal)).status).toBe(
      200,
    );
    await ok(RN1, "POST", "/revoke", runnerSeal);
    const taken = await call(RN1, "POST", "/jobs/take", runnerSeal);
    expect(taken.status).toBe(403);
    const again = await call(RN1, "POST", "/revoke", runnerSeal);
    expect(again.status).toBe(403);
  });

  it("lets the owner and an owner of the owning org in, and never an agent", async () => {
    const f = await fresh(RN1);
    const stranger = await call(
      RN1,
      "POST",
      "/",
      { kind: "seal", as: "stranger" },
      {
        runnerId: "rn1",
        ownerId: A.org,
        ownerType: "Organization",
        name: "ci",
        kind: "local",
        capacity: 1,
      },
    );
    expect(stranger.status).toBe(404);
    f.orgOwners.set(A.org, [A.person]);
    await ok(RN1, "POST", "/", person, {
      runnerId: "rn1",
      ownerId: A.org,
      ownerType: "Organization",
      name: "ci",
      kind: "local",
      capacity: 1,
    });
    expect(f.reads).toEqual([
      "owners " + String(A.org),
      "owners " + String(A.org),
    ]);
    // The org's own agent, and a person's agent: neither sizes, revokes or stops through it.
    for (const path of ["/capacity", "/revoke", "/jobs"]) {
      const agent = await call(
        RN1,
        path === "/capacity" ? "PUT" : "POST",
        path,
        agentClaims(A.orgAgent, A.org, 1),
        path === "/capacity" ? { capacity: 2 } : start("a-9", 902, "org"),
      );
      expect(agent.status).toBe(404);
    }
    expect(f.reads).toHaveLength(2);
    const elsewhere = await call(
      RN1,
      "PUT",
      "/capacity",
      agentClaims(A.agent, A.person, 0),
      { capacity: 3 },
    );
    expect(elsewhere.status).toBe(404);
  });
});

describe("the channel", () => {
  it("says at once what's ready, and again when a job is queued", async () => {
    await buildWorld();
    const res = await call(RN1, "GET", "/channel", runnerSeal, null, {
      Upgrade: "websocket",
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    if (ws === null) throw new Error("no socket");
    const frames: string[] = [];
    ws.addEventListener("message", (e) => {
      frames.push(typeof e.data === "string" ? e.data : "");
    });
    ws.accept();
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(frames.map((t): unknown => JSON.parse(t))).toEqual([
      { kind: "ready", queued: 1 },
      { kind: "ready", queued: 2 },
    ]);
    ws.close();
    const plain = await call(RN1, "GET", "/channel", runnerSeal);
    expect(plain.status).toBe(426);
  });
});

describe("a computer's socket (MECHANISMS.md §8)", () => {
  /** A socket opened as the runner, with each frame it's sent, parsed. */
  async function connect(): Promise<{
    readonly ws: WebSocket;
    readonly frames: unknown[];
    readonly closes: number[];
  }> {
    const res = await call(RN1, "GET", "/socket", runnerSeal, null, {
      Upgrade: "websocket",
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    if (ws === null) throw new Error("no socket");
    const frames: unknown[] = [];
    const closes: number[] = [];
    ws.addEventListener("message", (e) => {
      frames.push(JSON.parse(typeof e.data === "string" ? e.data : "null"));
    });
    ws.addEventListener("close", (e) => {
      closes.push(e.code);
    });
    ws.accept();
    await settle();
    return { ws, frames, closes };
  }
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 50));
  const jobIds = (frames: readonly unknown[]): unknown[] =>
    frames.map((f): unknown =>
      Reflect.get(Object(Reflect.get(Object(f), "job")), "id"),
    );
  /** Rows the runner row and the jobs hold, read inside the object. */
  async function inside<T>(
    f: (instance: RunnerQueueDomain, state: DurableObjectState) => T,
  ): Promise<T> {
    return await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      async (instance: RunnerQueueDomain, state: DurableObjectState) =>
        f(instance, state),
    );
  }

  it("is handed what's ready as it connects, and each job as it's queued, with no take", async () => {
    await buildWorld();
    const { ws, frames } = await connect();
    // The fixture's queued wake: handed at once, held while connected (SILENT_MS, not a take's lease).
    expect(frames).toMatchObject([
      { kind: "job", job: { id: "j-1", kind: "wake" } },
    ]);
    const held = Number(
      Reflect.get(Object(Reflect.get(Object(frames[0]), "job")), "lease_until"),
    );
    expect(held - Date.now()).toBeGreaterThan(JobsSql.LEASE_MS);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await settle();
    expect(frames.at(-1)).toMatchObject({
      kind: "job",
      job: { kind: "start", session: "a-1" },
    });
    // Online is the socket being open, and connecting wrote no row: the runner row is as registered.
    const view = await ok(RN1, "GET", "/", runnerSeal);
    expect(view).toMatchObject({
      online: true,
      runner: { askedAt: null, leftAt: null },
    });
    ws.close(1000, "shutdown");
    await settle();
  });

  it("hands a new socket what the runner holds, and closes the old one", async () => {
    await buildWorld();
    const first = await connect();
    expect(jobIds(first.frames)).toEqual(["j-1"]);
    const second = await connect();
    // githostd restarted: what it held and hadn't answered comes again (it ignores one it's running).
    expect(jobIds(second.frames)).toEqual(["j-1"]);
    expect(first.closes).toEqual([4001]);
    // The old one going isn't the runner leaving: the new one is open.
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      online: true,
      runner: { leftAt: null },
    });
    second.ws.close(1000, "shutdown");
    await settle();
  });

  it("a job says its idle timeout each time it's handed: pushed, and again to a new socket", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    const first = await connect();
    const ann = start("a-1", 901, "ann");
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...ann,
      spec: { ...ann.spec, agent: { ...ann.spec.agent, remote_control: true } },
    });
    await settle();
    const second = await connect();
    for (const { frames } of [first, second])
      expect(frames.at(-1)).toMatchObject({
        kind: "job",
        job: { session: "a-1", idle_timeout_minutes: 0 },
      });
    second.ws.close(1000, "shutdown");
    await settle();
  });

  it("an answer hands the next job, once there's room", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    const { ws, frames } = await connect();
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await ok(RN1, "POST", "/jobs", session("session"), start("b-1", 902, "bo"));
    await settle();
    // Capacity 1: the second start waits for a place.
    expect(jobIds(frames)).toHaveLength(1);
    const firstId = String(jobIds(frames)[0]);
    await ok(RN1, "POST", "/jobs/" + firstId + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-a",
    });
    // Running now, so still no room.
    await settle();
    expect(jobIds(frames)).toHaveLength(1);
    await ok(RN1, "PUT", "/sessions/a-1/state", runnerSeal, {
      state: "asleep",
    });
    await settle();
    expect(frames.at(-1)).toMatchObject({
      kind: "job",
      job: { kind: "start", session: "b-1" },
    });
    ws.close(1000, "shutdown");
    await settle();
  });

  it("going silent past the watch is a failure, seen without a heartbeat row", async () => {
    await buildWorld();
    const { closes } = await connect();
    // The watch an alarm runs, as if STALE_MS passed with no ping.
    const next = await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return LinkOps.watch(context, Date.now() + LinkOps.STALE_MS + 1_000);
    });
    expect(next).toBeUndefined();
    await settle();
    expect(closes).toEqual([4002]);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      online: false,
      runner: { leftHow: "failed" },
    });
  });

  it("an idle computer keeps no alarm, and a silent one is offline the moment it's asked", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const { closes } = await connect();
    const alarm = await inside(
      async (_instance, state) => await state.storage.getAlarm(),
    );
    // Nothing runs there and nothing is held: its death strands nothing, so nothing watches it.
    expect(alarm).toBeNull();
    const asked = await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return LinkOps.online(context, Date.now() + LinkOps.STALE_MS + 1_000);
    });
    expect(asked).toBe(false);
    await settle();
    expect(closes).toEqual([4002]);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      online: false,
      runner: { leftHow: "failed" },
    });
  });

  it("a computer running a session is watched every five minutes", async () => {
    await buildWorld();
    const { ws } = await connect();
    const alarm = await inside(
      async (_instance, state) => await state.storage.getAlarm(),
    );
    expect(alarm).not.toBeNull();
    expect(Number(alarm) - Date.now()).toBeLessThanOrEqual(LinkOps.WATCH_MS);
    ws.close(1000, "shutdown");
    await settle();
  });

  it("a short drop writes the leaving once, and coming back within the grace moves nothing", async () => {
    const f = await buildWorld();
    const { ws } = await connect();
    ws.close(4000, "network changed");
    await settle();
    const view = await ok(RN1, "GET", "/", runnerSeal);
    expect(view).toMatchObject({
      online: false,
      runner: { leftHow: "failed" },
    });
    const again = await connect();
    expect(jobIds(again.frames)).toEqual(["j-1"]);
    // The grace passes: it's back, so its sessions and what it holds stay as they are.
    await inside(async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = scheduled - ?",
        LinkActor.GRACE_MS,
      );
      instance.context = undefined;
      await instance.alarm();
    });
    expect(f.sent.filter((m) => m.state === "asleep")).toEqual([]);
    again.ws.close(1000, "shutdown");
    await settle();
  });

  it("gone past the grace, its running sessions are asleep and what it held waits for it", async () => {
    const f = await buildWorld();
    const { ws, frames } = await connect();
    // The wake answered: s-1 runs with nothing held. Then a start is handed and held.
    await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, { ok: true });
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await settle();
    const held = jobIds(frames).at(-1);
    ws.close(4003, "dropped");
    await settle();
    await inside(async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = scheduled - ?",
        LinkActor.GRACE_MS,
      );
      instance.context = undefined;
      await instance.alarm();
    });
    await drain();
    expect(f.sent).toContainEqual(
      expect.objectContaining({ session: "s-1", state: "asleep" }),
    );
    // The start it held is queued again: handed when it comes back.
    const back = await connect();
    expect(jobIds(back.frames)).toEqual([held]);
    back.ws.close(1000, "shutdown");
    await settle();
  });

  it("a job taken over HTTP before the socket came up is held, not failed when its lease lapses", async () => {
    const f = await buildWorld();
    // Taken over HTTP, and its two-minute lease lapsed while it runs: a stop saving its work, say.
    expect(await ok(RN1, "POST", "/jobs/take", runnerSeal)).toMatchObject({
      job: { id: "j-1" },
    });
    await inside((_instance, state) => {
      state.storage.sql.exec("UPDATE jobs SET lease_until = 1");
    });
    const { ws, frames } = await connect();
    // Handed again, for a githostd that restarted, and held as a pushed job is.
    expect(jobIds(frames)).toEqual(["j-1"]);
    const held = Number(
      Reflect.get(Object(Reflect.get(Object(frames[0]), "job")), "lease_until"),
    );
    expect(held - Date.now()).toBeGreaterThan(JobsSql.LEASE_MS);
    await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      LinkOps.watch(context, Date.now());
    });
    // Its answer is the one that counts.
    const answered = await ok(RN1, "POST", "/jobs/j-1/ack", runnerSeal, {
      ok: true,
    });
    expect(answered).toMatchObject({
      job: { state: "done", result: { ok: true } },
    });
    expect(
      f.sent.filter((m) => m.why?.includes("never answered") === true),
    ).toEqual([]);
    ws.close(1000, "shutdown");
    await settle();
  });

  it("a take answered as the socket opens holds its job as a push does", async () => {
    await fresh(RN1);
    await register(RN1, 2);
    const { ws } = await connect();
    // Queued without the socket hearing: the take under way as it opened gets there first.
    await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      JobsOps.enqueue(context, start("a-1", 901, "ann"), Date.now());
    });
    const taken = await ok(RN1, "POST", "/jobs/take", runnerSeal);
    const until = Number(
      Reflect.get(Object(Reflect.get(Object(taken), "job")), "lease_until"),
    );
    expect(until - Date.now()).toBeGreaterThan(JobsSql.LEASE_MS);
    ws.close(1000, "shutdown");
    await settle();
  });

  it("a computer removed is offline at once, its socket closed", async () => {
    await buildWorld();
    const { closes } = await connect();
    await ok(RN1, "POST", "/revoke", person);
    await settle();
    expect(closes).toEqual([4003]);
    const now = await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return { online: LinkOps.online(context), how: context.entity.leftHow };
    });
    expect(now).toEqual({ online: false, how: "shutdown" });
  });

  it("a removed computer reconnecting on its seal is refused, and handed nothing it held", async () => {
    await buildWorld();
    const first = await connect();
    // The fixture's wake, held by the runner while it's connected.
    expect(jobIds(first.frames)).toEqual(["j-1"]);
    await ok(RN1, "POST", "/revoke", person);
    await settle();
    const res = await call(RN1, "GET", "/socket", runnerSeal, null, {
      Upgrade: "websocket",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: "revoked" });
    expect(res.webSocket).toBeNull();
    expect(first.closes).toEqual([4003]);
    // The socket refuses it itself too, past the edge's check: nothing accepted, nothing handed.
    const direct = await inside((instance, state) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      let status: number | undefined;
      try {
        instance.socket(
          new Request("https://runner-queue.local/socket", {
            headers: { Upgrade: "websocket" },
          }),
          context,
        );
      } catch (error) {
        status = Number(Reflect.get(Object(error), "status"));
      }
      return { status, open: state.getWebSockets(LinkOps.PUSH).length };
    });
    expect(direct).toEqual({ status: 403, open: 0 });
  });

  it("auth closes a removed computer's queue on its runner-removed seal, for its owner only, as often as it asks", async () => {
    await buildWorld();
    const { closes } = await connect();
    const removedFor = (
      who: "person" | "stranger",
      purpose = "runner-removed",
    ): Caller => ({ kind: "service", iss: "auth", purpose, for: who });
    // Another owner's, or another of auth's purposes, closes nothing.
    expect(
      (await call(RN1, "POST", "/revoke", removedFor("stranger"))).status,
    ).toBe(404);
    expect(
      (await call(RN1, "POST", "/revoke", removedFor("person", "session")))
        .status,
    ).toBe(401);
    await settle();
    expect(closes).toEqual([]);
    expect(
      (await call(RN1, "POST", "/revoke", removedFor("person"))).status,
    ).toBe(204);
    await settle();
    expect(closes).toEqual([4003]);
    const first = await inside((instance) => instance.initContext()?.entity);
    // Again, as auth's queue may: nothing changes, revokedAt still says when it first was.
    expect(
      (await call(RN1, "POST", "/revoke", removedFor("person"))).status,
    ).toBe(204);
    const again = await inside((instance) => instance.initContext()?.entity);
    expect(first?.revokedAt).not.toBeNull();
    expect(again?.revokedAt).toBe(first?.revokedAt);
  });

  it("a removed computer's queue pushes nothing, not even what it holds", async () => {
    await buildWorld();
    const { ws, frames } = await connect();
    expect(jobIds(frames)).toEqual(["j-1"]);
    const pushed = await inside((instance) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      // Revoked here and nowhere else: its socket is still open, as if the revoke's close were lost.
      RunnerQueueSql.revoke(context.sql, Date.now());
      const revoked = instance.initContext();
      if (revoked === undefined) throw new Error("not constructed");
      return {
        again: JobsOps.push(revoked, Date.now(), true),
        fresh: JobsOps.push(revoked, Date.now(), false),
      };
    });
    expect(pushed).toEqual({ again: [], fresh: [] });
    ws.close(1000, "shutdown");
    await settle();
  });

  it("a silent socket leaves once: its close, heard after, doesn't start the grace over", async () => {
    await buildWorld();
    const { ws } = await connect();
    const at = Date.now() + LinkOps.STALE_MS + 1_000;
    const left = await inside((instance, state) => {
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      const socket = state.getWebSockets(LinkOps.PUSH)[0];
      if (socket === undefined) throw new Error("no socket");
      LinkOps.watch(context, at);
      LinkOps.closed(context, socket, 1006, "", at + 60_000);
      return {
        at: context.entity.leftAt,
        lost: state.storage.sql
          .exec(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'link/lost'",
          )
          .one()["n"],
      };
    });
    expect(left).toEqual({ at, lost: 1 });
    ws.close(1000, "");
    await settle();
  });

  it("is a computer's: a container takes over HTTP", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    const plain = await call(RN1, "GET", "/socket", runnerSeal);
    expect(plain.status).toBe(426);
  });
});

describe("a stop nobody answers", () => {
  /** As if `ms` had passed since everything was queued: the queue's messages, and its jobs. */
  async function later(ms: number): Promise<void> {
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      async (instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = scheduled - ?",
          ms,
        );
        state.storage.sql.exec(
          "UPDATE jobs SET created_at = created_at - ?",
          ms,
        );
        instance.context = undefined;
        await instance.alarm();
      },
    );
  }
  const agent = start("", 901, "ann").spec.agent;
  const stopOf = (sessionId: string): RunnerQueue.EnqueueBody => ({
    ...start("", 901, "ann"),
    spec: { kind: "stop", agent, session: sessionId },
  });
  const running = async (): Promise<void> => {
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const first = await take();
    await ok(RN1, "POST", "/jobs/" + (first?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
      native_id: "n-1",
    });
  };

  it("ends it, not confirmed, past its bound, and the agent may start again", async () => {
    const f = await fresh(RN1);
    await running();
    // The computer takes the stop and goes away with the session running: nothing answers it.
    await ok(RN1, "POST", "/jobs", session("session"), stopOf("a-1"));
    const stop = await take();
    expect(stop).toMatchObject({ kind: "stop", session: "a-1" });
    await later(JobsOps.STOP_BOUND_MS - 60_000);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      sessions: [{ id: "a-1", state: "stopping" }],
    });
    await later(60_000);
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "a-1",
      state: "ended",
      why: "stopped, not confirmed: its runner didn't answer within 25 minutes",
    });
    // The computer comes back and answers late: settled already, nothing moves again.
    const told = f.sent.length;
    await ok(RN1, "POST", "/jobs/" + (stop?.id ?? "") + "/ack", runnerSeal, {
      ok: true,
    });
    await drain();
    expect(f.sent.length).toBe(told);
    const again = await call(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-2", 901, "ann"),
    );
    expect(again.status).toBe(201);
  });

  it("settles one asked again past its bound at once, as auth's own hour does", async () => {
    const f = await fresh(RN1);
    await running();
    await ok(RN1, "POST", "/jobs", session("session"), stopOf("a-1"));
    // A stop queued before its bound was: no message ends it.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "DELETE FROM actor_queue WHERE type = 'jobs/unanswered'",
        );
        state.storage.sql.exec(
          "UPDATE jobs SET created_at = created_at - ?",
          JobsOps.STOP_BOUND_MS,
        );
      },
    );
    await ok(RN1, "POST", "/jobs", session("session"), stopOf("a-1"));
    await drain();
    expect(f.sent.at(-1)).toMatchObject({
      session: "a-1",
      state: "ended",
      why: "stopped, not confirmed: its runner didn't answer within 25 minutes",
    });
  });

  it("never runs a renewal whose session ended past its bound, nor ends the live one for it", async () => {
    // brand-lead, 17 Dec: its container took a renewal and went away; the renewal's session was
    // stopped and ended past its bound; the next container took the renewal again, ended the live
    // session for it and couldn't start the one that had ended.
    const f = await fresh(RN1);
    await running();
    await ok(RN1, "POST", "/jobs", session("session"), {
      ...start("a-2", 901, "ann"),
      spec: { kind: "fresh", agent, session: "a-2", ends: "a-1" },
    });
    // (This file's take() names every kind but start and stop a wake.)
    expect(await take()).toMatchObject({ session: "a-2" });
    await ok(RN1, "POST", "/jobs", session("session"), stopOf("a-2"));
    await later(JobsOps.STOP_BOUND_MS);
    await drain();
    expect(f.sent.at(-1)).toMatchObject({ session: "a-2", state: "ended" });
    // What the container held goes back in line, as when it ends (JobsSql.releaseHeld).
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (_instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE jobs SET state = 'queued', lease_until = NULL WHERE state = 'leased'",
        );
      },
    );
    const told = f.sent.length;
    let next = await take();
    while (next !== null && next.kind === "stop") next = await take();
    expect(next).toBeNull();
    await drain();
    expect(f.sent.slice(told)).not.toContainEqual(
      expect.objectContaining({ session: "a-1", state: "ended" }),
    );
  });
});

describe("a remove", () => {
  it("is refused on a person's own computer: it's for a container's home", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const base = start("a-1", 901, "ann");
    const res = await call(RN1, "POST", "/jobs", session("session"), {
      ...base,
      spec: {
        kind: "remove",
        agent: base.spec.agent,
        session: "a-1",
        path: "program/.git",
      },
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ type: "not-a-container" });
  });
});

describe("a start no runner takes", () => {
  /** Run the queue's alarm as if `ms` had passed since everything was queued, `quiet` since the last report. */
  async function later(ms: number, quiet = ms): Promise<void> {
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      async (instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = scheduled - ?",
          ms,
        );
        state.storage.sql.exec(
          "UPDATE runner SET seen_at = seen_at - ? WHERE seen_at IS NOT NULL",
          quiet,
        );
        // The object restarted, so what a report told it is gone; it has been up a deadline, long
        // enough to have heard the computer's next report had there been one.
        instance.context = undefined;
        const context = instance.initContext();
        if (context !== undefined)
          instance.context = {
            ...context,
            startedAt: context.startedAt - UntakenActor.DEADLINE_MS,
          };
        await instance.alarm();
      },
    );
  }
  const report = (): Promise<unknown> =>
    ok(RN1, "POST", "/report", runnerSeal, { sessions: [], folders: [] });

  it("fails at its deadline when its computer is out of touch, and the agent's record hears it never started", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    await later(UntakenActor.DEADLINE_MS - 60_000);
    expect(f.sent.filter((m) => m.state === "ended")).toEqual([]);
    await later(60_000);
    expect(f.sent.at(-1)).toMatchObject({
      session: "a-1",
      state: "ended",
      why: "failed: never started: no runner took it, and studio has never been in touch with githost",
    });
    // Its job is done: the computer, back, doesn't start it.
    expect(await take()).toBeNull();
  });

  it("waits on while its computer is in touch and full, and fails once it's gone quiet", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    const first = await take();
    if (first === null) throw new Error("no job");
    await ok(RN1, "POST", "/jobs/" + first.id + "/ack", runnerSeal, {
      ok: true,
    });
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("b-1", 902, "bob"),
    );
    // It reported a minute before the deadline: in touch.
    await report();
    await later(UntakenActor.DEADLINE_MS, 60_000);
    expect(f.sent.filter((m) => m.session === "b-1")).toEqual([]);
    // Its computer last reported a deadline ago, and has said nothing since.
    await later(UntakenActor.DEADLINE_MS);
    const ended = f.sent.filter((m) => m.session === "b-1");
    expect(ended.map((m) => m.state)).toEqual(["ended"]);
    expect(ended[0]?.why).toMatch(
      /^failed: never started: no runner took it, and studio hasn't been in touch with githost since \d{4}-\d\d-\d\d \d\d:\d\d UTC$/,
    );
  });

  it("waits for a computer an object just started hasn't heard yet: its report is held in memory", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    // Each alarm finds an object that has just started, as one with nothing else to do is evicted.
    const started = (ms: number): Promise<void> =>
      runInDurableObject(
        env.RunnerQueueDomain.getByName(RN1),
        async (instance: RunnerQueueDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "UPDATE actor_queue SET scheduled = scheduled - ?",
            ms,
          );
          instance.context = undefined;
          await instance.alarm();
        },
      );
    await started(UntakenActor.DEADLINE_MS);
    expect(f.sent.filter((m) => m.state === "ended")).toEqual([]);
    // It has had its time, and the computer said nothing: the start fails, however new the object is.
    await started(UntakenActor.IN_TOUCH_MS);
    expect(f.sent.at(-1)).toMatchObject({ session: "a-1", state: "ended" });
  });

  it("keeps when its runner last asked for work, for the engine's silence check, across a restart", async () => {
    await fresh(RN1);
    await register(RN1, 1);
    expect(await ok(RN1, "GET", "/", runnerSeal)).toMatchObject({
      askedAt: null,
    });
    const before = Date.now();
    await take();
    // The object restarts (a deploy): what it held in memory is gone, and what it stored isn't.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(RN1),
      (instance: RunnerQueueDomain) => {
        instance.context = undefined;
        instance.askedAt = undefined;
      },
    );
    const view: unknown = await ok(RN1, "GET", "/", runnerSeal);
    expect(Reflect.get(Object(view), "askedAt")).toBeGreaterThanOrEqual(before);
  });

  it("leaves a start a runner took alone", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(
      RN1,
      "POST",
      "/jobs",
      session("session"),
      start("a-1", 901, "ann"),
    );
    expect(await take()).not.toBeNull();
    await later(UntakenActor.DEADLINE_MS);
    expect(f.sent.filter((m) => m.state === "ended")).toEqual([]);
  });
});

describe("a container runner", () => {
  const CN = "rc0ffee";
  const seal: Caller = { kind: "runner", runner: "c0ffee", owner: "person" };
  const firstJob = (
    sessionId: string,
    agentId = 901,
  ): RunnerQueue.EnqueueBody => ({
    ...start(sessionId, agentId, "ann"),
    container: { runnerId: "c0ffee", ownerType: "User", name: "ann" },
  });

  /** Run whatever the queue holds as if `ms` had passed since it was queued. */
  async function later(ms: number): Promise<void> {
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(CN),
      async (instance: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = scheduled - ?",
          ms,
        );
        state.storage.sql.exec(
          "UPDATE boot SET since = since - ?, place_until = place_until - ?",
          ms,
          ms,
        );
        state.storage.sql.exec(
          "UPDATE jobs SET lease_until = lease_until - ? WHERE lease_until IS NOT NULL",
          ms,
        );
        await instance.alarm();
      },
    );
  }

  const takeAs = async (): Promise<unknown> =>
    Reflect.get(Object(await ok(CN, "POST", "/jobs/take", seal)), "job");
  const idOf = (job: unknown): string => String(Reflect.get(Object(job), "id"));

  it("is made by its first job, for that agent alone, and boots its container", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(f.boots).toEqual([
      { runnerId: "c0ffee", ownerId: A.person, agentId: 901 },
    ]);
    const view = await ok(CN, "GET", "/", seal);
    expect(view).toMatchObject({
      runner: { kind: "container", capacity: 1, agentId: 901 },
    });
    const other = await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      firstJob("c-2", 902),
    );
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ type: "wrong-agent" });
  });

  it("boots at the size its start chose, kept for its later boots, and only its agent's starts change it", async () => {
    const f = await fresh(CN);
    const sized = (
      sessionId: string,
      size: "standard-2" | "standard-4",
      agentId = 901,
    ): RunnerQueue.EnqueueBody => {
      const job = firstJob(sessionId, agentId);
      return job.container === undefined
        ? job
        : { ...job, container: { ...job.container, size } };
    };
    await ok(
      CN,
      "POST",
      "/jobs",
      session("session"),
      sized("c-1", "standard-4"),
    );
    await later(0);
    expect(f.boots).toEqual([
      {
        runnerId: "c0ffee",
        ownerId: A.person,
        agentId: 901,
        size: "standard-4",
      },
    ]);
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      sized("c-2", "standard-2", 902),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { size: "standard-4" },
    });
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      sized("c-3", "standard-2"),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { size: "standard-2" },
    });
  });

  it("holds a session's job back from a container of another size while nothing runs there, so the next is that size", async () => {
    const f = await fresh(CN);
    const job = firstJob("c-1");
    await ok(
      CN,
      "POST",
      "/jobs",
      session("session"),
      job.container === undefined
        ? job
        : { ...job, container: { ...job.container, size: "standard-4" } },
    );
    const takeSized = async (size: string): Promise<unknown> =>
      Reflect.get(
        Object(await ok(CN, "POST", "/jobs/take", seal, { size })),
        "job",
      );
    // The container running is the old size, and nothing runs there: nothing to take, so it ends.
    expect(await takeSized("standard-1")).toBeNull();
    // Its end boots the next for the job still waiting, at the size asked.
    await later(0);
    const before = f.boots.length;
    const start = Date.now();
    await ok(CN, "POST", "/ended", seal, {
      ran: { start, from: start, to: start + 60_000 },
    });
    await later(0);
    expect(f.boots.slice(before)).toEqual([
      expect.objectContaining({ size: "standard-4" }),
    ]);
    // One of the size asked takes it.
    expect(idOf(await takeSized("standard-4"))).not.toBe("undefined");
  });

  it("gives a held job to the container running once it has waited long enough", async () => {
    await fresh(CN);
    const job = firstJob("c-1");
    await ok(
      CN,
      "POST",
      "/jobs",
      session("session"),
      job.container === undefined
        ? job
        : { ...job, container: { ...job.container, size: "standard-4" } },
    );
    await runInDurableObject(
      env.RunnerQueueDomain.getByName(CN),
      (_: RunnerQueueDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE jobs SET created_at = created_at - ?",
          3 * 60_000,
        );
      },
    );
    // Past the wait, the container running takes it at the size it has.
    const taken: unknown = Reflect.get(
      Object(await ok(CN, "POST", "/jobs/take", seal, { size: "standard-1" })),
      "job",
    );
    expect(taken).not.toBeNull();
  });

  it("boots with the image its start chose, kept for its later boots, and a size asked meanwhile keeps it", async () => {
    const f = await fresh(CN);
    const chose = (
      sessionId: string,
      container: { image?: "web"; size?: "standard-4" },
    ): RunnerQueue.EnqueueBody => {
      const job = firstJob(sessionId);
      return job.container === undefined
        ? job
        : { ...job, container: { ...job.container, ...container } };
    };
    await ok(
      CN,
      "POST",
      "/jobs",
      session("session"),
      chose("c-1", { image: "web" }),
    );
    await later(0);
    expect(f.boots[0]).toMatchObject({ image: "web" });
    expect(f.boots[0]).not.toHaveProperty("size");
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      chose("c-2", { size: "standard-4" }),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { image: "web", size: "standard-4" },
    });
  });

  it("boots with no size when no start chose one, so the engine keeps its own", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(f.boots[0]).not.toHaveProperty("size");
  });

  it("raises its size to what a devcontainer needs at least, and never lowers it", async () => {
    await fresh(CN);
    const needs = (
      sessionId: string,
      container: {
        sizeAtLeast: "standard-2" | "standard-3";
        size?: "standard-4";
      },
    ): RunnerQueue.EnqueueBody => {
      const job = firstJob(sessionId);
      return job.container === undefined
        ? job
        : { ...job, container: { ...job.container, ...container } };
    };
    await ok(
      CN,
      "POST",
      "/jobs",
      session("session"),
      needs("c-1", { sizeAtLeast: "standard-2" }),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { size: "standard-2" },
    });
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      needs("c-2", { sizeAtLeast: "standard-3" }),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { size: "standard-3" },
    });
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      needs("c-3", { sizeAtLeast: "standard-2", size: "standard-4" }),
    );
    await call(
      CN,
      "POST",
      "/jobs",
      session("session"),
      needs("c-4", { sizeAtLeast: "standard-2" }),
    );
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      runner: { size: "standard-4" },
    });
  });

  it("carries a start's devcontainer to the runner as it was made, and refuses one that isn't", async () => {
    await fresh(CN);
    const { devcontainer } = await devcontainerStart(
      ".devcontainer.json",
      "d".repeat(40),
      '{"containerEnv": {"A": "1"}, "postStartCommand": ["serve"]}',
    );
    const job = firstJob("c-1");
    const bad = await call(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { ...job.spec, devcontainer: { ...devcontainer, waitFor: "x" } },
    });
    expect(bad.status).toBe(400);
    await ok(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { ...job.spec, devcontainer },
    });
    expect(await takeAs()).toMatchObject({ devcontainer });
  });

  it("takes an agent with a budget whatever its last container said of its plugin", async () => {
    await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n-1",
    });
    // A container from an older image, that couldn't keep a budget, and its session ended.
    await ok(CN, "POST", "/report", seal, {
      sessions: [{ session: "c-1", agent: "ann", state: "ended" }],
      folders: [],
      budgets: false,
    });
    const next = await call(CN, "POST", "/jobs", session("session"), {
      ...start("c-2", 901, "ann"),
      spec: {
        kind: "start",
        agent: { login: "ann", name: "ann", email: "ann@x.test", budget: true },
        session: "c-2",
      },
    });
    expect(next.status, await next.clone().text()).toBe(201);
    await next.body?.cancel();
  });

  it("charges the minutes its container ran to its owner, once a run, before anything moves", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n-1",
    });
    const from = Date.UTC(2026, 11, 31, 23, 58, 0);
    // Three minutes and a second, ending in the new year: charged there, as four minutes.
    const ran = { ran: { from, to: from + 3 * 60_000 + 1_000 } };
    f.failSends = true;
    const failed = await call(CN, "POST", "/ended", seal, ran);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    await failed.body?.cancel();
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-1", state: "running" }],
    });
    f.failSends = false;
    await ok(CN, "POST", "/ended", seal, ran);
    expect(f.charges).toEqual([
      {
        tenantId: A.person,
        body: {
          chargeKey: "container:c0ffee:" + String(from) + ":" + String(from),
          period: "2027-01",
          seconds: 240,
        },
      },
    ]);
    // An engine that says nothing of when charges nothing; nonsense is refused.
    await ok(CN, "POST", "/ended", seal, {});
    expect(f.charges).toHaveLength(1);
    const wrong = await call(CN, "POST", "/ended", seal, {
      ran: { from, to: from - 1 },
    });
    expect(wrong.status).toBe(400);
    await wrong.body?.cancel();
  });

  it("charges a running container each hour, and its end only the rest, up to a whole minute", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const start = Date.UTC(2026, 11, 16, 6, 0, 0);
    const hour = start + 60 * 60_000 + 500;
    await ok(CN, "POST", "/ran", seal, {
      ran: { start, from: start, to: hour },
    });
    // Told again, the same key: the Tenant counts it once.
    await ok(CN, "POST", "/ran", seal, {
      ran: { start, from: start, to: hour },
    });
    await ok(CN, "POST", "/ended", seal, {
      ran: { start, from: hour, to: hour + 10 * 60_000 },
    });
    expect(f.charges.map((c) => c.body)).toEqual([
      {
        chargeKey: "container:c0ffee:" + String(start) + ":" + String(start),
        period: "2026-12",
        seconds: 3601,
      },
      {
        chargeKey: "container:c0ffee:" + String(start) + ":" + String(start),
        period: "2026-12",
        seconds: 3601,
      },
      {
        chargeKey: "container:c0ffee:" + String(start) + ":" + String(hour),
        period: "2026-12",
        // 70 minutes and half a second in all: 71 minutes, less the hour and a second charged.
        seconds: 71 * 60 - 3601,
      },
    ]);
  });

  it("isn't booted to start a session once its owner's minutes are spent, and says why; a stop is", async () => {
    const f = await fresh(CN);
    f.minutesRefused = "ann has used 2,100 minutes in December";
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(f.admits).toEqual([A.person]);
    expect(f.boots).toEqual([]);
    const sent = JSON.stringify(f.sent);
    expect(sent).toContain(
      "githost couldn't run it: ann has used 2,100 minutes",
    );
    // With minutes again, a start boots it.
    f.minutesRefused = null;
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-2"));
    await later(0);
    expect(f.boots).toHaveLength(1);
  });

  it("puts a renewed session to sleep, not to work, when no container comes up to renew it", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await ok(CN, "POST", "/jobs/" + idOf(await takeAs()) + "/ack", seal, {
      ok: true,
      native_id: "n-1",
    });
    // Renewed while it runs; then its container is gone, and its owner's minutes with it.
    const first = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...first,
      spec: { ...first.spec, kind: "fresh", session: "c-2", ends: "c-1" },
    });
    await ok(CN, "POST", "/ended", seal, {});
    f.minutesRefused = "ann has used 2,100 minutes in December";
    await later(0);
    // With no container there's no report, so nothing would ever correct a "running".
    expect(f.sent.slice(-2)).toMatchObject([
      { session: "c-2", state: "ended" },
      { session: "c-1", state: "asleep", why: Inbound.NOT_RENEWED },
    ]);
  });

  it("waits for a place among its owner's agents running at once, renews it, and gives it back", async () => {
    const f = await fresh(CN);
    f.placesFull = true;
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(f.boots).toEqual([]);
    // Waiting for a place is never given up on, however long: an hour, asking each minute.
    for (let i = 0; i < 60; i++) await later(60_000);
    expect(f.boots).toEqual([]);
    expect(JSON.stringify(f.sent)).not.toContain("couldn't run it");
    // A Tenant that doesn't answer is waited out too, so nothing boots past the cap meanwhile.
    f.placesFull = false;
    f.placesAway = true;
    for (let i = 0; i < 5; i++) await later(60_000);
    expect(f.boots).toEqual([]);
    f.placesAway = false;
    await later(60_000);
    expect(f.boots).toHaveLength(1);
    expect(f.placeAsks.at(-1)).toEqual({ holds: false, wants: true });
    // Its reports renew it only as it nears its end; its end gives it back.
    const asks = f.placeAsks.length;
    await ok(CN, "POST", "/report", seal, {
      sessions: [],
      folders: [],
      budgets: true,
    });
    expect(f.placeAsks).toHaveLength(asks);
    await ok(CN, "POST", "/ended", seal, {});
    expect(f.placeAsks.at(-1)).toEqual({ holds: false, wants: false });
  });

  it("takes no place past the cap for a container that runs without one, and renews only one it has", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(f.boots).toHaveLength(1);
    expect(f.placeAsks.at(-1)).toEqual({ holds: false, wants: true });
    const report = { sessions: [], folders: [], budgets: true };
    // Near its end, a place it has is renewed.
    await later(6 * 60_000);
    await ok(CN, "POST", "/report", seal, report);
    expect(f.placeAsks.at(-1)).toEqual({ holds: true, wants: false });
    // Its lease lapses unrenewed while the Tenant doesn't answer: the place is gone, and the
    // container runs on without one. Its reports may then only take a free place, never claim one,
    // since the Tenant keeps whatever is claimed.
    f.placesAway = true;
    await later(16 * 60_000);
    await ok(CN, "POST", "/report", seal, report);
    f.placesAway = false;
    f.placesFull = true;
    const asks = f.placeAsks.length;
    await ok(CN, "POST", "/report", seal, report);
    await ok(CN, "POST", "/report", seal, report);
    expect(f.placeAsks.slice(asks)).toEqual([
      { holds: false, wants: true },
      { holds: false, wants: true },
    ]);
    // Once one is free it has it, and from then on renews it.
    f.placesFull = false;
    await ok(CN, "POST", "/report", seal, report);
    expect(f.placeAsks.at(-1)).toEqual({ holds: false, wants: true });
    await later(6 * 60_000);
    await ok(CN, "POST", "/report", seal, report);
    expect(f.placeAsks.at(-1)).toEqual({ holds: true, wants: false });
  });

  it("is made by auth only, and never registered", async () => {
    await fresh(CN);
    const byRepo: Caller = {
      kind: "service",
      iss: "repo",
      purpose: "dispatch",
      for: null,
    };
    for (const caller of [byRepo, person]) {
      const res = await call(CN, "POST", "/jobs", caller, firstJob("c-1"));
      expect(res.status).toBe(404);
      await res.body?.cancel();
    }
    const registered = await call(CN, "POST", "/", person, {
      runnerId: "c0ffee",
      ownerId: A.person,
      ownerType: "User",
      name: "mine",
      kind: "container",
      capacity: 1,
    });
    expect(registered.status).toBe(400);
    await registered.body?.cancel();
  });

  it("asks again while the job waits, and stops once it's taken and answered", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await later(5_000);
    await later(10_000);
    expect(f.boots.length).toBe(3);
    const job = await takeAs();
    // Held: nothing to ask for until its lease lapses.
    await later(60_000);
    expect(f.boots.length).toBe(3);
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n",
    });
    await later(600_000);
    expect(f.boots.length).toBe(3);
    expect(f.sent.map((m) => m.state)).toEqual(["running"]);
  });

  it("boots again when a lease lapses: the container died holding the job", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await takeAs();
    await later(60_000);
    expect(f.boots.length).toBe(1);
    await later(61_000);
    expect(f.boots.length).toBe(2);
  });

  it("boots for a stop too: the container may be asleep with its session kept", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n",
    });
    await later(0);
    const before = f.boots.length;
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "c-1",
      },
    });
    await later(0);
    expect(f.boots.length).toBe(before + 1);
    expect(await takeAs()).toMatchObject({ kind: "stop", session: "c-1" });
  });

  it("tells auth when a session asleep on its owner's Claude limit may wake, and only with no why", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, { ok: true });
    const until = Date.now() + 3_600_000;
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      until,
    });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    // A why is a failure for good, whatever else is said; an until that isn't a time is none.
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      why: "API Error: 400",
      until,
    });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      until: "soon",
    });
    // The limit said only in words, as a githostd that took it for a failure says it: a wait of an
    // hour, never a failure for good (which nothing would wake). With an until, that until.
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    const before = Date.now();
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      why: "its last turn failed: You've hit your weekly limit",
    });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      why: "its last turn failed: Claude usage limit reached",
      until,
    });
    await later(0);
    const sent = f.sent.map((m) => [m.state, m.why, m.until]);
    expect(sent.slice(0, 6)).toEqual([
      ["running", null, null],
      ["asleep", null, until],
      ["running", null, null],
      [
        "asleep",
        "failed: its last turn failed: Claude's API refused the turn (400)",
        null,
      ],
      ["running", null, null],
      ["asleep", null, null],
    ]);
    expect(sent[7]?.[0]).toBe("asleep");
    expect(sent[7]?.[1]).toBeNull();
    const hour = Number(sent[7]?.[2]);
    expect(hour).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(hour).toBeLessThan(before + 3_700_000);
    expect(sent.slice(8)).toEqual([
      ["running", null, null],
      ["asleep", null, until],
    ]);
    // The reset in words, exactly as it came on githost.ai at 00:20Z: until the next 02:00 UTC.
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    const at = Date.now();
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      why: "its last turn failed: You've hit your weekly limit · resets 2am (UTC)",
    });
    await later(0);
    const reset = f.sent.at(-1);
    expect([reset?.state, reset?.why]).toEqual(["asleep", null]);
    const resetAt = Number(reset?.until);
    expect(new Date(resetAt).toISOString()).toMatch(/T02:00:00\.000Z$/);
    expect(resetAt).toBeGreaterThan(at);
    expect(resetAt).toBeLessThanOrEqual(at + 86_400_000);
  });

  it("keeps a failure that only mentions a limit, and stops waiting on the usage limit after a day of tries", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, { ok: true });
    for (const why of [
      "its last turn failed: API Error: 400 prompt is too long: 210000 tokens > 200000 limit",
      "its last turn failed: context limit reached",
      "its last turn failed: API Error: 429 rate limit for this organization",
    ]) {
      await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
      await ok(CN, "PUT", "/sessions/c-1/state", seal, {
        state: "asleep",
        why,
      });
    }
    await later(0);
    expect(
      f.sent.filter((m) => m.state === "asleep").map((m) => m.why),
    ).toEqual([
      "failed: its last turn failed: Claude's API refused the turn (400)",
      "failed: its last turn failed: Claude's API refused the turn",
      "failed: its last turn failed: Claude was busy and asked it to wait",
    ]);
    // An hourly wake that meets the limit again, 24 times in a row: then its maker hears, once.
    f.sent.length = 0;
    for (let i = 0; i < 24; i++) {
      await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
      await ok(CN, "PUT", "/sessions/c-1/state", seal, {
        state: "asleep",
        why: "its last turn failed: You've hit your limit",
      });
    }
    await later(0);
    const asleep = f.sent.filter((m) => m.state === "asleep");
    expect(asleep).toHaveLength(24);
    expect(
      asleep.slice(0, 23).every((m) => m.why === null && m.until !== null),
    ).toBe(true);
    expect(asleep[23]?.why).toMatch(
      /^failed: still on its owner's Claude usage limit after 24 waits in a row/,
    );
    // Asleep for anything else starts the count again.
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "asleep" });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      why: "its last turn failed: You've hit your weekly limit",
    });
    await later(0);
    const last = f.sent.at(-1);
    expect([last?.why, last?.until !== null]).toEqual([null, true]);
  });

  it("passes on why a turn failed as a cause in githost's words, never the turn's own text", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, { ok: true });
    const turn = "its last turn failed: ";
    const spent =
      "this agent's budget is spent, so the call wasn't made: whoever is above it can raise it";
    const cases = [
      // As a githostd from before it kept the text to itself says it.
      [
        "API Error: 400 words-of-the-run",
        "Claude's API refused the turn (400)",
      ],
      ["API Error: 401 words-of-the-run", "Claude refused its sign-in"],
      ["API Error: 529 words-of-the-run", "Claude was unavailable (529)"],
      ["words-of-the-run", "Claude's API refused the turn"],
      ["API Error: 400 T" + spent.slice(1), spent],
      // As one says it now: the same, unless something is added.
      [
        "Claude's API refused the turn (413)",
        "Claude's API refused the turn (413)",
      ],
      [
        "Claude's API refused the turn (413) words-of-the-run",
        "Claude's API refused the turn",
      ],
    ] as const;
    for (const [why] of cases) {
      await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
      await ok(CN, "PUT", "/sessions/c-1/state", seal, {
        state: "asleep",
        why: turn + why,
      });
    }
    await later(0);
    expect(
      f.sent.filter((m) => m.state === "asleep").map((m) => m.why),
    ).toEqual(cases.map(([, cause]) => "failed: " + turn + cause));
    expect(JSON.stringify(f.sent)).not.toContain("words-of-the-run");
  });

  it("makes causes of the raw words it stored, in its sessions and the moves still on their way (queue-causes 1)", async () => {
    await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const turn = "failed: its last turn failed: ";
    const gaveUp =
      "failed: still on its owner's Claude usage limit after 24 waits in a row, so it isn't woken again until someone does";
    const cases: readonly (readonly [string | null, string | null])[] = [
      [
        turn + "API Error: 400 words-of-the-run",
        turn + "Claude's API refused the turn (400)",
      ],
      [
        turn + "You've hit your weekly limit",
        turn + "Claude's usage limit was reached",
      ],
      [
        turn + "You've hit your context limit words-of-the-run",
        turn + "Claude's API refused the turn",
      ],
      [turn + "words-of-the-run", turn + "Claude's API refused the turn"],
      [
        turn + "Claude was unavailable (503)",
        turn + "Claude was unavailable (503)",
      ],
      [gaveUp + " (words-of-the-run)", gaveUp],
      [
        "failed: every container is in use",
        "failed: every container is in use",
      ],
      ["stopped", "stopped"],
      [null, null],
    ];
    const rows = await runInDurableObject(
      env.RunnerQueueDomain.getByName(CN),
      (_instance: RunnerQueueDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        cases.forEach(([raw], i) => {
          sql.exec(
            "INSERT INTO sessions (session_id, agent_id, agent_login, state, since, why) VALUES (?, 1, 'a', 'asleep', 7, ?)",
            "raw-" + String(i),
            raw,
          );
          sql.exec(
            "INSERT INTO outbox (session, agent_id, state, why) VALUES (?, 1, 'asleep', ?)",
            "raw-" + String(i),
            raw,
          );
        });
        const read = () => [
          sql
            .exec(
              "SELECT * FROM sessions WHERE session_id LIKE 'raw-%' ORDER BY session_id",
            )
            .toArray(),
          sql
            .exec(
              "SELECT * FROM outbox WHERE session LIKE 'raw-%' ORDER BY seq",
            )
            .toArray(),
        ];
        const before = read();
        sql.exec(FAILED_CAUSES);
        const once = read();
        sql.exec(FAILED_CAUSES);
        return { before, once, twice: read() };
      },
    );
    expect(rows.once).toEqual(
      rows.before.map((table) =>
        table.map((r, i) => ({ ...r, why: cases[i]?.[1] })),
      ),
    );
    expect(rows.twice).toEqual(rows.once);
  });

  it("takes a stop as done when the engine won't run a container for it", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    const job = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(job) + "/ack", seal, {
      ok: true,
      native_id: "n",
    });
    await ok(CN, "PUT", "/sessions/c-1/state", seal, {
      state: "asleep",
      why: "API Error: 400",
    });
    f.booted = { kind: "refused", error: "This agent is revoked" };
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "c-1",
      },
    });
    await later(0);
    await later(0);
    expect(f.sent.map((m) => [m.state, m.why])).toEqual([
      ["running", null],
      // Its last turn failed for good: it says so, and nothing wakes it.
      [
        "asleep",
        "failed: its last turn failed: Claude's API refused the turn (400)",
      ],
      ["ended", "stopped"],
    ]);
  });

  it("tells a stopped session's end with what was kept of its work, as auth accepts it", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const started = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(started) + "/ack", seal, { ok: true });
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "c-1",
      },
    });
    const stop = await takeAs();
    await ok(CN, "POST", "/jobs/" + idOf(stop) + "/ack", seal, {
      ok: true,
      kept: [
        { repo: "clean", result: "nothing" },
        {
          repo: "site",
          repository: "ann/site",
          ref: "ended/ann/1",
          sha: "a".repeat(40),
        },
        { repo: "odd", repository: "../etc", result: "failed" },
      ],
    });
    await later(0);
    const end: unknown = JSON.parse(JSON.stringify(f.sent.at(-1)));
    expect(end).toMatchObject({ session: "c-1", state: "ended" });
    expect(Inbound.isSessionMovedMessage(end)).toBe(true);
    expect(end).toMatchObject({
      kept: [
        {
          repo: "clean",
          repository: null,
          ref: null,
          sha: null,
          result: "nothing",
          notes: [],
        },
        {
          repo: "site",
          repository: "ann/site",
          ref: "ended/ann/1",
          result: null,
          notes: [],
        },
        // A name that isn't a repository's shape is dropped, not passed on as a link.
        { repo: "odd", repository: null, result: "failed" },
      ],
    });
  });

  it("never boots for a start stopped before its container took it", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: {
        kind: "stop",
        agent: {
          login: "ann",
          name: "ann",
          email: "ann@x.test",
          budget: false,
        },
        session: "c-1",
      },
    });
    await later(0);
    await later(0);
    expect(f.boots).toEqual([]);
    expect(await takeAs()).toBeNull();
    expect(f.sent).toMatchObject([{ session: "c-1", state: "ended" }]);
  });

  it("fails the start, saying why, when the engine never can", async () => {
    const f = await fresh(CN);
    f.booted = { kind: "refused", error: "no containers run here" };
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await later(0);
    expect(f.sent).toMatchObject([
      {
        session: "c-1",
        state: "ended",
        why: "failed: githost couldn't run it: no containers run here",
      },
    ]);
  });

  it("fails the start after ten minutes nobody asks for work, with the last refusal", async () => {
    const f = await fresh(CN);
    f.booted = { kind: "retry", error: "every container is in use" };
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    await later(9 * 60_000);
    expect(f.sent).toEqual([]);
    await later(2 * 60_000);
    await later(0);
    expect(f.sent).toMatchObject([
      {
        state: "ended",
        why: "failed: githost couldn't run it: every container is in use",
      },
    ]);
    // The agent is free: it starts again, and the wait begins afresh.
    f.booted = { kind: "up", error: null };
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-2"));
    await later(0);
    expect(await takeAs()).toMatchObject({ session: "c-2" });
  });

  /** The agent started, then retired, its runner answering `ok` or not. */
  async function retired(ok_: boolean): Promise<Fakes> {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const ack = async (answer: object): Promise<void> => {
      const id: unknown = Reflect.get(Object(await takeAs()), "id");
      await ok(CN, "POST", `/jobs/${String(id)}/ack`, seal, answer);
    };
    await ack({ ok: true, native_id: "n" });
    await ok(CN, "POST", "/jobs", session("session"), {
      ...firstJob("c-1"),
      spec: { ...firstJob("c-1").spec, kind: "retire" },
    });
    await ack(ok_ ? { ok: true } : { ok: false, error: "push refused" });
    return f;
  }

  it("has a retired agent's folder deleted, asking until the engine takes it", async () => {
    const f = await retired(true);
    f.forgot = false;
    await later(0);
    expect(f.forgets).toEqual([
      { runnerId: "c0ffee", ownerId: A.person, agentId: 901 },
    ]);
    f.forgot = true;
    await later(11 * 60_000);
    await later(24 * 60 * 60_000);
    expect(f.forgets.length).toBe(2);
  });

  it("keeps a folder whose work couldn't be pushed for 30 days", async () => {
    const f = await retired(false);
    await later(29 * 24 * 60 * 60_000);
    expect(f.forgets).toEqual([]);
    await later(2 * 24 * 60 * 60_000);
    expect(f.forgets.length).toBe(1);
  });

  /** The engine's word that a container ended; `start`, the start of the container that ran. */
  const endReport = async (cut?: string, start?: number): Promise<void> => {
    await ok(CN, "POST", "/ended", seal, {
      cut,
      ...(start === undefined
        ? {}
        : { ran: { start, from: start, to: start + 120_000 } }),
    });
  };

  it("wakes nothing for a report that says it was cut off, which code in the container can send", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const boots = f.boots.length;
    await ok(CN, "POST", "/report", seal, {
      sessions: [],
      folders: [],
      cut: "x",
    });
    await later(0);
    expect(await takeAs()).toBeNull();
    expect(f.boots.length).toBe(boots);
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-1", state: "asleep" }],
    });
  });

  /** Its next job taken and answered ok; the job. */
  async function answered(): Promise<unknown> {
    const job = await takeAs();
    const id: unknown = Reflect.get(Object(job), "id");
    await ok(CN, "POST", `/jobs/${String(id)}/ack`, seal, {
      ok: true,
      native_id: "n",
    });
    return job;
  }

  it("tells its machine's state on each transition, and nothing while it's the same", async () => {
    const f = await fresh(CN);
    const said = (): (string | number | null)[][] =>
      f.machines.map((m) => [m.state, m.idleMinutes]);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await later(0);
    expect(said()).toEqual([["Starting", null]]);
    await answered();
    const report = (machine?: unknown) =>
      ok(CN, "POST", "/report", seal, {
        sessions: [{ session: "c-1", agent: "mona/a", state: "running" }],
        folders: [],
        ...(machine === undefined ? {} : { machine }),
      });
    // A githostd that doesn't say is up: it reports.
    await report();
    await report();
    expect(said()).toEqual([
      ["Starting", null],
      ["Available", null],
    ]);
    const up = { state: "Available", since: 1, idle_timeout_minutes: 10 };
    await report(up);
    // Its own clock moving isn't a transition.
    await report({ ...up, since: 2 });
    await report({ ...up, state: "ShuttingDown" });
    await ok(CN, "POST", "/ended", seal, {});
    await ok(CN, "POST", "/ended", seal, {});
    expect(said().slice(2)).toEqual([
      ["Available", 10],
      ["ShuttingDown", 10],
      ["Shutdown", 10],
    ]);
    expect(f.machines.at(-1)).toMatchObject({
      kind: "runner/machine",
      agentId: 901,
      runner: "c0ffee",
    });
    const wrong = await call(CN, "POST", "/report", seal, {
      sessions: [],
      folders: [],
      machine: { state: "Shutdown" },
    });
    expect(wrong.status).toBe(400);
  });

  it("takes no report once its container is gone, until it's asked up again", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const report = (state: string) =>
      ok(CN, "POST", "/report", seal, {
        sessions: [],
        folders: [],
        machine: { state, since: 1, idle_timeout_minutes: 10 },
      });
    await report("Available");
    // The engine's word that it's gone, then githostd's own last report arriving late, and a retry.
    await ok(CN, "POST", "/ended", seal, {});
    await report("ShuttingDown");
    await report("Available");
    expect(f.machines.map((m) => m.state).slice(-2)).toEqual([
      "Available",
      "Shutdown",
    ]);
    // A new githostd asking for work, its boot's answer lost: up again, and its reports count.
    await ok(CN, "POST", "/jobs/take", seal);
    await report("Available");
    expect(f.machines.map((m) => m.state).slice(-3)).toEqual([
      "Shutdown",
      "Starting",
      "Available",
    ]);
  });

  it("says its machine failed when nobody asked it to end", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await ok(CN, "POST", "/report", seal, { sessions: [], folders: [] });
    await ok(CN, "POST", "/ended", seal, { cut: "it ran out of memory" });
    expect(f.machines.map((m) => m.state).slice(-2)).toEqual([
      "Available",
      "Failed",
    ]);
  });

  it("tells a transition again when its send failed, dated when it happened", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const before = f.machines.length;
    f.failSends = true;
    const at = Date.now();
    await ok(CN, "POST", "/report", seal, { sessions: [], folders: [] });
    f.failSends = false;
    expect(f.machines.length).toBe(before);
    await later(60_000);
    const [told, ...more] = f.machines.slice(before);
    expect(more).toEqual([]);
    expect(told?.state).toBe("Available");
    expect(told?.at).toBeGreaterThanOrEqual(at);
    expect(told?.at).toBeLessThan(at + 30_000);
  });

  it("tells its agent once as its disk drops past each mark, and again only once there's room", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const disk = 8e9; // standard-1's, the default
    const free = async (fraction: number): Promise<void> => {
      await ok(CN, "POST", "/report", seal, {
        sessions: [],
        folders: [],
        disk_free: Math.round(disk * fraction),
      });
    };
    const told = (): number[] => f.disks.map((d) => d.free / d.total);
    await free(0.5);
    expect(f.disks).toEqual([]);
    // The send fails: told on the next report, a minute on.
    f.failSends = true;
    await free(0.14);
    f.failSends = false;
    expect(f.disks).toEqual([]);
    await free(0.14);
    expect(f.disks).toMatchObject([
      { kind: "runner/disk", agentId: 901, runner: "c0ffee", total: disk },
    ]);
    await free(0.13);
    await free(0.16); // not clearly clear of 15%: still told
    await free(0.14);
    expect(told()).toEqual([0.14]);
    await free(0.04);
    await free(0.06);
    await free(0.04);
    expect(told()).toEqual([0.14, 0.04]);
    await free(0.1); // clear of 5% (past 8%), and under 15% still
    await free(0.04);
    expect(told()).toEqual([0.14, 0.04, 0.04]);
    await free(0.3);
    await free(0.12);
    expect(told()).toEqual([0.14, 0.04, 0.04, 0.12]);
  });

  it("measures its disk against the total githostd reads, and the size's nominal disk without one", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const report = (body: Record<string, number>) =>
      ok(CN, "POST", "/report", seal, { sessions: [], folders: [], ...body });
    // 2 GB free is 25% of standard-1's nominal 8 GB, but 10% of the 20 GB disk it really has.
    await report({ disk_free: 2e9, disk_total: 20e9 });
    expect(f.disks).toMatchObject([{ free: 2e9, total: 20e9 }]);
    // A total of 0 (unread) or under what's free isn't the disk's: the nominal one stands in.
    const g = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await report({ disk_free: 1e9, disk_total: 0 });
    await report({ disk_free: 1e9, disk_total: 5e8 });
    expect(g.disks).toMatchObject([{ free: 1e9, total: 8e9 }]);
  });

  it("stops a session asleep at once, with no container booted for it", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "asleep" });
    await later(0);
    const boots = f.boots.length;
    const job = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { kind: "stop", agent: job.spec.agent, session: "c-1" },
    });
    await later(0);
    expect(f.boots.length).toBe(boots);
    expect(await takeAs()).toBeNull();
    expect(f.sent.at(-1)).toMatchObject({
      session: "c-1",
      state: "ended",
      why: "stopped",
    });
  });

  it("has a stop its ended container took done, with no container booted to do it again", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    const start = Date.now();
    await answered();
    const job = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { kind: "stop", agent: job.spec.agent, session: "c-1" },
    });
    await later(0);
    expect(await takeAs()).toMatchObject({ kind: "stop", session: "c-1" });
    const boots = f.boots.length;
    await endReport("its container stopped", start);
    await later(0);
    expect(f.boots.length).toBe(boots);
    expect(await takeAs()).toBeNull();
    expect(f.sent.at(-1)).toMatchObject({
      session: "c-1",
      state: "ended",
      why: "stopped",
    });
  });

  it("removes a folder from the agent's home, and tells its answer to whoever asked", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    const job = firstJob("c-1");
    const remove = (path: string): Promise<Response> =>
      call(CN, "POST", "/jobs", session("session"), {
        ...job,
        spec: {
          kind: "remove",
          agent: job.spec.agent,
          session: "c-1",
          path,
          by: "ann",
          by_id: 101,
        },
      });
    for (const path of ["", "/etc", ".", "./", "../x", "a/../../b", "a\0b"])
      expect((await remove(path)).status, path).toBe(400);
    expect((await remove("program/./.git/")).status).toBe(201);
    await later(0);
    const taken = await takeAs();
    expect(taken).toMatchObject({
      kind: "remove",
      session: "c-1",
      path: "program/.git",
    });
    await ok(CN, "POST", "/jobs/" + idOf(taken) + "/ack", seal, {
      ok: true,
      reclaimed: { bytes: 5_000_000_000, path: "/home/<user>/program/.git" },
      saved: false,
      why: "disk full",
    });
    await later(0);
    expect(f.removed).toEqual([
      expect.objectContaining({
        kind: "runner/removed",
        agentId: 901,
        job: idOf(taken),
        by: 101,
        path: "program/.git",
        ok: true,
        bytes: 5_000_000_000,
        saved: false,
        why: "disk full",
      }),
    ]);
    // The session is as it was: a remove moves none.
    expect(await ok(CN, "GET", "/", seal)).toMatchObject({
      sessions: [{ id: "c-1", state: "running" }],
    });
  });

  it("wakes a session cut off in the middle, saying how, and gives up after three in a row", async () => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    for (let i = 0; i < 2; i++) {
      await endReport("its container stopped (exit code 137)");
      const boots = f.boots.length;
      await later(0);
      expect(f.boots.length).toBe(boots + 1);
      expect(await answered()).toMatchObject({
        kind: "wake",
        session: "c-1",
        cut: "its container stopped (exit code 137)",
        agent: firstJob("c-1").spec.agent,
      });
    }
    await endReport("its container stopped (exit code 137)");
    await later(0);
    expect(await takeAs()).toBeNull();
    expect(f.sent.at(-1)).toMatchObject({
      session: "c-1",
      state: "asleep",
      why: "failed: stopped 3 times in a row while it worked, the last time because its container stopped (exit code 137)",
    });
  });

  /** c-1 asleep, and a wake for it taken by its container, started at the time this returns. */
  const wakeTaken = async (): Promise<{
    readonly f: ReturnType<typeof fakes>;
    readonly wake: unknown;
    readonly start: number;
  }> => {
    const f = await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "asleep" });
    const job = firstJob("c-1");
    await ok(CN, "POST", "/jobs", session("session"), {
      ...job,
      spec: { kind: "wake", agent: job.spec.agent, session: "c-1" },
    });
    await later(0);
    const start = Date.now();
    const wake = await takeAs();
    expect(wake).toMatchObject({ kind: "wake", session: "c-1" });
    return { f, wake, start };
  };

  it("offers a job its ended container had taken again at once, with a container booted for it", async () => {
    const { f, wake, start } = await wakeTaken();
    // Everything in the container killed as it woke the session: nothing answers the wake, and the
    // engine hears the end only when githostd hasn't asked for work for SILENT_BUSY_MS (10 minutes)
    // and a check (1): past the wake's lease, and short of its boot ask's give-up.
    await later(11 * 60_000);
    const boots = f.boots.length;
    await endReport(
      "githostd stopped reporting, and its container was ended",
      start,
    );
    await later(0);
    expect(f.boots.length).toBe(boots + 1);
    // The next container gets its own while to boot: it asks for work 9 minutes on.
    await later(9 * 60_000);
    // Its first take is that wake, not its failure.
    expect(await takeAs()).toMatchObject({
      id: idOf(wake),
      kind: "wake",
      session: "c-1",
    });
    expect(
      f.sent.filter((m) => m.why?.includes("never answered") === true),
    ).toEqual([]);
    expect(f.sent.filter((m) => m.why?.startsWith("failed") === true)).toEqual(
      [],
    );
  });

  it("frees what an ended container took once, however often its end is told", async () => {
    const { f, wake, start } = await wakeTaken();
    await later(3 * 60_000);
    await endReport(
      "githostd stopped reporting, and its container was ended",
      start,
    );
    await later(0);
    // The next container takes the wake; the engine, not having heard an answer, tells the end again.
    expect(idOf(await takeAs())).toBe(idOf(wake));
    const boots = f.boots.length;
    await endReport(
      "githostd stopped reporting, and its container was ended",
      start,
    );
    await later(0);
    expect(f.boots.length).toBe(boots);
    // The wake stays with the container that took it: nobody takes it twice.
    expect(await takeAs()).toBeNull();
    // That container's own end frees it.
    await endReport("its container stopped", start + 60_000);
    await later(0);
    expect(idOf(await takeAs())).toBe(idOf(wake));
  });

  it("counts afresh once the session has gone to sleep by itself", async () => {
    await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    for (let i = 0; i < 4; i++) {
      await endReport("it stopped");
      expect(await answered()).toMatchObject({ cut: "it stopped" });
      await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "asleep" });
      await ok(CN, "PUT", "/sessions/c-1/state", seal, { state: "running" });
    }
  });

  it("wakes nothing that was asleep, or that githost stopped", async () => {
    await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    await answered();
    await endReport();
    expect(await takeAs()).toBeNull();
    const view = await ok(CN, "GET", "/", seal);
    expect(view).toMatchObject({ sessions: [{ id: "c-1", state: "asleep" }] });
    await endReport("it stopped");
    expect(await takeAs()).toBeNull();
  });

  it("opens its agent's machine to auth alone, and says when the runner is someone's own computer", async () => {
    const visitor = (id: number): Sealed => ({
      kind: "claims",
      claims: { kind: "service", purpose: "machine", for: id },
    });
    await fresh(CN);
    await ok(CN, "POST", "/jobs", session("session"), firstJob("c-1"));
    expect(await ok(CN, "GET", "/machine/ls?path=", visitor(901))).toEqual({
      runner: { runnerId: "c0ffee", agentId: 901 },
      op: "ls",
    });
    await fresh(RN1);
    await register(RN1, 1);
    const answers: [number, unknown][] = [];
    for (const [queue, caller] of [
      [CN, visitor(902)],
      [RN1, visitor(901)],
      [RN1, person],
    ] as const) {
      const res = await call(queue, "GET", "/machine/ls?path=", caller);
      answers.push([res.status, Reflect.get(Object(await res.json()), "type")]);
    }
    expect(answers).toEqual([
      [404, "not-found"],
      [409, "own-computer"],
      [401, "unauthenticated"],
    ]);
  });

  it("carries a file's digest to the container, and the container's answer back as it came", async () => {
    const digest = "sha-256=:EUvRUfj7DFhkLSFw2krn18V5dyYKwsyJBTBsq2sqyrw=:";
    const sent: (string | null)[] = [];
    const ContainerDomain = {
      getByName: () => ({
        fetch: async (_url: string, init: RequestInit) => {
          sent.push(new Headers(init.headers).get("content-digest"));
          return Response.json(
            { type: "damaged" },
            { status: 422, headers: { "content-digest": digest } },
          );
        },
      }),
    };
    // Only the container's binding is a stand-in: the port and its seal are the Worker's own.
    const ports = portsFromEnv(Object.assign({}, env, { ContainerDomain }));
    const res = await ports.machine(
      { runnerId: "c0ffee", agentId: 901 },
      "file",
      new Request("https://queue.local/machine/file?path=x", {
        method: "PUT",
        body: "2x4",
        headers: { "content-digest": digest },
      }),
    );
    expect(sent).toEqual([digest]);
    expect(res.status).toBe(422);
    expect(res.headers.get("content-digest")).toBe(digest);
    expect(await res.json()).toEqual({ type: "damaged" });
  });

  it("never boots for a registered computer", async () => {
    const f = await fresh(RN1);
    await register(RN1, 1);
    await ok(RN1, "POST", "/jobs", session("session"), start("a-1", 901, "a"));
    await drain();
    expect(f.boots).toEqual([]);
  });
});
