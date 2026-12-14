// A supervisor's tools (program projects/runner/notebooks/server.md, "Supervising over MCP"): what
// a lead does with its reports, the agents it made, from its own session. Start one (made with a
// grant and started with a goal in one act), see how they stand, stop, renew, retire, set a goal,
// and read a transcript. Each is the REST routes it names (runners/sessions-routes.ts,
// api/agents.ts), called in-process as the caller: a fixed count, so its ceiling is their sum
// (tests/api/budget.ts). Messages between agents are notify's. Budgets (V9): a grant's
// `budget_usd`, each report's budget beside its state, `budget` for its ledger, and `fund`.

import {
  budgetView,
  failed,
  object,
  READ,
  stateful,
  toolResult,
  WRITE_ONCE,
  type Plan,
  type Result,
  type Tool,
} from "./tools";

type Args = Record<string, unknown>;
type J = Record<string, unknown>;

const AGENT = {
  type: "string",
  description:
    "The agent's login (an owned agent's in full, `owner/name`): one you made, or one in your tree.",
};
const GOAL = {
  type: ["object", "null"],
  description:
    'Its goal: an issue `{"repo": "owner/name", "number": 12}`, or an issue file `{"repo", "path": "issues/x.md"}`.',
  properties: {
    repo: { type: "string" },
    number: { type: "integer", minimum: 1 },
    path: { type: "string" },
  },
  required: ["repo"],
  additionalProperties: false,
};
const MESSAGE = {
  type: "string",
  description:
    "Your words to it, up to 10,000 characters: it hears them as yours, with the goal.",
};
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

/** A login: bare, or an owned agent's `owner/name`. */
const LOGIN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,98}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,98})?$/;
const agentOf = (a: Args): string | null =>
  typeof a.agent === "string" && LOGIN.test(a.agent) ? a.agent : null;
const sessionsPath = (agent: string) =>
  `/api/v3/users/${encodeURIComponent(agent)}/sessions`;
const isObj = (v: unknown): v is J =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** A session as a supervisor reads it: what it's doing and how it ended, not the runner's paths. */
function sessionView(s: J): J {
  return {
    id: s.id,
    state: s.state,
    since: s.since,
    started_at: s.started_at,
    started_by: s.started_by,
    runner: s.runner,
    goal: s.goal,
    goal_set_by: s.goal_set_by,
    message: s.message,
    ...(s.unheard_since !== null && s.unheard_since !== undefined
      ? { unheard_since: s.unheard_since }
      : {}),
    ...(s.state === "ended"
      ? {
          ended_at: s.ended_at,
          ended_why: s.ended_why,
          ended_by: s.ended_by,
          kept: s.kept,
        }
      : {}),
    ...(s.transcript !== undefined ? { transcript: s.transcript } : {}),
    ...(isObj(s.reported_usage) ? { reported_usage: s.reported_usage } : {}),
    ...(typeof s.role === "string" ? { role: s.role } : {}),
    ...(typeof s.resumes === "string"
      ? { resumes: s.resumes, resumed: s.resumed, fresh_why: s.fresh_why }
      : {}),
  };
}

/** The live session from `GET …/sessions?per_page=1`: the newest, when the agent's state names it. */
function liveOf(data: unknown): string | null {
  if (!isObj(data) || typeof data.session !== "string") return null;
  const top: unknown = Array.isArray(data.sessions) ? data.sessions[0] : null;
  return isObj(top) && top.id === data.session && top.state !== "ended"
    ? data.session
    : null;
}

