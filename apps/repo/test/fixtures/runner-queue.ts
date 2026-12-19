// The RunnerQueue Domain's contract fixtures: one or more per caller's route (the owner through
// api; ci's dispatch in repo; Account's sessions and the wake consumer in auth; the runner, with
// its seal, through api). The world: runner "rn1" registered by person, capacity 2, with session
// "s-1" running for person's agent and nothing queued.

import type * as RunnerQueue from "../../src/runner-queue/runner-queue.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const queue = {
  class: "RunnerQueueDomain",
  name: "rrn1",
};

const seal = { kind: "runner", runner: "rn1", owner: "person" } as const;

const runnerVal: RunnerQueue.Val = {
  runnerId: "rn1",
  ownerId: ACCOUNTS.person,
  ownerType: "User",
  name: "studio",
  kind: "local",
  capacity: 2,
  agentId: null,
  createdAt: 0,
  revokedAt: null,
  seenAt: null,
  askedAt: null,
  diskFree: null,
  budgets: null,
  size: null,
  image: null,
  leftAt: null,
  leftHow: null,
  conditions: [],
  machineState: null,
  machineIdleMinutes: null,
};

const agent: RunnerQueue.JobAgent = {
  login: "mona-agent",
  name: "mona-agent",
  email: "mona-agent@agents.githost.test",
  budget: false,
};

const wakeSpec: RunnerQueue.JobSpec = {
  kind: "wake",
  agent,
  session: "s-1",
};

const job: RunnerQueue.Job = {
  ...wakeSpec,
  id: "j-1",
  lease_until: 120_000,
};

