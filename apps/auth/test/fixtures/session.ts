// The session, usage, transcript, budget, plan, billing and notice aspects' contract fixtures.

import type * as Budget from "../../src/budget/budget.ts";
import type * as Ledger from "../../src/budget/ledger.ts";
import type * as Plan from "../../src/plan/plan.ts";
import type * as Inbound from "@githost/lib/inbound";
import type * as Session from "../../src/session/session.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const start = {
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
  status: 202,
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
    wakeRefused: null,
    waitsUntil: null,
    remoteControl: false,
    remoteControlUrl: null,
    failed: null,
    goalSetAt: 0,
    goalSetBy: ACCOUNTS.person,
    goalVersion: 0,
    endedBy: null,
    cause: null,
    wokenBy: null,
    wokenAt: null,
    kept: null,
    guide: null,
  },
  match: ["state", "startedBy", "goal"],
} satisfies Fixture<Session.StartBody, Session.View>;

const stop = {
  name: "an agent's person owner stops it, with no session to end",
  method: "PUT",
  route: "/stop",
  path: "/stop",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { why: "It's pushing to the wrong branch" },
  status: 200,
  answer: {
    stopped: { at: 0, by: "mona", why: "It's pushing to the wrong branch" },
    session: null,
  },
  match: ["session"],
} satisfies Fixture<{ readonly why: string | null }, Session.Stopped>;

const stopStranger = {
  name: "someone with nothing to do with an agent can't stop it, or learn it's there",
  method: "PUT",
  route: "/stop",
  path: "/stop",
  account: "agent",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: { why: null },
  status: 404,
  answer: { message: "Not Found" },
  match: ["message"],
} satisfies Fixture<{ readonly why: string | null }, Session.Stopped>;