/** How a just-started session's runner stands, in a line: starts now, or waits for what. */
function standing(d: J): string {
  const p = d.picked;
  if (!isObj(p)) return `Queued on runner ${String(d.runner)}.`;
  const name = String(p.name);
  if (p.online !== true)
    return p.seen_at === null
      ? `Queued on ${name}, which hasn't called in yet: it starts when that runner does.`
      : `Queued on ${name}, offline since ${str(p.seen_at) ?? "a while"}: it starts when that runner is back.`;
  if (typeof p.sessions === "number" && typeof p.capacity === "number")
    return p.sessions < p.capacity
      ? `Starting on ${name} (${p.sessions + 1} of ${p.capacity}).`
      : `Queued on ${name}, which is full (${p.sessions} of ${p.capacity}): it starts when a place frees.`;
  return `Starting on ${name}.`;
}

// ---- start_agent ----

/** What start_agent asked for, between its create and its start (keyed by that call's args). */
/** What one call of start_agent keeps for its second route: the start, when the agent is made first. */
type StartState = { body: J | undefined };

function startBody(a: Args): J | string {
  const b: J = {};
  if (a.goal !== undefined) b.goal = a.goal;
  if (a.message !== undefined) {
    if (typeof a.message !== "string") return "message is text";
    b.message = a.message;
  }
  if (a.repos !== undefined) b.repos = a.repos;
  if (a.runner !== undefined) b.runner = a.runner;
  if (a.role !== undefined) b.role = a.role;
  if (a.fresh === true) b.fresh = true;
  if (a.program !== undefined) b.program = a.program;
  return b;
}

const ROLE_ARG = {
  type: "string",
  description:
    "Its role: the file roles/<role>.md in its program's repository, which it reads as its guide with the program's CLAUDE.md, at the commit it starts on.",
};
const PROGRAM_ARG = {
  type: "string",
  description:
    "The program's repository (\"owner/name\") its role is read from. Default: the goal's repository.",
};

const startAgent = stateful<StartState>({
  name: "start_agent",
  title: "Start an agent",
  description:
    "Start one of your reports on a runner with a goal and your first words to it: a recorded act (started by you, with this goal, on this runner). With `grant`, make the agent first, under you, able to do at most that. Without `runner`, githost picks your person's runner: an online one with room, else the one seen last, where the start waits; the result says which, and whether it starts now.",
  inputSchema: object(
    {
      agent: AGENT,
      grant: {
        type: "object",
        description:
          'Make it first, with this grant, within your own: `{"permissions": {"contents": "write", "issues": "write", …}, "repositories": ["owner/name", …] | "all", "refs"?: [pattern], "paths"?: [path], "budget_usd"?: number}`. `budget_usd` is what it may spend, in US dollars at list prices, out of your own headroom when you have a budget (then it is required). Leave out to start an agent that exists.',
      },
      name: {
        type: "string",
        description: "A new agent's display name (with `grant`).",
      },
      goal: GOAL,
      message: MESSAGE,
      repos: {
        type: "array",
        items: { type: "string" },
        maxItems: 10,
        description:
          'Repositories ("owner/name") its runner clones into its folder. Default: the goal\'s.',
      },
      runner: {
        type: "string",
        description: "A runner's id, to choose it yourself.",
      },
      role: ROLE_ARG,
      program: PROGRAM_ARG,
      fresh: {
        type: "boolean",
        description:
          "A stopped report resumes its last conversation, with its memory, on the runner that holds its folder. true: start it fresh instead, from its record.",
      },
    },
    ["agent"],
  ),
  annotations: { title: "Start an agent", ...WRITE_ONCE },
  write: true,
  state: () => ({ body: undefined }),
  // Made, then started: the create (when there's a grant), then the start. Two routes at most.
  plan(a, _ctx, st) {
    const agent = agentOf(a);
    if (agent === null) return "agent is a login";
    const body = startBody(a);
    if (typeof body === "string") return body;
    if (a.grant === undefined)
      return { method: "POST", path: sessionsPath(agent), body };
    if (!isObj(a.grant)) return "grant is an object";
    st.body = body;
    return {
      method: "POST",
      path: "/api/v3/user/agents",
      body: {
        login: agent,
        grant: a.grant,
        ...(typeof a.name === "string" ? { name: a.name } : {}),
      },
    };
  },
  then: [
    (status, data, _a, _ctx, st): Plan | Result => {
      const body = st.body;
      // Started directly: this was the start's answer.
      if (body === undefined) return shapeStart(status, data);
      if (status !== 201 || !isObj(data) || typeof data.login !== "string")
        return failed(status, data, "start_agent: making it");
      // The login it was made with: an owned agent's is its owner's `owner/name`.
      return { method: "POST", path: sessionsPath(data.login), body };
    },
  ],
  shape: (status, data) => shapeStart(status, data, true),
});

