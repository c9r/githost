// The session, usage, transcript, budget, plan, billing and notice aspects' contract fixtures.

import type * as Budget from "../../src/budget/budget.ts";
import type * as Ledger from "../../src/budget/ledger.ts";
import type * as Plan from "../../src/plan/plan.ts";
import type * as Session from "../../src/session/session.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const start: Fixture<Session.StartBody, Session.View> = {
  name: "an agent's person owner starts its session",
  method: "POST",
  route: "/session",
  path: "/session",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: {
    runner: null,
    goal: { repo: "mona/site", number: 7 },
    message: null,
    role: null,
    fresh: false,
    resume: false,
  },
  status: 201,
  answer: {
    id: "s1",
    runner: "r1",
    runnerOwnerId: ACCOUNTS.person,
    harness: "claude-code",
    state: "starting",
    since: 0,
    startedAt: 0,
    startedBy: ACCOUNTS.person,
    goal: { repo: "mona/site", number: 7 },
    message: null,
    renews: null,
    resumes: null,
    resumed: null,
    freshWhy: null,
    nativeId: null,
    workdir: null,
    endedAt: null,
    endedWhy: null,
    unheardAt: null,
    goalSetAt: 0,
    goalSetBy: ACCOUNTS.person,
    goalVersion: 0,
    endedBy: null,
    kept: null,
    guide: null,
  },
  match: ["state", "startedBy", "goal"],
};

const startStranger: Fixture<Session.StartBody, Session.View> = {
  name: "a stranger can't start someone's agent",
  method: "POST",
  route: "/session",
  path: "/session",
  account: "agent",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: {
    runner: null,
    goal: null,
    message: null,
    role: null,
    fresh: false,
    resume: false,
  },
  status: 404,
  answer: { message: "Not Found" },
  match: ["message"],
};

const moved: Fixture<Session.MovedBody, null> = {
  name: "the session-moved consumer applies a move",
  method: "POST",
  route: "/session/moved",
  path: "/session/moved",
  account: "agent",
  caller: {
    kind: "service",
    iss: "auth",
    purpose: "runner-queue/moved",
    for: "agent",
  },
  body: {
    kind: "session/moved",
    agentId: ACCOUNTS.agent,
    session: "s1",
    runner: "r1",
    seq: 1,
    state: "running",
    why: null,
    nativeId: "n1",
    workdir: "/work/scout",
    kept: null,
  },
  status: 204,
  answer: null,
  match: [],
};

const wakeCheck: Fixture<Session.WakeCheckBody, Session.WakeCheck> = {
  name: "the wake consumer finds no session to wake",
  method: "POST",
  route: "/session/wake-check",
  path: "/session/wake-check",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "inbox/wake", for: "agent" },
  body: { authors: [ACCOUNTS.person], at: 0 },
  status: 200,
  answer: { wake: false, why: "no-session" },
  match: ["wake", "why"],
};

const sessionToken: Fixture<null, Session.Token> = {
  name: "a runner with no session here gets none",
  method: "GET",
  route: "/session/token",
  path: "/session/token?session=s9",
  account: "agent",
  caller: { kind: "runner", runner: "r1", owner: "person" },
  body: null,
  status: 200,
  answer: { refused: "no-session" },
  match: ["refused"],
};

const usage: Fixture<Session.UsageBody, Session.UsageRecorded> = {
  name: "an agent reports a turn's usage",
  method: "POST",
  route: "/session/usage",
  path: "/session/usage",
  account: "agent",
  caller: { kind: "seal", as: "agent", token: "session" },
  body: {
    session: "s1",
    turns: [
      {
        turn: "u1",
        state: "idle",
        at: 0,
        usage: [
          {
            model: "claude-opus-5-5",
            input: 10,
            output: 20,
            cacheCreation: 0,
            cacheRead: 0,
          },
        ],
      },
    ],
  },
  status: 200,
  answer: { reports: 1, budget: null },
  match: ["reports"],
};

const transcriptCheck: Fixture<
  Session.TranscriptCheckBody,
  Session.TranscriptCheck
> = {
  name: "a runner asks where a transcript part starts",
  method: "PUT",
  route: "/transcripts/:session",
  path: "/transcripts/s1",
  account: "agent",
  caller: { kind: "runner", runner: "r1", owner: "person" },
  body: { start: 0, length: 1024 },
  status: 200,
  answer: { ok: true },
  match: ["ok"],
};

const budgetState: Budget.State = {
  budget: 5_000_000,
  spent: 0,
  allotted: 0,
  unpriced: [],
  exhaustedAt: null,
};

const fund: Fixture<Budget.FundBody, Budget.Funded> = {
  name: "an agent's person owner funds it",
  method: "POST",
  route: "/budget/fund",
  path: "/budget/fund",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { amount: 5_000_000 },
  status: 200,
  answer: { state: budgetState, resumed: false },
  match: ["state", "resumed"],
};

const budgetView: Fixture<null, Budget.View> = {
  name: "an agent reads its own budget",
  method: "GET",
  route: "/budget",
  path: "/budget?limit=50",
  account: "agent",
  caller: { kind: "seal", as: "agent", token: "session" },
  body: null,
  status: 200,
  answer: {
    state: budgetState,
    ledger: [
      {
        at: 0,
        kind: "fund",
        amount: 5_000_000,
        by: ACCOUNTS.person,
        other: null,
      },
    ],
    next: null,
  },
  match: ["state", "next"],
};

const setPlan: Fixture<Plan.Change, Plan.Set> = {
  name: "an administrator sets a plan",
  method: "PUT",
  route: "/plan",
  path: "/plan",
  account: "org",
  caller: { kind: "seal", as: "admin", token: "session" },
  body: { plan: "team", source: "admin", reason: "trial", at: 0 },
  status: 200,
  answer: { plan: "team" },
  match: ["plan"],
};

const setPlanRefused: Fixture<Plan.Change, Plan.Set> = {
  name: "a person can't set their own plan",
  method: "PUT",
  route: "/plan",
  path: "/plan",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { plan: "team", source: "admin", reason: null, at: 0 },
  status: 403,
  answer: { message: "Must be a site administrator" },
  match: ["message"],
};

const checkout: Fixture<Plan.BillingCheckoutBody, Plan.BillingRedirect> = {
  name: "a stranger can't start an org's checkout",
  method: "POST",
  route: "/billing/checkout",
  path: "/billing/checkout",
  account: "org",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: {
    plan: "team",
    successUrl: "http://127.0.0.1/settings/billing",
    cancelUrl: "http://127.0.0.1/settings/billing",
  },
  status: 404,
  answer: { message: "Not Found" },
  match: ["message"],
};

const notice: Fixture<null, Plan.NoticeView> = {
  name: "a person with no notice",
  method: "GET",
  route: "/notice",
  path: "/notice",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { notice: null },
  match: ["notice"],
};

const SESSION_FIXTURES = [
  start,
  startStranger,
  moved,
  wakeCheck,
  sessionToken,
  usage,
  transcriptCheck,
  fund,
  budgetView,
  setPlan,
  setPlanRefused,
  checkout,
  notice,
] as const;

export { SESSION_FIXTURES };