const liftStop = {
  name: "an agent's person owner lifts its stop without starting a session",
  method: "DELETE",
  route: "/stop",
  path: "/stop",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const sessionById = {
  name: "an agent's person owner reads one of its sessions",
  method: "GET",
  route: "/session/:id",
  path: "/session/s1",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: {
    id: "s1",
    runner: "r1",
    runnerOwnerId: ACCOUNTS.person,
    harness: "claude-code",
    state: "starting",
    since: 0,
    startedAt: 0,
    startedBy: ACCOUNTS.person,
    goal: null,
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
    wakeRefused: null,
    waitsUntil: null,
    remoteControl: false,
    remoteControlUrl: null,
    failed: null,
    goalSetAt: 0,
    goalSetBy: ACCOUNTS.person,
    goalVersion: 0,
    endedBy: null,
    cause: null,
    wokenBy: null,
    wokenAt: null,
    kept: null,
    guide: null,
    usage: null,
    renewedBy: null,
  },
  match: ["id", "startedBy", "usage", "renewedBy"],
} satisfies Fixture<null, Session.Detail>;

const startStranger = {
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
} satisfies Fixture<Session.StartBody, Session.View>;

const moved = {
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
} satisfies Fixture<Session.MovedBody, null>;

const disk = {
  name: "the session-moved consumer tells of a disk filling",
  method: "POST",
  route: "/session/disk",
  path: "/session/disk",
  account: "agent",
  caller: {
    kind: "service",
    iss: "auth",
    purpose: "runner-queue/moved",
    for: "agent",
  },
  body: {
    kind: "runner/disk",
    agentId: ACCOUNTS.agent,
    runner: "r1",
    free: 1_000_000_000,
    total: 8_000_000_000,
    at: 1,
  },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Inbound.RunnerDiskMessage, null>;

const removed = {
  name: "the session-moved consumer tells a remove's answer",
  method: "POST",
  route: "/session/removed",
  path: "/session/removed",
  account: "agent",
  caller: {
    kind: "service",
    iss: "auth",
    purpose: "runner-queue/moved",
    for: "agent",
  },
  body: {
    kind: "runner/removed",
    agentId: ACCOUNTS.agent,
    runner: "r1",
    job: "j1",
    by: ACCOUNTS.person,
    path: "program/.git",
    ok: false,
    bytes: null,
    saved: null,
    why: "no such folder",
    at: 1,
  },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Inbound.RunnerRemovedMessage, null>;

const removeStranger = {
  name: "a stranger can't remove an agent's folder",
  method: "POST",
  route: "/remove",
  path: "/remove",
  account: "agent",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: { path: "program/.git" },
  status: 404,
  answer: { message: "Not Found" },
  match: ["message"],
} satisfies Fixture<{ readonly path: string }, unknown>;

const wakeCheck = {
  name: "the wake consumer finds no session to wake",
  method: "POST",
  route: "/session/wake-check",
  path: "/session/wake-check",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "inbox/wake", for: "agent" },
  body: {
    authors: [ACCOUNTS.person],
    at: 0,
    reasons: [],
    writer: null,
    asked: null,
  },
  status: 200,
  answer: { wake: false, why: "no-session" },
  match: ["wake", "why"],
} satisfies Fixture<Session.WakeCheckBody, Session.WakeCheck>;

/** A repository's mod asks to start the agent, which has no budget: refused, in a sentence. */
const mod = {
  name: "a mod's start of an agent with no budget is refused, saying why",
  method: "POST",
  route: "/session/mod",
  path: "/session/mod",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "mod-start", for: "agent" },
  body: {
    kind: "mod-start",
    key: "r977.5",
    agentId: ACCOUNTS.agent,
    repo: { repoId: 977, tenantId: ACCOUNTS.person, name: "mona/site" },
    run: 5,
    hook: "triage",
    lander: { id: ACCOUNTS.person, kind: "user", login: "mona" },
    goal: 7,
    message: "Look at #7.",
    cause: {
      event: "issues.labeled",
      subject: { type: "issue", id: "7" },
      by: { accountId: ACCOUNTS.person, login: "mona" },
      brought: false,
    },
    at: 0,
  },
  status: 200,
  answer: {
    key: "r977.5",
    session: null,
    why: "mona/scout has no budget, and a mod starts only an agent with one",
  },
  match: ["key", "session", "why"],
} satisfies Fixture<Inbound.ModStartMessage, Session.ModStart>;

/** Someone who couldn't start the agent by hand assigns it an issue: nothing starts, and they hear why. */
const assign = {
  name: "an assignment by someone who couldn't start the agent by hand starts nothing, saying why",
  method: "POST",
  route: "/session/assign",
  path: "/session/assign",
  account: "agent",
  caller: {
    kind: "service",
    iss: "auth",
    purpose: "assign-start",
    for: "agent",
  },
  body: {
    kind: "assign-start",
    key: "a977.12",
    agentId: ACCOUNTS.agent,
    repo: { repoId: 977, tenantId: ACCOUNTS.person, name: "mona/site" },
    issue: 7,
    pull: false,
    by: { id: ACCOUNTS.stranger, kind: "user", login: "octo" },
    at: 0,
  },
  status: 200,
  answer: {
    key: "a977.12",
    session: null,
    why: "octo can't start mona/scout: only its owner, an owner of its organization, or someone in its chain can",
  },
  match: ["key", "session", "why"],
} satisfies Fixture<Inbound.AssignStartMessage, Session.ModStart>;

/** The agent tells its person owner it's asleep on r1 (fixtures.test.ts places r1 first). */
const listed = {
  name: "an agent tells its owner its compact state, usage, budget and goal",
  method: "PUT",
  route: "/session/listed",
  path: "/session/listed",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "agent" },
  body: {
    agentId: ACCOUNTS.agent,
    generation: 1,
    compact: { state: "asleep", since: 0, session: "s1" },
    runner: "r1",
    goal: "acme/web#12",
    usage: {
      tokens: { uncached: 100, cached: 50, output: 20 },
      activity: "idle",
      activitySince: 0,
    },
    budget: {
      budget: 5_000_000,
      spent: 1_000,
      allotted: 0,
      unpriced: [],
      exhaustedAt: null,
    },
    stop: null,
  },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Session.ListedBody, null>;

const sessionToken = {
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
} satisfies Fixture<null, Session.Token>;

const ends = {
  name: "its owner's runner reads since when the agent shouldn't be running",
  method: "GET",
  route: "/session/ends",
  path: "/session/ends",
  account: "agent",
  caller: { kind: "runner", runner: "r1", owner: "person" },
  body: null,
  status: 200,
  answer: {
    revokedAt: null,
    retiredAt: null,
    stoppedAt: null,
    spentAt: null,
    remoteControl: false,
    remoteControlBy: null,
    personId: ACCOUNTS.person,
  },
  match: [
    "revokedAt",
    "retiredAt",
    "stoppedAt",
    "spentAt",
    "remoteControl",
    "remoteControlBy",
  ],
} satisfies Fixture<null, Session.Ends>;

const usage = {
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
            cacheCreation1h: 0,
          },
        ],
      },
    ],
  },
  status: 200,
  // claude-opus-5-5 at $4 and $20 per million: 10 × 4 + 20 × 20 micro-dollars, spent with no budget.
  answer: {
    budget: {
      budget: null,
      spent: 440,
      allotted: 0,
      unpriced: [],
      exhaustedAt: null,
    },
    lowered: null,
  },
  match: ["budget", "lowered"],
} satisfies Fixture<Session.UsageBody, Session.UsageRecorded>;