function shapeStart(status: number, data: unknown, made = false): Result {
  if (status !== 201 || !isObj(data))
    return failed(
      status,
      data,
      made ? "start_agent: made it, but starting it" : "start_agent",
    );
  const line = standing(data);
  return toolResult(
    false,
    {
      ...(made ? { made: true } : {}),
      session: sessionView(data),
      ...(isObj(data.picked) ? { runner: data.picked } : {}),
      standing: line,
    },
    line,
  );
}

// ---- agents, agent ----

const agents: Tool = {
  name: "agents",
  title: "Your reports",
  description:
    "The agents you made (a person: all of yours), each with its session's state: `starting`, `running`, `asleep`, `unheard` (running, but its deliveries go untaken), `stopping`, or `none`, and since when. A page of 50 by login; `next` continues.",
  inputSchema: object(
    {
      after: {
        type: "string",
        description: "Continue after this login (a page's `next`).",
      },
    },
    [],
  ),
  annotations: { title: "Your reports", ...READ },
  write: false,
  plan(a) {
    const after = typeof a.after === "string" ? a.after : "";
    return {
      method: "GET",
      path: `/api/v3/user/agents?per_page=50${after !== "" ? `&after=${encodeURIComponent(after)}` : ""}`,
    };
  },
  shape(status, data) {
    if (status !== 200 || !Array.isArray(data))
      return failed(status, data, "agents");
    const rows = (data as unknown[]).filter(isObj).map((r) => ({
      login: r.login,
      name: r.name,
      creator: r.creator,
      ...(r.revoked === true ? { revoked: true } : {}),
      state: isObj(r.session) ? r.session.state : "none",
      since: isObj(r.session) ? r.session.since : null,
      // What its harness reported it used, summed, and whether it's working or idle.
      ...(isObj(r.reported_usage) ? { reported_usage: r.reported_usage } : {}),
      // Its budget, spend and headroom (V9), when it has a budget or has spent.
      ...(isObj(r.budget) ? { budget: budgetView(r.budget) } : {}),
    }));
    const last = rows.at(-1);
    return toolResult(false, {
      agents: rows,
      next: rows.length === 50 && last !== undefined ? last.login : null,
    });
  },
};

const agent: Tool = {
  name: "agent",
  title: "One report",
  description:
    "How one of your reports stands: its state and live session, and its newest sessions (who started each, with what goal and words; how each ended, and what its runner kept of its work).",
  inputSchema: object({ agent: AGENT }, ["agent"]),
  annotations: { title: "One report", ...READ },
  write: false,
  plan(a) {
    const login = agentOf(a);
    if (login === null) return "agent is a login";
    return { method: "GET", path: `${sessionsPath(login)}?per_page=5` };
  },
  shape(status, data, a) {
    if (status !== 200 || !isObj(data)) return failed(status, data, "agent");
    return toolResult(false, {
      agent: a.agent,
      state: data.state,
      since: data.since,
      session: data.session,
      reported_usage: data.reported_usage,
      budget: isObj(data.budget) ? budgetView(data.budget) : null,
      sessions: Array.isArray(data.sessions)
        ? (data.sessions as unknown[]).filter(isObj).map(sessionView)
        : [],
    });
  },
};

// ---- acts on the live session: stop, renew, set_goal ----