const RUNNER_QUEUE_FIXTURES = {
  theOwnerRegistersARunner: {
    name: "the owner registers a runner",
    method: "POST",
    route: "/",
    path: "/",
    object: { class: "RunnerQueueDomain", name: "rrn2" },
    caller: { kind: "seal", as: "person" },
    body: {
      runnerId: "rn2",
      ownerId: ACCOUNTS.person,
      ownerType: "User",
      name: "laptop",
      kind: "local",
      capacity: 4,
    },
    status: 201,
    answer: { ...runnerVal, runnerId: "rn2", name: "laptop", capacity: 4 },
    match: ["runnerId", "ownerId", "name", "capacity", "revokedAt"],
  } satisfies Fixture<RunnerQueue.Def, RunnerQueue.Val>,
  theRunnerReadsItsView: {
    name: "the runner reads its view",
    method: "GET",
    route: "/",
    path: "/",
    object: queue,
    caller: seal,
    body: null,
    status: 200,
    answer: {
      runner: runnerVal,
      sessions: [
        {
          id: "s-1",
          agentId: ACCOUNTS.agent,
          state: "running",
          nativeId: "n-1",
          since: 0,
          why: null,
        },
      ],
      folders: [],
      jobs: [],
      openJobs: 0,
      jobsPrunedBefore: null,
      askedAt: null,
      online: false,
    },
    match: ["sessions", "jobsPrunedBefore"],
  } satisfies Fixture<null, RunnerQueue.ViewAnswer>,
  theOwnerSetsCapacity: {
    name: "the owner sets capacity",
    method: "PUT",
    route: "/capacity",
    path: "/capacity",
    object: queue,
    caller: { kind: "seal", as: "person" },
    body: { capacity: 3 },
    status: 200,
    answer: { ...runnerVal, capacity: 3 },
    match: ["capacity"],
  } satisfies Fixture<RunnerQueue.CapacityBody, RunnerQueue.Val>,
  theWakeConsumerEnqueuesAWake: {
    name: "the wake consumer enqueues a wake",
    method: "POST",
    route: "/jobs",
    path: "/jobs",
    object: queue,
    caller: { kind: "service", iss: "auth", purpose: "wake", for: null },
    body: { spec: wakeSpec, agentId: ACCOUNTS.agent, ownerId: ACCOUNTS.person },
    status: 201,
    answer: { jobId: "j-1" },
    match: [],
  } satisfies Fixture<RunnerQueue.EnqueueBody, RunnerQueue.EnqueueAnswer>,
  anAgentOfAnotherOwnerIs: {
    name: "an agent of another owner is refused",
    method: "POST",
    route: "/jobs",
    path: "/jobs",
    object: queue,
    caller: { kind: "service", iss: "auth", purpose: "session", for: null },
    body: {
      spec: { ...wakeSpec, kind: "start", session: "s-9" },
      agentId: ACCOUNTS.agent,
      ownerId: ACCOUNTS.stranger,
    },
    status: 409,
    answer: {
      type: "wrong-owner",
      message: "This runner isn't the agent's owner's.",
    },
    match: ["type"],
  } satisfies Fixture<RunnerQueue.EnqueueBody, RunnerQueue.EnqueueAnswer>,
  theRunnerTakesTheNextJob: {
    name: "the runner takes the next job",
    method: "POST",
    route: "/jobs/take",
    path: "/jobs/take",
    object: queue,
    caller: seal,
    body: null,
    status: 200,
    answer: { job },
    match: [],
  } satisfies Fixture<null, RunnerQueue.TakeAnswer>,
  theRunnerAcksAJob: {
    name: "the runner acks a job",
    method: "POST",
    route: "/jobs/:jobId/ack",
    path: "/jobs/j-1/ack",
    object: queue,
    caller: seal,
    body: { ok: true, native_id: "n-1" },
    status: 200,
    answer: {
      job: {
        id: "j-1",
        kind: "wake",
        agentId: ACCOUNTS.agent,
        session: "s-1",
        state: "done",
        tries: 1,
        createdAt: 0,
        doneAt: 0,
        result: { ok: true, native_id: "n-1" },
        spec: wakeSpec,
      },
    },
    // Its times are the Domain's clock: the callee replay checks the shape, and
    // runner-queue-domain.test.ts checks the ack itself.
    match: [],
  } satisfies Fixture<RunnerQueue.JobResult, RunnerQueue.AckAnswer>,
  theRunnerSaysASessionIs: {
    name: "the runner says a session is asleep",
    method: "PUT",
    route: "/sessions/:sessionId/state",
    path: "/sessions/s-1/state",
    object: queue,
    caller: seal,
    body: { state: "asleep" },
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<RunnerQueue.StateBody, null>,
  theRunnerAsksWhoseSessionIt: {
    name: "the runner asks whose session it is",
    method: "GET",
    route: "/sessions/:sessionId/agent",
    path: "/sessions/s-1/agent",
    object: queue,
    caller: seal,
    body: null,
    status: 200,
    answer: { agentId: ACCOUNTS.agent },
    match: ["agentId"],
  } satisfies Fixture<null, RunnerQueue.SessionAgentAnswer>,
  theRunnerReconciles: {
    name: "the runner reconciles",
    method: "POST",
    route: "/report",
    path: "/report",
    object: queue,
    caller: seal,
    body: {
      sessions: [
        { session: "s-1", agent: "mona-agent", state: "running" },
        { session: "s-x", agent: "mona-agent", state: "running" },
      ],
      folders: [{ agent: "mona-agent", bytes: 1024 }],
      budgets: true,
    },
    status: 200,
    answer: { stop: [], unknown: ["s-x"] },
    match: ["stop", "unknown"],
  } satisfies Fixture<RunnerQueue.Report, RunnerQueue.ReportAnswer>,
  theContainerEnded: {
    name: "the engine says the container ended",
    method: "POST",
    route: "/ended",
    path: "/ended",
    object: queue,
    caller: seal,
    body: { cut: "its container stopped" },
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<RunnerQueue.EndedBody, null>,
  theOwnerRevokesTheRunner: {
    name: "the owner revokes the runner",
    method: "POST",
    route: "/revoke",
    path: "/revoke",
    object: queue,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<null, null>,
};

export { RUNNER_QUEUE_FIXTURES };