const usageGoals = {
  name: "an agent's person owner reads its spend by goal",
  method: "GET",
  route: "/usage/goals",
  path: "/usage/goals?limit=1",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: {
    goals: [
      {
        goal: "mona/notes#7",
        microUsd: 625,
        firstAt: 0,
        lastAt: 0,
      },
    ],
    others: 200,
    notSaid: 100,
    total: 925,
  },
  match: ["goals", "others", "notSaid", "total"],
} satisfies Fixture<null, Session.Goals>;

const usageGoalsStranger = {
  name: "a stranger can't read an agent's spend by goal",
  method: "GET",
  route: "/usage/goals",
  path: "/usage/goals",
  account: "agent",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: null,
  status: 403,
  answer: { message: "Not allowed" },
  match: ["message"],
} satisfies Fixture<null, Session.Goals>;

const usageDays = {
  name: "an agent's person owner reads its use by day",
  method: "GET",
  route: "/usage/days",
  path: "/usage/days?days=7",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { days: [] },
  match: [],
} satisfies Fixture<null, Session.Days>;

const transcriptCheck = {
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
} satisfies Fixture<Session.TranscriptCheckBody, Session.TranscriptCheck>;

const budgetState: Budget.State = {
  budget: 5_000_000,
  spent: 0,
  allotted: 0,
  unpriced: [],
  exhaustedAt: null,
};

const fund = {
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
} satisfies Fixture<Budget.FundBody, Budget.Funded>;

const budgetView = {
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
    pace: { perHour: 0, lastDay: 0 },
    lowAt: null,
    ledger: [
      {
        id: "fund:1",
        at: 0,
        kind: "fund",
        amount: 5_000_000,
        by: ACCOUNTS.person,
        other: null,
        session: null,
        uncached: 0,
        cached: 0,
        output: 0,
        budget: 5_000_000,
        spent: 0,
        allotted: 0,
        before: null,
      },
    ],
    next: null,
    funded: [{ by: null, part: 5_000_000 }],
    spendsFrom: ACCOUNTS.agent,
  },
  match: ["state", "pace", "lowAt", "next", "funded", "spendsFrom"],
} satisfies Fixture<null, Budget.View>;

const budgetSpare = {
  name: "an agent above says what it could hand on to one running low",
  method: "GET",
  route: "/budget/spare",
  path: "/budget/spare",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "budget", for: "stranger" },
  body: null,
  status: 200,
  answer: { login: "mona/scout", able: true, spare: null },
  match: ["login", "able", "spare"],
} satisfies Fixture<null, Budget.Spare>;

/** The agent has 1 USD left (fixtures.test.ts funds it first). */
const allotShort = {
  name: "an agent can't hand a child more than it has left",
  method: "PUT",
  route: "/budget/children/:id",
  path: "/budget/children/" + String(ACCOUNTS.agent + 1),
  account: "agent",
  caller: { kind: "seal", as: "agent", token: "session" },
  body: { amount: 2_000_000 },
  status: 200,
  answer: { allotted: false, short: 1_000_000 },
  match: ["allotted", "short"],
} satisfies Fixture<Budget.AllotBody, Budget.Allotted>;

/** A ledger entry of `BELOW`'s, an agent below the world's agent. */
const BELOW = ACCOUNTS.agent + 1;
const entryOf = (
  e: Pick<Ledger.Entry, "id" | "kind" | "microUsd">,
): Ledger.Entry => ({
  at: 0,
  agentId: BELOW,
  otherId: null,
  byId: null,
  session: null,
  goal: null,
  rule: null,
  model: null,
  uncached: 0,
  cached: 0,
  output: 0,
  ...e,
});