/** One act on the agent's live session: read which it is, then act on it. Two routes. */
function onLive(o: {
  name: string;
  title: string;
  description: string;
  properties: Record<string, unknown>;
  required?: string[];
  annotations: Record<string, boolean>;
  act: (agent: string, session: string, a: Args) => Plan | string;
  /** The act's answers that are success. */
  ok: number[];
  said: (d: J) => string;
}): Tool {
  return {
    name: o.name,
    title: o.title,
    description: o.description,
    inputSchema: object({ agent: AGENT, ...o.properties }, [
      "agent",
      ...(o.required ?? []),
    ]),
    annotations: { title: o.title, ...o.annotations },
    write: true,
    plan(a) {
      const login = agentOf(a);
      if (login === null) return "agent is a login";
      return { method: "GET", path: `${sessionsPath(login)}?per_page=1` };
    },
    then: [
      (status, data, a) => {
        if (status !== 200) return failed(status, data, o.name);
        const live = liveOf(data);
        if (live === null)
          return toolResult(
            true,
            {
              error: "no live session",
              state: isObj(data) ? data.state : null,
            },
            `${o.name}: ${String(a.agent)} has no live session`,
          );
        const next = o.act(String(a.agent), live, a);
        return typeof next === "string"
          ? toolResult(true, { error: next }, next)
          : next;
      },
    ],
    shape(status, data) {
      if (!o.ok.includes(status) || !isObj(data))
        return failed(status, data, o.name);
      const line = o.said(data);
      return toolResult(false, { session: sessionView(data) }, line);
    },
  };
}

const stopAgent = onLive({
  name: "stop_agent",
  title: "Stop an agent",
  description:
    "Stop a report's live session, keeping its work: its runner pushes what's unpushed to an ended branch, and the session ends (`kept` says where). The agent stays yours, to start again.",
  properties: {},
  annotations: DESTRUCTIVE,
  act: (agent, session) => ({
    method: "POST",
    path: `${sessionsPath(agent)}/${session}/stop`,
  }),
  ok: [202],
  said: () => "Stopping: it ends when its runner answers.",
});

const renewAgent = onLive({
  name: "renew_agent",
  title: "Renew an agent",
  description:
    "A fresh session for a report, in the same folder on the same runner, replacing its live one: a clean context with the work in place. Its goal and role carry over unless you give them (null clears either); its role's guide is read again, as the program has it now.",
  properties: {
    goal: GOAL,
    message: MESSAGE,
    role: ROLE_ARG,
    program: PROGRAM_ARG,
  },
  annotations: { ...WRITE_ONCE },
  act: (agent, session, a) => ({
    method: "POST",
    path: `${sessionsPath(agent)}/${session}/renew`,
    body: {
      ...(a.goal !== undefined ? { goal: a.goal } : {}),
      ...(typeof a.message === "string" ? { message: a.message } : {}),
      ...(a.role !== undefined ? { role: a.role } : {}),
      ...(typeof a.program === "string" ? { program: a.program } : {}),
    },
  }),
  ok: [201],
  said: (d) => standing(d),
});

const setGoal = onLive({
  name: "set_goal",
  title: "Set an agent's goal",
  description:
    "Give a report's live session a new goal (null: none), with your words to go with it. A running session hears it at once; an asleep one is woken to it.",
  properties: { goal: GOAL, message: MESSAGE },
  required: ["goal"],
  annotations: { ...WRITE_ONCE },
  act: (agent, session, a) =>
    a.goal === undefined
      ? "goal is required (null clears it)"
      : {
          method: "PATCH",
          path: `${sessionsPath(agent)}/${session}`,
          body: {
            goal: a.goal,
            ...(typeof a.message === "string" ? { message: a.message } : {}),
          },
        },
  ok: [200],
  said: (d) =>
    d.waking === true
      ? "Goal set; it was asleep and is waking to it."
      : "Goal set; it hears it now.",
});

// ---- budget, fund (V9) ----