/** The world's agent has no limit, so any share can be handed on from it. */
const give = {
  name: "an agent hands on some of the budget it spends from",
  method: "POST",
  route: "/budget/give",
  path: "/budget/give",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "budget", for: "agent" },
  body: {
    giver: ACCOUNTS.agent,
    chain: [ACCOUNTS.person],
    entry: entryOf({ id: "fund:1", kind: "open", microUsd: 1_000_000 }),
    land: false,
  },
  status: 200,
  answer: {
    allotted: true,
    state: {
      budget: null,
      spent: 0,
      allotted: 1_000_000,
      unpriced: [],
      exhaustedAt: null,
    },
  },
  match: ["allotted", "state"],
} satisfies Fixture<Budget.GiveBody, Budget.Given>;

/** `BELOW` was given 2 USD (fixtures.test.ts), and retired having spent half a dollar. */
const land = {
  name: "a budget gets back what a retired agent didn't spend",
  method: "POST",
  route: "/budget/land",
  path: "/budget/land",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "budget", for: "agent" },
  body: {
    entry: entryOf({ id: "close:1", kind: "close", microUsd: 1_500_000 }),
  },
  status: 200,
  answer: {
    state: {
      budget: 5_000_000,
      spent: 500_000,
      allotted: 0,
      unpriced: [],
      exhaustedAt: null,
    },
    resumed: false,
  },
  match: ["state", "resumed"],
} satisfies Fixture<Budget.LandBody, Budget.Landed>;

/** The engine's question before a call to Claude; the world's agent has no limit. */
const ask = {
  name: "a call to Claude goes while anything is left of the budget",
  method: "POST",
  route: "/budget/ask",
  path: "/budget/ask",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "budget", for: "person" },
  body: null,
  status: 200,
  answer: { kind: "go", budgetId: ACCOUNTS.agent },
  match: ["kind", "budgetId"],
} satisfies Fixture<null, Budget.Asked>;

const standing: Budget.Standing = {
  budgetId: ACCOUNTS.agent,
  state: {
    budget: null,
    spent: 0,
    allotted: 0,
    unpriced: [],
    exhaustedAt: null,
  },
  spentAt: null,
  used: { microUsd: 0, uncached: 0, cached: 0, output: 0 },
  lowered: null,
};

const belowAsk = {
  name: "an agent asks the budget it spends from how it stands",
  method: "POST",
  route: "/budget/below/ask",
  path: "/budget/below/ask",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "budget", for: "agent" },
  body: { agentId: ACCOUNTS.agent, chain: [ACCOUNTS.person] },
  status: 200,
  answer: standing,
  match: ["budgetId", "state", "spentAt", "used", "lowered"],
} satisfies Fixture<Budget.BelowBody, Budget.BelowAnswer>;

const belowSpend = {
  name: "the budget an agent spends from takes what its call cost",
  method: "POST",
  route: "/budget/below/spend",
  path: "/budget/below/spend",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "budget", for: "agent" },
  body: {
    agentId: ACCOUNTS.agent,
    chain: [ACCOUNTS.person],
    letGo: true,
    entries: [
      {
        ...entryOf({ id: "call:1", kind: "spend", microUsd: -440 }),
        agentId: ACCOUNTS.agent,
        model: "claude-opus-5-5",
        uncached: 10,
        output: 20,
      },
    ],
  },
  status: 200,
  answer: {
    ...standing,
    state: { ...standing.state, spent: 440 },
    used: { microUsd: 440, uncached: 10, cached: 0, output: 20 },
  },
  match: ["budgetId", "state", "spentAt", "used", "lowered"],
} satisfies Fixture<Budget.BelowSpendBody, Budget.BelowAnswer>;

const usedFrom = {
  name: "an agent's pages read what it used from a budget",
  method: "GET",
  route: "/budget/used",
  path: "/budget/used?agentId=" + String(ACCOUNTS.agent) + "&by=day",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "budget", for: "agent" },
  body: null,
  status: 200,
  answer: [],
  match: [],
} satisfies Fixture<null, readonly Budget.Used[]>;

const fundable = {
  name: "a person funds no agent as one",
  method: "POST",
  route: "/budget/fundable",
  path: "/budget/fundable",
  account: "agent",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: { id: "fund:1" },
  status: 403,
  answer: {
    message:
      "An agent funds the agents it made, and, with agents: write on their organization, its other agents not above it",
  },
  match: ["message"],
} satisfies Fixture<Budget.FundableBody, Budget.Fundable>;