const budget: Tool = {
  name: "budget",
  title: "A budget and its ledger",
  description:
    "An agent's budget (yours, or a report's): what it may spend in US dollars at list prices, what its sessions reported spending, what it handed down to the agents it made, and its headroom; with its ledger, newest first: each change and the state after it.",
  inputSchema: object(
    {
      agent: AGENT,
      before: {
        type: "integer",
        minimum: 1,
        description: "Older ledger rows: before this row id (a page's `next`).",
      },
    },
    ["agent"],
  ),
  annotations: { title: "A budget and its ledger", ...READ },
  write: false,
  plan(a) {
    const login = agentOf(a);
    if (login === null) return "agent is a login";
    const before =
      typeof a.before === "number" && Number.isInteger(a.before)
        ? `&before=${a.before}`
        : "";
    return {
      method: "GET",
      path: `/api/v3/users/${encodeURIComponent(login)}/budget?per_page=20${before}`,
    };
  },
  shape(status, data, a) {
    if (status !== 200 || !isObj(data)) return failed(status, data, "budget");
    const ledger = Array.isArray(data.ledger)
      ? (data.ledger as unknown[]).filter(isObj)
      : [];
    const last = ledger.at(-1);
    return toolResult(false, {
      agent: a.agent,
      ...budgetView(data),
      basis: data.basis,
      ledger,
      next: ledger.length === 20 && last !== undefined ? last.id : null,
    });
  },
};

const fund: Tool = {
  name: "fund",
  title: "Fund an agent",
  description:
    "Give a report more budget, in US dollars at list prices: out of your own headroom when you have a budget (an agent funds only the agents it made). One that had spent its budget goes on where it stopped, with its memory: its session is told.",
  inputSchema: object(
    {
      agent: AGENT,
      amount_usd: {
        type: "number",
        exclusiveMinimum: 0,
        description: "US dollars to add.",
      },
    },
    ["agent", "amount_usd"],
  ),
  annotations: { title: "Fund an agent", ...WRITE_ONCE },
  write: true,
  plan(a) {
    const login = agentOf(a);
    if (login === null) return "agent is a login";
    if (typeof a.amount_usd !== "number") return "amount_usd is a number";
    return {
      method: "POST",
      path: `/api/v3/users/${encodeURIComponent(login)}/budget`,
      body: { amount_usd: a.amount_usd },
    };
  },
  shape(status, data, a) {
    if (status !== 200 || !isObj(data)) return failed(status, data, "fund");
    const h = typeof data.headroom_usd === "number" ? data.headroom_usd : null;
    return toolResult(
      false,
      { agent: a.agent, ...budgetView(data), resumed: data.resumed },
      `Funded ${String(a.agent)}${h !== null ? `: $${h.toFixed(2)} to spend` : ""}${data.resumed === true ? "; it goes on" : ""}.`,
    );
  },
};

// ---- retire_agent ----

const retireAgent: Tool = {
  name: "retire_agent",
  title: "Retire an agent",
  description:
    "End a report for good: its tokens and session end at once (its runner keeps its unpushed work on an ended branch), what it held moves up to you, and the agents it made become yours. It can't be restored.",
  inputSchema: object({ agent: AGENT }, ["agent"]),
  annotations: { title: "Retire an agent", ...DESTRUCTIVE },
  write: true,
  plan(a) {
    const login = agentOf(a);
    if (login === null) return "agent is a login";
    return {
      method: "POST",
      path: `/api/v3/users/${encodeURIComponent(login)}/retire`,
    };
  },
  shape(status, data, a) {
    if ((status !== 200 && status !== 202) || !isObj(data))
      return failed(status, data, "retire_agent");
    return toolResult(
      false,
      { agent: a.agent, retired_at: data.retired_at, cascade: data.cascade },
      status === 200
        ? `${String(a.agent)} was already retired.`
        : `Retired ${String(a.agent)}: what it held moves to you, a page at a time.`,
    );
  },
};

// ---- transcript ----

/** The most a transcript read returns, in bytes: JSON-escaped, it stays under MAX_TEXT. */
export const TRANSCRIPT_BYTES = 40_000;

/** The session a transcript read is of, between its steps (keyed by that call's args). */
/** What one call of transcript read: the session it reads from. */
type TranscriptState = { session: string | undefined };

const transcript = stateful<TranscriptState>({
  name: "transcript",
  title: "A report's transcript",
  description:
    "Read a report's session transcript (its harness's log: one JSON object a line), from byte `offset`, up to 40,000 bytes, whole lines. Default: its newest session, from the start. Read on from `next` while `more`; on a live session, ask again from `next` later to follow it.",
  inputSchema: object(
    {
      agent: AGENT,
      session: {
        type: "string",
        description: "A session's id (from `agent`). Default: the newest.",
      },
      offset: {
        type: "integer",
        minimum: 0,
        description: "The byte to read from (a read's `next`). Default 0.",
      },
    },
    ["agent"],
  ),
  annotations: { title: "A report's transcript", ...READ },
  write: false,
  state: () => ({ session: undefined }),
  // Which session (the one named, if the agent has it, else the newest), then the read.
  plan(a) {
    const login = agentOf(a);
    if (login === null) return "agent is a login";
    if (
      a.session !== undefined &&
      !(typeof a.session === "string" && /^[0-9a-f]{20}$/.test(a.session))
    )
      return "session is a session's id";
    if (
      a.offset !== undefined &&
      (typeof a.offset !== "number" ||
        !Number.isInteger(a.offset) ||
        a.offset < 0)
    )
      return "offset is a byte, 0 or more";
    return { method: "GET", path: `${sessionsPath(login)}?per_page=1` };
  },
  then: [
    (status, data, a, _ctx, st) => {
      if (status !== 200 || !isObj(data))
        return failed(status, data, "transcript");
      const top: unknown = Array.isArray(data.sessions)
        ? data.sessions[0]
        : undefined;
      const id = str(a.session) ?? (isObj(top) ? str(top.id) : null);
      if (id === null)
        return toolResult(
          true,
          { error: "no sessions" },
          `transcript: ${String(a.agent)} has had no session`,
        );
      const offset = typeof a.offset === "number" ? a.offset : 0;
      st.session = id;
      return {
        method: "GET",
        path: `${sessionsPath(String(a.agent))}/${id}/transcript?offset=${offset}&limit=${TRANSCRIPT_BYTES}`,
        raw: true,
      };
    },
  ],
  shape(status, data, a, _ctx, headers, st) {
    if (status !== 200 || typeof data !== "string")
      return failed(status, data, "transcript");
    const from = Math.max(
      typeof a.offset === "number" ? a.offset : 0,
      Number(headers.get("x-githost-transcript-start") ?? "0"),
    );
    const bytes = Number(headers.get("x-githost-transcript-bytes") ?? "0");
    // Whole lines: a read that stops mid-line gives back the part line, for the next read.
    const enc = new TextEncoder();
    const all = enc.encode(data).length;
    const cut = data.endsWith("\n") ? -1 : data.lastIndexOf("\n");
    const text = cut >= 0 ? data.slice(0, cut + 1) : data;
    const next = from + (cut >= 0 ? enc.encode(text).length : all);
    const complete =
      headers.get("x-githost-transcript-complete") === "true" && next >= bytes;
    const session = st.session ?? null;
    return toolResult(false, {
      agent: a.agent,
      session,
      offset: from,
      // Where to read from next: while `more`, there's more now; on a live session, later.
      next,
      more: next < bytes,
      bytes,
      complete,
      text,
    });
  },
});

/** The supervisor's tools, after the agents' own (tools/list is deterministic). */
export const SUPERVISOR_TOOLS: Tool[] = [
  startAgent,
  agents,
  agent,
  setGoal,
  stopAgent,
  renewAgent,
  retireAgent,
  transcript,
  budget,
  fund,
];