/** A person sets the world's agent, with no budget yet, to $5. */
const setBudget = {
  name: "a person sets an agent's budget to a number",
  method: "PUT",
  route: "/budget",
  path: "/budget",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { budget: 5_000_000, was: null },
  status: 200,
  answer: {
    set: true,
    state: {
      budget: 5_000_000,
      spent: 0,
      allotted: 0,
      unpriced: [],
      exhaustedAt: null,
    },
    floor: false,
    back: 0,
    resumed: false,
  },
  match: ["set", "floor", "back", "resumed"],
} satisfies Fixture<Budget.SetBody, Budget.SetAnswer>;

/** The budget an agent below spends from was raised; the world's agent doesn't spend from it, so hears nothing. */
const above = {
  name: "an agent below hears the budget it spends from was raised",
  method: "POST",
  route: "/budget/above",
  path: "/budget/above",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "budget", for: "agent" },
  body: {
    budgetId: ACCOUNTS.agent + 1,
    left: 1_500_000,
  },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Budget.AboveBody, null>;

const setPlan = {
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
} satisfies Fixture<Plan.Change, Plan.Set>;

const setPlanRefused = {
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
} satisfies Fixture<Plan.Change, Plan.Set>;

const checkout = {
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
} satisfies Fixture<Plan.BillingCheckoutBody, Plan.BillingRedirect>;

const notice = {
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
} satisfies Fixture<null, Plan.NoticeView>;

const reach = {
  name: "a front reads an agent for its person's comment box",
  method: "GET",
  route: "/session/reach",
  path: "/session/reach",
  account: "agent",
  caller: {
    kind: "service",
    iss: "web",
    purpose: "reach",
    for: null,
    on: "person",
  },
  body: null,
  status: 200,
  answer: {
    ownerId: ACCOUNTS.person,
    creatorId: ACCOUNTS.person,
    chain: [ACCOUNTS.person],
    session: null,
    exhausted: false,
    manage: true,
    grant: null,
  },
  match: ["ownerId", "session", "exhausted", "manage"],
} satisfies Fixture<null, Session.Reach>;

const reachStranger = {
  name: "a stranger's comment box sees the agent, and may not manage it",
  method: "GET",
  route: "/session/reach",
  path: "/session/reach",
  account: "agent",
  caller: {
    kind: "service",
    iss: "api",
    purpose: "reach",
    for: null,
    on: "stranger",
  },
  body: null,
  status: 200,
  answer: {
    ownerId: ACCOUNTS.person,
    creatorId: ACCOUNTS.person,
    chain: [ACCOUNTS.person],
    session: null,
    exhausted: false,
    manage: false,
    grant: null,
  },
  match: ["ownerId", "manage"],
} satisfies Fixture<null, Session.Reach>;

const claudeUsed = {
  name: "the engine counts a call to Claude for an agent with no session in githost's container",
  method: "POST",
  route: "/usage/claude",
  path: "/usage/claude",
  account: "agent",
  caller: {
    kind: "service",
    iss: "engine",
    purpose: "container",
    for: "agent",
  },
  body: {
    call: "c1",
    at: 0,
    usage: {
      model: "claude-opus-5-5",
      input: 10,
      output: 20,
      cacheCreation: 0,
      cacheRead: 0,
      cacheCreation1h: 0,
    },
  },
  status: 404,
  answer: { message: "This agent has no session in githost's container" },
  match: ["message"],
} satisfies Fixture<Readonly<Record<string, unknown>>, Session.UsageRecorded>;

const SESSION_FIXTURES = {
  reach,
  reachStranger,
  start,
  startStranger,
  stop,
  stopStranger,
  liftStop,
  moved,
  disk,
  removed,
  removeStranger,
  wakeCheck,
  mod,
  assign,
  listed,
  sessionToken,
  ends,
  usage,
  claudeUsed,
  usageGoals,
  usageGoalsStranger,
  usageDays,
  transcriptCheck,
  fund,
  budgetView,
  allotShort,
  give,
  land,
  ask,
  belowAsk,
  belowSpend,
  usedFrom,
  fundable,
  above,
  setBudget,
  budgetSpare,
  setPlan,
  sessionById,
  setPlanRefused,
  checkout,
  notice,
};

export { SESSION_FIXTURES };
