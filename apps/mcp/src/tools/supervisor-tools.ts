// A supervisor's tools (program design/mcp.md, "Supervising"; the gateway's supervise.ts): what a
// lead does with its reports from its own session, onto the report's own Account in auth. Its
// sessions (S(mcp, session)), its transcript, its budget (S(mcp, budget)), and the owner's list of
// agents (S(mcp, agents)). Each Account decides whether the caller may: its person owner or its
// chain, as the gateway did.
//
// A report is named by its login, `owner/name`, or by its name alone for the caller's own owner's
// agent; one directory read finds its id.
//
// start_agent with a `grant` makes the agent first, at its owner's Account (S(mcp, agents)): the
// maker's own Account holds the new one to its grant and budget before it exists.
import {
  EFFORT_SAID,
  MODEL_SAID,
  isEffortName,
  isModelName,
} from "@githost/lib/agent-model";
import {
  AGENT_SIZES,
  agentSizesSaid,
  isAgentSize,
} from "@githost/lib/agent-size";
import {
  AGENT_IMAGES,
  agentImagesSaid,
  isAgentImage,
} from "@githost/lib/agent-image";
import * as Budget from "@githost/auth/budget";
import * as AgentsClient from "@githost/auth/agents-client";
import * as BudgetClient from "@githost/auth/budget-client";
import * as Ending from "@githost/auth/ending";
import * as Session from "@githost/auth/session";
import * as SessionClient from "@githost/auth/session-client";
import {
  accountsByLogins,
  agentsByLogins,
  namedByIds,
  reposByIds,
  type Named,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as ReadsClient from "@githost/repo/reads";
import * as TenantClient from "@githost/repo/tenant";
import type * as Agents from "@githost/auth/agents";
import {
  idsOf,
  parseGrant,
  withGrant,
  type GrantBody,
} from "@githost/rest/limits";
import { iso, loginOf } from "./collab-kit.ts";
import { budgetView } from "./session-tools.ts";
import {
  READ,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

/** Dollars as set or given: to the cent, or as much finer as they were ($0.097, never "$0.10"). */
const asSet = (usd: number): string => {
  const micros = Math.max(0, Math.round(usd * 1e6));
  return micros % 10_000 === 0
    ? "$" + (micros / 1e6).toFixed(2)
    : "$" + (micros / 1e6).toFixed(6).replace(/0+$/, "");
};

/** What's left, rounded down to the cent: the words never claim more than is there. */
const down = (usd: number): string =>
  "$" +
  (Math.floor(Math.max(0, Math.round(usd * 1e6)) / 10_000) / 100).toFixed(2);

const WRITE_ONCE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;
const IDEMPOTENT_WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const AGENT = {
  type: "string",
  description:
    "The agent's login (an owned agent's in full, `owner/name`): one you made, or one in your tree.",
};
const GRANT = {
  type: "object",
  description:
    'Make it first, with this grant, anything its owner allows (only a grant a person chose for you bounds it): `{"permissions": {"contents": "write", …}, "repositories": ["owner/name", …] | "all", "refs"?, "paths"?, "expires_at"?, "budget_usd"?, "make_repositories"?, "models"?, "max_effort"?}`. `budget_usd` gives it a budget of its own, set aside out of the one you spend from; left out, it spends from yours. Leave `grant` out to start an agent that exists.',
  properties: {
    permissions: {
      type: "object",
      description:
        'Each permission it has, `"read"` or `"write"`. `"agents": "write"` lets it make agents and start them; leave it out and it can\'t. You can give it only if you have it.',
      additionalProperties: { enum: ["read", "write"] },
    },
    repositories: {
      description: 'Those it may reach: "all" yours, or their names.',
      anyOf: [
        { type: "string", enum: ["all"] },
        { type: "array", items: { type: "string" }, maxItems: 100 },
      ],
    },
    refs: {
      type: "array",
      items: { type: "string" },
      description: "Ref patterns it may push to. Default: any.",
    },
    paths: {
      type: "array",
      items: { type: "string" },
      description: "Paths it may change. Default: any.",
    },
    expires_at: {
      type: "string",
      description: "When it ends, ISO 8601. Default: never.",
    },
    budget_usd: { type: "number", exclusiveMinimum: 0 },
    make_repositories: {
      type: "boolean",
      description:
        "Whether it may make repositories under its owner, and reach each it makes besides those named. You can give it only if you may make them yourself. Default: false.",
    },
    models: {
      type: ["array", "null"],
      items: { type: "string" },
      maxItems: 64,
      description:
        'The models it may start agents on, each by its full name ("claude-sonnet-5-5"), matched exactly; it limits what it gives, never what it runs on itself. Default: any.',
    },
    max_effort: {
      type: ["string", "null"],
      enum: ["low", "medium", "high", "xhigh", "max", null],
      description: "The most effort it may start agents at. Default: any.",
    },
  },
  required: ["permissions", "repositories"],
  additionalProperties: false,
};
const GOAL = {
  type: ["object", "null"],
  description:
    'Its goal: an issue `{"repo": "owner/name", "number": 12}`, an issue file `{"repo", "path": "issues/x.md"}`, or words `{"text": "Make the login page load under a second"}`; an issue or file can take `text` too. An issue is the better goal when there is one: its comments and subscribers carry corrections to the agent.',
  properties: {
    repo: { type: "string" },
    number: { type: "integer", minimum: 1 },
    path: { type: "string" },
    text: {
      type: "string",
      maxLength: 2000,
      description: "What it's for, in words: up to 2,000 characters.",
    },
  },
  additionalProperties: false,
};
const MESSAGE = {
  type: "string",
  description:
    "Your words to it, up to 10,000 characters: it hears them as yours, with the goal.",
};
const ROLE = {
  type: "string",
  description:
    "Its role: the file roles/<role>.md in its program's repository, which it reads as its guide with the program's AGENTS.md, at the commit it starts on.",
};
const PROGRAM = {
  type: "string",
  description:
    "The program's repository (\"owner/name\") its role is read from. Default: the goal's repository.",
};

/** A login: bare, or an owned agent's `owner/name`. */
const LOGIN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,98}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,98})?$/;
const REPOS = {
  type: "array",
  items: { type: "string" },
  maxItems: 10,
  description:
    'The repositories its runner clones into its folder, each "owner/name". Default: the goal\'s repository alone, so name that one too when it needs it.',
} as const;

/** A repository's `owner/name`. */
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
/** A session's id. */
const SESSION_ID = /^[0-9a-f]{20}$/;
/** Most a starter's words may be (the Account's MAX_MESSAGE). */
const MAX_MESSAGE = 10_000;
/** The agents one page lists. */
const AGENTS_PAGE = 50;
/** How deep `agents` looks at most (auth's MAX_TREE_DEPTH). */
const AGENTS_DEPTH_MAX = 8;
/** The sessions `agent` shows. */
const SESSIONS_SHOWN = 5;
/** The ledger rows one `budget` page shows. */
const LEDGER_PAGE = 20;

/** Micro-dollars from USD. */
const micro = (usd: number): number => Math.round(usd * 1_000_000);

/** A report, found: its id and login. */
interface Report {
  readonly id: number;
  readonly login: string;
  /** Its owner: the person or organization whose Account holds it. */
  readonly owner: number;
}

/** The owner whose agents the caller names by bare name: its own, or an agent's person owner. */
/** A session's failure as it's answered; absent from an auth older than it, as none. */
function failedOut(
  f:
    | {
        readonly why: string;
        readonly detail: string | null;
        readonly at: number;
      }
    | null
    | undefined,
): { why: string; detail: string | null; at: string } | null {
  return f === null || f === undefined
    ? null
    : { why: f.why, detail: f.detail, at: new Date(f.at).toISOString() };
}

function ownerLogin(ctx: ToolContext): string {
  const login = ctx.principal.login;
  const slash = login.indexOf("/");
  return slash < 0 ? login : login.slice(0, slash);
}

/** `agent`, found in the directory (1 read), or the tool error saying why not. */
async function reportOf(
  ctx: ToolContext,
  a: ToolArgs,
): Promise<Report | ToolResult> {
  const given = str(a, "agent");
  if (given === undefined || !LOGIN.test(given))
    return badArguments("agent is a login");
  const login = given.includes("/") ? given : ownerLogin(ctx) + "/" + given;
  const found = (await agentsByLogins(ctx.directory, [login])).get(
    login.toLowerCase(),
  );
  if (found === undefined)
    return toolResult(
      true,
      { error: "no agent " + login },
      "no agent " + login + " you can see",
    );
  return { id: found.id, login: found.login, owner: found.ownerId };
}

const isReport = (r: Report | ToolResult): r is Report => "id" in r;

/** `agent` and `to`, found in the directory together (1 read), or the tool error saying why not. */
async function reportPairOf(
  ctx: ToolContext,
  a: ToolArgs,
): Promise<readonly [Report, Report] | ToolResult> {
  const given = [str(a, "agent"), str(a, "to")];
  const logins: string[] = [];
  for (const [i, g] of given.entries()) {
    if (g === undefined || !LOGIN.test(g))
      return badArguments((i === 0 ? "agent" : "to") + " is a login");
    logins.push(g.includes("/") ? g : ownerLogin(ctx) + "/" + g);
  }
  const found = await agentsByLogins(ctx.directory, logins);
  const reports: Report[] = [];
  for (const login of logins) {
    const report = found.get(login.toLowerCase());
    if (report === undefined)
      return toolResult(
        true,
        { error: "no agent " + login },
        "no agent " + login + " you can see",
      );
    reports.push({ id: report.id, login: report.login, owner: report.ownerId });
  }
  const [agent, to] = reports;
  if (agent === undefined || to === undefined)
    return badArguments("agent and to are logins");
  return [agent, to];
}

/** An organization's agents, asked for by its login. */
const ORG = {
  type: "string",
  description:
    "An organization's login: its agents, from the top, if you're a member of it. Without it, the agents of your own account.",
} as const;

/** `org`, found in the directory (1 read): the organization's id, or the refusal. */
async function orgOf(
  ctx: ToolContext,
  given: string,
): Promise<number | ToolResult> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,98}$/.test(given))
    return badArguments("org is an organization's login");
  const found = (await accountsByLogins(ctx.directory, [given])).get(
    given.toLowerCase(),
  );
  if (found?.type !== "Organization")
    return badArguments("no organization " + given + " you can see");
  return found.id;
}

/**
 * Where a tree is read, and below whom: `under` (an agent: its owner's tree, below it), else `org`
 * (the organization's, from the top), else the caller's own (a person's from the top, an agent's
 * below itself, at its owner). At most 1 directory read: with both, `under` alone says where.
 */
async function treeOf(
  ctx: ToolContext,
  org: string | undefined,
  under: string | undefined,
): Promise<
  { readonly home: number; readonly under: number | null } | ToolResult
> {
  if (under !== undefined) {
    const login =
      org === undefined || under.includes("/") ? under : org + "/" + under;
    const report = await reportOf(ctx, { agent: login });
    if (!isReport(report)) return report;
    return { home: report.owner, under: report.id };
  }
  if (org !== undefined) {
    const id = await orgOf(ctx, org);
    return typeof id === "number" ? { home: id, under: null } : id;
  }
  const p = ctx.principal;
  return p.kind === "agent" && p.owner !== null
    ? { home: p.owner, under: p.id }
    : { home: p.id, under: null };
}

/** The goal argument: undefined when absent, null to clear, or the message why it isn't one. */
function goalOf(a: ToolArgs): Session.Goal | null | undefined | string {
  const g = a.goal;
  if (g === undefined || g === null) return g;
  if (typeof g !== "object" || Array.isArray(g)) return "goal is an object";
  const repo: unknown = Reflect.get(g, "repo");
  const number: unknown = Reflect.get(g, "number");
  const path: unknown = Reflect.get(g, "path");
  const text: unknown = Reflect.get(g, "text");
  if (
    text !== undefined &&
    (typeof text !== "string" ||
      text.trim() === "" ||
      text.length > Session.MAX_GOAL_TEXT)
  )
    return "goal.text is words, up to 2,000 characters";
  const words = typeof text === "string" ? { text } : {};
  if (repo === undefined && number === undefined && path === undefined)
    return typeof text === "string"
      ? { text }
      : "goal names an issue, an issue file, or its words (text)";
  if (typeof repo !== "string" || !REPO.test(repo))
    return "goal.repo is owner/name";
  if (number !== undefined && path !== undefined)
    return "goal names a number or a path, not both";
  if (typeof number === "number" && Number.isInteger(number) && number >= 1)
    return { repo, number, ...words };
  if (typeof path === "string" && path !== "") return { repo, path, ...words };
  return "goal names an issue number or a file path";
}

/** The message argument: undefined when absent, or the message why it isn't one. */
function messageOf(a: ToolArgs): string | undefined | { readonly bad: string } {
  const m = a.message;
  if (m === undefined) return undefined;
  if (typeof m !== "string" || m.length > MAX_MESSAGE)
    return { bad: "message is text, up to 10,000 characters" };
  return m;
}

/** The role argument with its program: null for none given, or the message why it isn't one. */
function roleOf(
  a: ToolArgs,
  goal: Session.Goal | null | undefined,
): Session.StartBody["role"] | string {
  const role = str(a, "role");
  const program =
    str(a, "program") ??
    (goal === null || goal === undefined ? undefined : Session.goalRepo(goal));
  if (role === undefined) {
    return a.program === undefined ? null : "program goes with a role";
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(role))
    return "role is a file name under roles/";
  if (program === undefined || !REPO.test(program))
    return "a role needs its program: owner/name, or a goal in it";
  return { program, role };
}

/** The ids a session names. */
const sessionIds = (s: Session.View): number[] => [
  s.startedBy,
  s.goalSetBy,
  ...(s.endedBy === null ? [] : [s.endedBy]),
];

/** A session as a supervisor reads it: what it's doing and how it ended, not the runner's paths. */
/** `ending` (@githost/auth/ending) while it isn't working; nothing while it is. */
function endingOut(
  s: Session.View,
  named: Named,
): { ending?: Record<string, unknown> } {
  const e = Ending.endingOf({
    state: s.state,
    endedWhy: s.endedWhy,
    wakeRefused: s.wakeRefused,
    waitsUntil: s.waitsUntil ?? null,
    exhausted: false,
    by: loginOf(named, s.endedBy),
  });
  return e === null
    ? {}
    : {
        ending: {
          cause: e.cause,
          why: e.why,
          ...(e.until !== null ? { until: iso(e.until) } : {}),
          ...(e.detail !== null ? { detail: e.detail } : {}),
          next: e.next,
        },
      };
}

function sessionView(s: Session.View, named: Named): Record<string, unknown> {
  return {
    id: s.id,
    state: s.state,
    since: iso(s.since),
    started_at: iso(s.startedAt),
    started_by: loginOf(named, s.startedBy),
    runner: s.runner,
    goal: s.goal,
    goal_set_by: loginOf(named, s.goalSetBy),
    message: s.message,
    ...(s.unheardAt !== null ? { unheard_since: iso(s.unheardAt) } : {}),
    // Asleep on its owner's Claude limit: githost wakes it then.
    // Absent from an auth older than them, as null.
    ...((s.waitsUntil ?? null) !== null
      ? { waiting_until: iso(s.waitsUntil) }
      : {}),
    // What it can't get past by itself, while that lasts, in the runner's own words.
    ...(failedOut(s.failed) !== null ? { failed: failedOut(s.failed) } : {}),
    // Why it isn't working, in a person's words, with the one act beside it.
    ...endingOut(s, named),
    ...(s.state === "ended"
      ? {
          ended_at: iso(s.endedAt),
          ended_why: s.endedWhy,
          ended_by: loginOf(named, s.endedBy),
          kept: s.kept,
        }
      : {}),
    ...(s.guide !== null ? { role: s.guide.role } : {}),
    // What it runs, or ran, on, and where each came from: null until its start is prepared.
    model: s.model,
    effort: s.effort,
    model_from: s.modelFrom,
    effort_from: s.effortFrom,
    ran: s.ran ?? null,
    ...(s.resumes !== null
      ? { resumes: s.resumes, resumed: s.resumed, fresh_why: s.freshWhy }
      : {}),
  };
}

/** The Account access for a call: the report's Account, with the caller's claim as `token`. */
const at = (ctx: ToolContext, token: string) => ({
  AccountDomain: ctx.bindings.AccountDomain,
  token,
});

/** What start_agent makes: the new agent's bare name, its display name, its grant and budget. */
interface Making {
  readonly name: string;
  readonly displayName: string | null;
  readonly grant: GrantBody;
}

/** start_agent's `grant` and `name`: null for none given, or the message why they aren't right. */
function makingOf(a: ToolArgs, ctx: ToolContext): Making | null | string {
  const displayName = str(a, "name") ?? null;
  let grant: GrantBody | null;
  try {
    grant = parseGrant(a.grant, Date.now());
  } catch (error) {
    if (error instanceof HttpError) return error.message;
    throw error;
  }
  if (grant === null)
    return a.name === undefined ? null : "name goes with a grant";
  const given = str(a, "agent");
  if (given === undefined || !LOGIN.test(given)) return "agent is a login";
  const slash = given.indexOf("/");
  const owner = ownerLogin(ctx);
  if (slash >= 0 && given.slice(0, slash).toLowerCase() !== owner.toLowerCase())
    return "an agent you make is " + owner + "'s: name it " + owner + "/<name>";
  return { name: given.slice(slash + 1), displayName, grant };
}

/**
 * Make an agent under the caller, at its owner's Account: which of the named repositories the
 * caller reads (repo, 1), then POST /agents (auth, 1). A refusal throws, in auth's words.
 */
async function makeAgent(ctx: ToolContext, making: Making): Promise<Report> {
  const p = ctx.principal;
  const owner = p.kind === "agent" ? p.owner : p.id;
  if (owner === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "an agent with no owner makes no agents",
    });
  try {
    const made = await withGrant(
      making.grant,
      (names) =>
        ctx.call(
          "repo",
          (token) =>
            ReadsClient.readable(
              { RepoService: ctx.bindings.RepoService, token },
              { names },
            ),
          "reads",
        ),
      (given) =>
        ctx.call(
          "auth",
          (token) =>
            AgentsClient.createAgent(
              at(ctx, token),
              { accountId: owner },
              { name: making.name, displayName: making.displayName, ...given },
            ),
          "agents",
        ),
    );
    return { id: made.agent.accountId, login: made.agent.login, owner };
  } catch (error) {
    if (
      error instanceof HttpError &&
      error.status === 422 &&
      error.message.endsWith(" already exists")
    )
      throw new HttpError({
        status: 422,
        type: error.type,
        message:
          error.message +
          ": to start it, leave out `grant`; to make another, use another name",
      });
    throw error;
  }
}

// ---- agents, agent ----

const agents: Tool = {
  name: "agents",
  title: "Your reports",
  description:
    "The agents below you, nested: those you made (a person: from the top, all of yours; `org`: an organization's, if you're a member), those they made, and so on, depth first by name. Each with its `depth` below where you asked, `creator`, `children` (how many it made: past `depth`, ask again with `under` it), its session's `state` (`starting`, `running`, `asleep`, `unheard`: running, but its deliveries go untaken; `stopping`, or `none`) and since when; `now`, where its newest session stands (`moment`: `started`, `resumed`, `waiting` `until` a time, `failed` or `ended`; `why`, such as `start`, `turn`, `budget`, `stopped` or `runner-lost`; and `detail`, the runner's or Claude Code's own words), null when none is known, and left out, with `now_unread` saying why, where it couldn't be read (you don't read that agent's statuses, or its home didn't answer); `may_start`, whether you may start it (`start_agent`); and what it's `on`. `under` starts at another agent below you; `depth` 1 to 8 (default 4). A page of 50; `next` continues.",
  inputSchema: object(
    {
      org: ORG,
      under: {
        type: "string",
        description:
          "Start below this agent (a login, yours or below you) instead of you.",
      },
      depth: {
        type: "integer",
        minimum: 1,
        maximum: AGENTS_DEPTH_MAX,
        description: "How many levels down. Default 4.",
      },
      after: {
        type: "string",
        description: "Continue after this cursor (a page's `next`).",
      },
    },
    [],
  ),
  annotations: { title: "Your reports", ...READ },
  purpose: "agents",
  otherPurposes: ["reads", "status"],
  // The directory read for `under` or `org`, the tree, its creators' names, which goals' repositories the
  // caller reads, and where each one's newest session stands (its owner's Tenant).
  bound: 5,
  write: false,
  async handler(a, ctx) {
    const after = str(a, "after") ?? null;
    const depth = int(a, "depth", 1, AGENTS_DEPTH_MAX);
    if (typeof depth === "string") return badArguments(depth);
    const tree = await treeOf(ctx, str(a, "org"), str(a, "under"));
    if (!("home" in tree)) return tree;
    const page = await ctx.call("auth", (token) =>
      AgentsClient.agentTree(
        at(ctx, token),
        { accountId: tree.home },
        { under: tree.under, depth: depth ?? null, after, limit: AGENTS_PAGE },
      ),
    );
    const named = await namedByIds(
      ctx.directory,
      page.agents.flatMap((g) => (g.creatorId === null ? [] : [g.creatorId])),
    );
    const reads = await goalsRead(ctx, page.agents);
    const now = await sessionsNow(
      ctx,
      tree.home,
      page.agents.map((g) => g.key.accountId),
    );
    return toolResult(false, {
      agents: page.agents.map((g) => ({
        login: g.key.login,
        name: g.displayName,
        depth: g.depth,
        creator: loginOf(named, g.creatorId),
        children: g.children,
        state: g.session.state,
        since: iso(g.session.since),
        // Absent, never null, where it couldn't be read: null says no session is known.
        ...nowOf(now, g.key.accountId),
        may_start: g.mayStart,
        // A goal on a repository the caller can't read says nothing of it; words, to who answers for it.
        on: goalShown(g.goal, reads, g.mayStart) ? g.goal : null,
        ...(g.usage === null ? {} : { reported_usage: g.usage }),
        ...(g.budget === null ? {} : { budget: budgetView(g.budget) }),
      })),
      ...(now.unread.size === 0
        ? {}
        : {
            now_unread:
              "Where an agent stands now (`now`) is left out for " +
              String(now.unread.size) +
              " of these: its home didn't answer, or you don't read its statuses. Left out isn't idle.",
          }),
      next: page.next,
    });
  },
};

/**
 * Where each of `ids` stands now, from its owner's Tenant (1 call): its newest session moment, with
 * the runner's or Claude Code's words when it failed, for those whose statuses the caller reads.
 * `unread` holds the rest, and every one when the Tenant didn't answer: never read as "no session
 * known", which is what a null moment says.
 */
async function sessionsNow(
  ctx: ToolContext,
  owner: number,
  ids: readonly number[],
): Promise<{
  readonly now: ReadonlyMap<number, TenantClient.Status.AgentNow | null>;
  readonly unread: ReadonlySet<number>;
}> {
  if (ids.length === 0) return { now: new Map(), unread: new Set() };
  try {
    const answer = await ctx.call(
      "repo",
      (token) =>
        TenantClient.feedAgentsNow(
          { TenantDomain: ctx.bindings.TenantDomain, token },
          { tenantId: owner },
          ids,
        ),
      "status",
    );
    const now = new Map(answer.agents.map((s) => [s.agentId, s.now]));
    return { now, unread: new Set(ids.filter((id) => !now.has(id))) };
  } catch (error) {
    // The list stands without it, said as not read: refused, or the Tenant down or on the release before.
    if (error instanceof HttpError)
      return { now: new Map(), unread: new Set(ids) };
    throw error;
  }
}

/** `now` for one agent, or nothing where it wasn't read (`now_unread` on the page says so). */
function nowOf(
  read: Awaited<ReturnType<typeof sessionsNow>>,
  agentId: number,
): { now?: ReturnType<typeof nowOut> } {
  const n = read.now.get(agentId);
  return n === undefined || read.unread.has(agentId) ? {} : { now: nowOut(n) };
}

/** A session moment as `agents` answers it: why it isn't running, in the runner's words too. */
function nowOut(n: TenantClient.Status.AgentNow | null) {
  return n === null
    ? null
    : {
        moment: n.moment,
        why: n.why,
        until: n.until === null ? null : new Date(n.until).toISOString(),
        detail: n.detail,
        at: new Date(n.at).toISOString(),
      };
}

/**
 * A goal key's repository, lower-cased: `owner/name` of `owner/name#12` or `owner/name:path`; ""
 * for a goal in words (`"…"`, Session.goalKey), which names none.
 */
function goalRepo(goal: string): string {
  if (goal.startsWith('"')) return "";
  return (/^[^#:]+/.exec(goal)?.[0] ?? "").toLowerCase();
}

/**
 * Whether a goal key is the caller's to see: an issue's or file's when they read its repository; one
 * in words when they answer for the agent (`may_start`: its owner, the organization's owner, or one in
 * its chain, who read its transcript too). An organization's other members see its repositories'
 * goals, not words said to agents they don't answer for.
 */
function goalShown(
  goal: string | null,
  reads: ReadonlySet<string>,
  answersFor: boolean,
): goal is string {
  if (goal === null) return false;
  return goal.startsWith('"') ? answersFor : reads.has(goalRepo(goal));
}

/** Which of the page's goals' repositories the caller reads, lower-cased: one read, or none. */
async function goalsRead(
  ctx: ToolContext,
  agents: readonly { readonly goal: string | null }[],
): Promise<ReadonlySet<string>> {
  const repos = [
    ...new Set(
      agents.flatMap((g) => (g.goal === null ? [] : [goalRepo(g.goal)])),
    ),
  ].filter((r) => /^[^/]+\/[^/]+$/.test(r));
  if (repos.length === 0) return new Set();
  const answer = await ctx.call(
    "repo",
    (token) =>
      ReadsClient.readable(
        { RepoService: ctx.bindings.RepoService, token },
        {
          names: repos.map((r) => ({
            owner: r.slice(0, r.indexOf("/")),
            name: r.slice(r.indexOf("/") + 1),
          })),
        },
      ),
    "reads",
  );
  return new Set(answer.found.map((f) => f.asked.toLowerCase()));
}

const agent: Tool = {
  name: "agent",
  title: "One report",
  description:
    "How one of your reports stands: its state and live session, whether it's `suspended` (by whom, when and the reason: `unsuspend_agent` lifts it; null when it isn't), its newest sessions (who started each, with what goal and words; how each ended, what model and effort it ran on and where each came from, and what its runner kept of its work), the model and effort `chosen` for its next session (null: nobody chose, so its role's file, else its maker, decides), and its grant as set_grant takes it, with the version to give set_grant (`grant: null` when it has none and reaches what its roles do; left out when you may not read it).",
  inputSchema: object({ agent: AGENT }, ["agent"]),
  annotations: { title: "One report", ...READ },
  purpose: "session",
  // Its grant is auth's `agents` route, as set_grant reads it.
  otherPurposes: ["agents", "tree"],
  // The directory read, its sessions, their people's names, its grant, its suspension (its tree),
  // its repositories' names.
  bound: 6,
  write: false,
  async handler(a, ctx) {
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const [list, held, suspended] = await Promise.all([
      ctx.call("auth", (token) =>
        SessionClient.listSessions(
          at(ctx, token),
          { accountId: report.id },
          { before: null, limit: SESSIONS_SHOWN },
        ),
      ),
      grantOf(ctx, report.id),
      suspensionOf(ctx, report.id),
    ]);
    const named = await namedByIds(
      ctx.directory,
      list.sessions.flatMap(sessionIds),
    );
    const newest = list.sessions[0];
    const live =
      newest !== undefined && newest.state !== "ended" ? newest : undefined;
    return toolResult(false, {
      agent: report.login,
      state: live?.state ?? "none",
      since: live === undefined ? null : iso(live.since),
      session: live?.id ?? null,
      suspended,
      // What its next session starts on; null where nobody chose.
      chosen: list.chosen,
      sessions: list.sessions.map((s) => sessionView(s, named)),
      ...(held === undefined
        ? {}
        : {
            grant_version: held.version,
            grant:
              held.grant === null
                ? null
                : await grantView(ctx.directory, held.grant),
          }),
    });
  },
};

/** Who suspended a report, when and the reason; null when it isn't (or the caller may not read its tree). */
async function suspensionOf(
  ctx: ToolContext,
  id: number,
): Promise<{ by: string; at: string; reason: string } | null> {
  try {
    const tree = await ctx.call(
      "auth",
      (token) => AgentsClient.getTree(at(ctx, token), { accountId: id }),
      "tree",
    );
    const stopped = tree.stopped;
    return stopped === null || stopped.reason !== "stopped"
      ? null
      : {
          by: stopped.by,
          at: new Date(stopped.at).toISOString(),
          reason: stopped.why,
        };
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return null;
    throw error;
  }
}

/** A report's grant and its version, or undefined where the caller may not read it (403, 404). */
async function grantOf(
  ctx: ToolContext,
  id: number,
): Promise<Agents.GrantView | undefined> {
  try {
    return await ctx.call(
      "auth",
      (token) => AgentsClient.getGrant(at(ctx, token), { accountId: id }),
      "agents",
    );
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return undefined;
    throw error;
  }
}

/**
 * A grant as set_grant's `grant` takes it, so a caller can change one part and give the rest back:
 * repositories by name (one directory read). One gone since, or not ready, is left out of
 * `repositories` and counted in `repositories_not_found`.
 */
async function grantView(
  directory: ToolContext["directory"],
  grant: Agents.Grant,
): Promise<Record<string, unknown>> {
  let repositories: readonly string[] | "all" = "all";
  let missing = 0;
  if (grant.repos !== "all") {
    const found = await reposByIds(directory, grant.repos);
    repositories = grant.repos.flatMap((id) => {
      const r = found.get(id);
      return r === undefined ? [] : [r.owner + "/" + r.name];
    });
    missing = grant.repos.length - repositories.length;
  }
  return {
    permissions: grant.scopes,
    repositories,
    ...(missing === 0 ? {} : { repositories_not_found: missing }),
    refs: grant.refs,
    paths: grant.paths,
    expires_at: grant.expiresAt === null ? null : iso(grant.expiresAt),
    make_repositories: grant.makesRepos,
    models: grant.models ?? null,
    max_effort: grant.effort ?? null,
  };
}

// ---- start, set_goal, stop, renew ----

const MODEL = {
  type: ["string", "null"],
  description:
    'The model it runs on from this start on, as its harness names it (Claude Code: "claude-opus-5-5", "claude-sonnet-5-5"). Left out, it keeps the one chosen for it; null chooses none. With none chosen, its role\'s file\'s `model`, else yours.',
} as const;
const EFFORT = {
  type: ["string", "null"],
  description:
    'How hard it thinks from this start on, as its harness names it (Claude Code: "low", "medium", "high", "xhigh", "max"). Left out, it keeps the one chosen for it; null chooses none. With none chosen, its role\'s file\'s `effort`, else yours.',
} as const;

/** A start's or renew's model and effort, or why they aren't right. */
function runsOnOf(
  a: Record<string, unknown>,
):
  | { readonly model?: string | null; readonly effort?: string | null }
  | string {
  const { model, effort } = a;
  if (model !== undefined && model !== null && !isModelName(model))
    return MODEL_SAID;
  if (effort !== undefined && effort !== null && !isEffortName(effort))
    return EFFORT_SAID;
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

const startAgent: Tool = {
  name: "start_agent",
  title: "Start an agent",
  description:
    "Start an agent on a runner with a goal and your first words to it: a recorded act (started by you, with this goal, on this runner). With `grant`, it makes the agent first, as yours (you're its creator, and it's in your chain): it can do at most what the grant says, and its owner allows. Without `grant`, it starts a report you have. Without `runner`, githost picks your person's runner: an online one with room, else the one seen last, where the start waits. A stopped report resumes its last conversation, with its memory, on the runner that holds its folder; `fresh: true` starts it fresh instead, from its record.",
  inputSchema: object(
    {
      agent: {
        type: "string",
        description:
          "The agent's login (an owned agent's in full, `owner/name`, or its name alone). With `grant`, the new agent's name.",
      },
      grant: GRANT,
      name: {
        type: "string",
        description: "With `grant`: its display name.",
      },
      goal: GOAL,
      message: MESSAGE,
      runner: {
        type: "string",
        description:
          "A runner's id, or \"githost\" for a container of githost's, to choose it yourself.",
      },
      role: ROLE,
      program: PROGRAM,
      repos: REPOS,
      fresh: {
        type: "boolean",
        description:
          "true: start it fresh from its record rather than resume its last conversation.",
      },
      size: {
        enum: AGENT_SIZES,
        description:
          "In githost's own container, how big it is from this start on: " +
          agentSizesSaid() +
          ". Left out, it keeps the size it has; a new agent gets the smallest. Ask for more only for work that needs it, such as building a large project.",
      },
      image: {
        enum: AGENT_IMAGES,
        description:
          "In githost's own container, what it runs from this start on: " +
          agentImagesSaid() +
          ". Left out, it keeps the image it has; a new agent gets the standard one. Ask for web only for an agent that judges pages in WebKit.",
      },
      remote_control: {
        type: "boolean",
        description:
          "true runs its sessions under Remote Control from this start on, so a person can talk to it live from the Claude app; false stops that. Only the person whose Claude login it runs on turns it on; any person who may start the agent turns it off. While it's on, the agent works on a machine signed in to Claude as that person, so it's for an agent they'd trust with that login. Left out, it keeps what it has (off for a new agent). Such a session runs on that Claude login rather than through githost, so its spend is counted from its usage reports, after the fact: a turn can go past its budget before it's stopped.",
      },
      model: MODEL,
      effort: EFFORT,
    },
    ["agent"],
  ),
  annotations: { title: "Start an agent", ...WRITE_ONCE },
  purpose: "session",
  otherPurposes: ["agents", "reads"],
  // Making it (its repositories' read, its creation) or the directory read, then the start.
  bound: 3,
  write: true,
  async handler(a, ctx) {
    const goal = goalOf(a);
    if (typeof goal === "string") return badArguments(goal);
    const message = messageOf(a);
    if (typeof message === "object") return badArguments(message.bad);
    const role = roleOf(a, goal);
    if (typeof role === "string") return badArguments(role);
    const repos = Session.parseRepos(a.repos);
    if (typeof repos === "string") return badArguments(repos);
    const runner = str(a, "runner") ?? null;
    if (a.fresh !== undefined && typeof a.fresh !== "boolean")
      return badArguments("fresh is true or false");
    const size = a.size;
    if (size !== undefined && !isAgentSize(size))
      return badArguments("size is one of " + agentSizesSaid());
    const image = a.image;
    if (image !== undefined && !isAgentImage(image))
      return badArguments("image is one of " + agentImagesSaid());
    const remoteControl = a.remote_control;
    if (remoteControl !== undefined && typeof remoteControl !== "boolean")
      return badArguments("remote_control is true or false");
    const runsOn = runsOnOf(a);
    if (typeof runsOn === "string") return badArguments(runsOn);
    const making = makingOf(a, ctx);
    if (typeof making === "string") return badArguments(making);
    const report =
      making === null ? await reportOf(ctx, a) : await makeAgent(ctx, making);
    if (!isReport(report)) return report;
    const made = making !== null;
    let started: Session.Started;
    try {
      started = await ctx.call("auth", (token) =>
        SessionClient.startSession(
          at(ctx, token),
          { accountId: report.id },
          {
            runner,
            goal: goal ?? null,
            message: message ?? null,
            role,
            repos,
            fresh: false,
            resume: a.fresh !== true,
            ...(size === undefined ? {} : { size }),
            ...(image === undefined ? {} : { image }),
            ...(remoteControl === undefined ? {} : { remoteControl }),
            ...runsOn,
          },
        ),
      );
    } catch (error) {
      // Made, and it stays: what's left to do is start it.
      if (!made || !(error instanceof HttpError)) throw error;
      return toolResult(
        true,
        {
          agent: report.login,
          made,
          status: error.status,
          error: error.message,
        },
        "Made " +
          report.login +
          ", but it didn't start: " +
          error.message +
          ". Start it with start_agent, leaving out `grant`.",
      );
    }
    return toolResult(
      false,
      {
        agent: report.login,
        made,
        session: started.id,
        state: started.state,
        runner: started.runner,
        resumes: started.resumes,
        pending: started.pending,
      },
      (made ? "Made " + report.login + ". " : "") +
        (started.state === "starting"
          ? startingWords(report.login, started.runner, started.pending)
          : "Started " + report.login + " on runner " + started.runner + "."),
    );
  },
};

/**
 * A start accepted and not yet running, said so it can't be read as running: what's still to do,
 * how to watch it, and that one that can't finish says so (agents read this answer literally).
 */
function startingWords(
  login: string,
  runner: string,
  pending: readonly Session.Pending[],
): string {
  const left = pending.map((p) =>
    p === "guide" ? "its role's guide to read" : "its job to queue",
  );
  return (
    "Accepted, not yet running: " +
    login +
    " is starting on runner " +
    runner +
    (left.length > 0 ? ", with " + left.join(" and ") + "," : "") +
    " and runs when its runner takes it. Watch it with `agent`. A start that can't finish within ten minutes ends failed, `agent` says why, and its maker is told."
  );
}

const setGoal: Tool = {
  name: "set_goal",
  title: "Set an agent's goal",
  description:
    "Give a report's live session a new goal (null: none), with your words to go with it. A running session hears it at once; an asleep one is woken to it.",
  inputSchema: object({ agent: AGENT, goal: GOAL, message: MESSAGE }, [
    "agent",
    "goal",
  ]),
  annotations: { title: "Set an agent's goal", ...WRITE_ONCE },
  purpose: "session",
  // The directory read, the goal.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const goal = goalOf(a);
    if (typeof goal === "string") return badArguments(goal);
    if (goal === undefined)
      return badArguments("goal is required (null clears it)");
    const message = messageOf(a);
    if (typeof message === "object") return badArguments(message.bad);
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const set = await ctx.call("auth", (token) =>
      SessionClient.setSessionGoal(
        at(ctx, token),
        { accountId: report.id },
        { goal, message: message ?? null },
      ),
    );
    return toolResult(
      false,
      {
        agent: report.login,
        session: set.id,
        state: set.state,
        goal: set.goal,
      },
      set.state === "asleep"
        ? "Goal set; it was asleep and is waking to it."
        : "Goal set; it hears it now.",
    );
  },
};

const cancelSession: Tool = {
  name: "cancel_session",
  title: "Cancel an agent's session",
  description:
    "Cancel an agent's session, as GitHub cancels a run: \"stop what you're doing now\". Its runner pushes what's unpushed and ends the session (`agent` then says where it kept it). The agent isn't suspended: it stays reachable, and the next thing addressed to it, or a start, wakes it with its memory. Whoever may suspend it may cancel its session. To keep it from acting anywhere, `suspend_agent` (pages say Stop).",
  inputSchema: object({ agent: AGENT }, ["agent"]),
  annotations: { title: "Cancel an agent's session", ...DESTRUCTIVE },
  purpose: "session",
  // The directory read, the cancel.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    await ctx.call("auth", (token) =>
      SessionClient.stopSession(at(ctx, token), { accountId: report.id }),
    );
    return toolResult(
      false,
      { agent: report.login, state: "stopping" },
      "Canceled: its session ends when its runner answers. It isn't suspended, and is woken by what's next addressed to it.",
    );
  },
};

const suspendAgent: Tool = {
  name: "suspend_agent",
  title: "Suspend an agent",
  description:
    "Suspend an agent, as GitHub suspends a user (pages say Stop): from its next request, wherever it runs, it can only read, and save its work to an ended branch in a repository it can write to. Nothing acts for it (no turns, wakes, schedules, CI jobs or writes) and it isn't started, until `unsuspend_agent`. Its session, if it has one, ends too, its work pushed first. The agents it made stay its own. Who suspended it, when and the reason show on its page and in `agent`. Only someone who outranks whoever suspended it may unsuspend it, so a person's suspension holds against its lead. With `agents: write` on an organization you may suspend any of its agents not above you.",
  inputSchema: object(
    {
      agent: AGENT,
      reason: {
        type: "string",
        maxLength: 500,
        description:
          "Why, in a sentence: kept with the suspension, for whoever finds it suspended.",
      },
    },
    ["agent"],
  ),
  annotations: { title: "Suspend an agent", ...DESTRUCTIVE },
  purpose: "session",
  // The directory read, the suspension.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const { stopped, session } = await ctx.call("auth", (token) =>
      SessionClient.stopAgent(
        at(ctx, token),
        { accountId: report.id },
        { why: str(a, "reason") ?? null },
      ),
    );
    return toolResult(
      false,
      {
        agent: report.login,
        suspended: {
          by: stopped.by,
          at: new Date(stopped.at).toISOString(),
          reason: stopped.why,
        },
        session: session?.id ?? null,
        state: session?.state ?? null,
      },
      session === null || session.state === "ended"
        ? "Suspended: it can change nothing on githost until it's unsuspended."
        : "Suspended: it can change nothing on githost until it's unsuspended. Its session ends when its runner answers.",
    );
  },
};

const unsuspendAgent: Tool = {
  name: "unsuspend_agent",
  title: "Unsuspend an agent",
  description:
    "Unsuspend an agent, as GitHub unsuspends a user (pages say Start it again): from its next request it acts as before, wherever it runs, and what's addressed to it wakes it. No session is started here (`start_agent` for that). Only whoever suspended it, or someone who outranks them; a refusal says who suspended it and when. Nothing happens when it isn't suspended.",
  inputSchema: object({ agent: AGENT }, ["agent"]),
  annotations: { title: "Unsuspend an agent", ...IDEMPOTENT_WRITE },
  purpose: "session",
  // The directory read, the unsuspend.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    await ctx.call("auth", (token) =>
      SessionClient.liftStop(at(ctx, token), { accountId: report.id }),
    );
    return toolResult(
      false,
      { agent: report.login, suspended: null },
      "Unsuspended: it acts as before.",
    );
  },
};

const removeFolder: Tool = {
  name: "remove_folder",
  title: "Remove a folder from an agent's home",
  description:
    "Remove a folder from a report's home, as its runner sees it: `path` relative to the agent's own folder (a clone, a build's output, a cache), never the folder itself or anything outside it. For an agent whose disk is full, or whose permissions refuse `rm`: it runs while its session runs, and a container is started for it if none is up. Whoever may stop the agent may; never the agent itself. How it went, and how much it freed, reaches you and the agent as a delivery.",
  inputSchema: object(
    {
      agent: AGENT,
      path: {
        type: "string",
        maxLength: 1024,
        description:
          "The folder, relative to the agent's own: `program/.git`, `githost/target`. No `..`, not absolute.",
      },
    },
    ["agent", "path"],
  ),
  annotations: {
    title: "Remove a folder from an agent's home",
    ...DESTRUCTIVE,
  },
  purpose: "session",
  // The directory read, the remove.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const path = str(a, "path");
    if (path === undefined || path === "")
      return badArguments("path is required: a folder inside the agent's own");
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const { job } = await ctx.call("auth", (token) =>
      SessionClient.removeFolder(
        at(ctx, token),
        { accountId: report.id },
        { path },
      ),
    );
    return toolResult(
      false,
      { agent: report.login, path, job },
      "Asked: its runner removes it, and you and the agent hear how it went, and how much it freed.",
    );
  },
};

/** set_grant's `change`: what to add to or take from the grant an agent has now. */
interface GrantChange {
  readonly addPermissions: Readonly<Record<string, "read" | "write">>;
  readonly removePermissions: readonly string[];
  readonly addRepositories: readonly string[];
  readonly removeRepositories: readonly string[];
  readonly makeRepositories: boolean | undefined;
}

const CHANGE_FIELDS = [
  "add_permissions",
  "remove_permissions",
  "add_repositories",
  "remove_repositories",
  "make_repositories",
];

/** A list of strings, or [] when left out; a message for anything else. */
function stringsOf(v: unknown, name: string): readonly string[] | string {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((s): s is string => typeof s === "string"))
    return "change." + name + " is a list of strings";
  return v;
}

/** set_grant's `change`, or a message saying what's wrong with it. */
function parseChange(v: unknown): GrantChange | string {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return "change is {add_permissions, remove_permissions, add_repositories, remove_repositories, make_repositories}";
  const b: Record<string, unknown> = Object.fromEntries(Object.entries(v));
  const unknownField = Object.keys(b).find((k) => !CHANGE_FIELDS.includes(k));
  if (unknownField !== undefined)
    return (
      "change." +
      unknownField +
      " isn't a field here: " +
      CHANGE_FIELDS.join(", ") +
      " are"
    );
  const add: unknown = b["add_permissions"] ?? {};
  if (typeof add !== "object" || add === null || Array.isArray(add))
    return 'change.add_permissions is {"contents": "write", …}';
  const addPermissions: Record<string, "read" | "write"> = {};
  const levels: [string, unknown][] = Object.entries(add);
  for (const [k, level] of levels) {
    if (level !== "read" && level !== "write")
      return "change.add_permissions." + k + " is read or write";
    addPermissions[k] = level;
  }
  const removePermissions = stringsOf(
    b["remove_permissions"],
    "remove_permissions",
  );
  const addRepositories = stringsOf(b["add_repositories"], "add_repositories");
  const removeRepositories = stringsOf(
    b["remove_repositories"],
    "remove_repositories",
  );
  if (typeof removePermissions === "string") return removePermissions;
  if (typeof addRepositories === "string") return addRepositories;
  if (typeof removeRepositories === "string") return removeRepositories;
  const make = b["make_repositories"];
  if (make !== undefined && typeof make !== "boolean")
    return "change.make_repositories is true or false";
  return {
    addPermissions,
    removePermissions,
    addRepositories,
    removeRepositories,
    makeRepositories: make,
  };
}

/**
 * `change` applied to the grant held now (`held`, auth's, repositories by id), with the ids of the
 * repositories it names: the grant to set at the version read, or a message why it can't be.
 */
function applyChange(
  held: Agents.Grant | null,
  change: GrantChange,
  added: readonly number[],
  removed: readonly number[],
): Agents.Grant | string {
  if (held === null)
    return "it has no grant, so its reach is its roles': give a whole grant to limit it";
  const scopes: Record<string, "read" | "write"> = { ...held.scopes };
  for (const [k, level] of Object.entries(change.addPermissions))
    if (scopes[k] !== "write") scopes[k] = level;
  for (const k of change.removePermissions) delete scopes[k];
  const had = held.repos;
  if (had === "all" && removed.length > 0)
    return "it reaches every repository: give a whole grant to name the ones it keeps";
  const repos: readonly number[] | "all" =
    had === "all"
      ? "all"
      : [
          ...had.filter((id) => !removed.includes(id)),
          ...added.filter((id) => !had.includes(id)),
        ];
  return {
    ...held,
    scopes,
    repos,
    makesRepos: change.makeRepositories ?? held.makesRepos,
  };
}

const reassign: Tool = {
  name: "reassign",
  title: "Hand a report to another",
  description:
    "Hand one of your reports to another of your reports: from then on it answers to `to`, which may fund, steer and stop it, and its budget goes with it: what's left of its own stays its own, and without one it spends from `to`'s from then on. `to` reads its messages and transcripts from then on, not the ones before. Only your own direct reports, both of them; deeper down, hand it on in steps. When you retire, your reports pass up to whoever answers for you; a suspension leaves them with you.",
  inputSchema: object(
    {
      agent: {
        type: "string",
        description:
          "The report to hand on: its login (an owned agent's in full, `owner/name`), one you made.",
      },
      to: {
        type: "string",
        description:
          "The report it answers to from now on: its login, another you made.",
      },
    },
    ["agent", "to"],
  ),
  annotations: { title: "Hand a report to another", ...DESTRUCTIVE },
  purpose: "agents",
  // The directory read for both, the caller's own Account's reassign (its move runs in auth's saga).
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const pair = await reportPairOf(ctx, a);
    if (!("length" in pair)) return pair;
    const [report, to] = pair;
    // The caller's own Account decides: both its own agents, `to` live.
    // A repeat while it moves answers the same.
    await ctx.call("auth", (token) =>
      AgentsClient.reassignAgent(
        at(ctx, token),
        { accountId: ctx.principal.id },
        report.id,
        { to: to.id },
      ),
    );
    return toolResult(
      false,
      { agent: report.login, to: to.login },
      report.login +
        " answers to " +
        to.login +
        " now, its budget with it; it moves over in a moment.",
    );
  },
};

const adopt: Tool = {
  name: "adopt",
  title: "Take an agent as your report",
  description:
    "Take one of your owner's agents as your own report: from then on it answers to you, its chain is yours, you may fund, steer, stop and set it, and you read its messages from then on, and the transcripts of conversations it starts afresh from then on, not the ones before (`renew_agent` starts one). Whoever it answered to is told. You need `agents: write`; never one above you. Its grant stays as it is, except that a grant a person chose for you, if any, holds it too. Its budget stays with whoever allotted it. Taking one you already have changes nothing.",
  inputSchema: object(
    {
      agent: {
        type: "string",
        description:
          "The agent to take: its login (an owned agent's in full, `owner/name`).",
      },
    },
    ["agent"],
  ),
  annotations: { title: "Take an agent as your report", ...WRITE_ONCE },
  purpose: "agents",
  // The directory read, its Account's PUT /creator.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    // Its Account decides: the caller an agent of its owner with agents: write, not under it.
    const adopted = await ctx.call("auth", (token) =>
      AgentsClient.setCreator(
        at(ctx, token),
        { accountId: report.id },
        { creatorId: ctx.principal.id },
      ),
    );
    return toolResult(
      false,
      {
        agent: report.login,
        creator: ctx.principal.login,
        chain_length: adopted.chain.length,
      },
      report.login +
        " answers to you now. You read its messages from now on, and the transcripts of conversations it starts afresh from now on, not the ones before: `renew_agent` starts one. Whoever it answered to is told.",
    );
  },
};

const setGrant: Tool = {
  name: "set_grant",
  title: "Set an agent's grant",
  description:
    "Set what an agent may do, wider or narrower: the whole grant it has from now on (`grant`), or a change to the one it has (`change`: add or remove permissions and repositories, or `make_repositories`), applied to it as you read it now, so nothing else in it needs saying again. You may set one below you, or with `agents: write` any of its owner's agents not above you, narrower or wider than your own: grants don't nest. Only a person's choice holds: what you add must lie within the grant a person chose for it, and the one a person chose for you, if any. A grant a person sets is their choice, and what the agent made keeps within it; one an agent sets leaves what it made as it is. Give `version` from `agent` to be sure nobody changed it since you looked; left out, it's the one it has now.",
  inputSchema: object(
    {
      agent: AGENT,
      grant: {
        ...GRANT,
        description:
          'Its whole grant from now on: `{"permissions": {"contents": "write", …}, "repositories": ["owner/name", …] | "all", "refs"?, "paths"?, "expires_at"?, "make_repositories"?, "models"?, "max_effort"?}`. Its budget is `fund`\'s and `set_budget`\'s.',
      },
      change: {
        type: "object",
        description:
          'In place of `grant`, a change to the one it has: `{"add_permissions": {"issues": "write"}, "remove_permissions": ["pull_requests"], "add_repositories": ["owner/name"], "remove_repositories": [...], "make_repositories": true}`, any of them. Applied to its grant as read just now, at that version: if it changes meanwhile, nothing is set and you\'re told to ask again.',
      },
      version: {
        type: "integer",
        minimum: 0,
        description:
          "The grant's version you read; refused once it has changed. Default: the one it has now.",
      },
    },
    ["agent"],
  ),
  annotations: { title: "Set an agent's grant", ...WRITE_ONCE },
  purpose: "agents",
  otherPurposes: ["reads"],
  // The directory read, its grant's version, its repositories' read, the change.
  bound: 4,
  write: true,
  async handler(a, ctx) {
    if ((a.grant === undefined) === (a.change === undefined))
      return badArguments(
        "give grant (the whole grant) or change (to the one it has), one of them",
      );
    if (a.change !== undefined) return await changeGrant(a, ctx);
    let asked: GrantBody | null;
    try {
      asked = parseGrant(a.grant, Date.now());
    } catch (error) {
      if (error instanceof HttpError) return badArguments(error.message);
      throw error;
    }
    if (asked === null) return badArguments("grant is required");
    if (asked.budget !== null)
      return badArguments(
        "grant.budget_usd isn't set here: use fund or set_budget",
      );
    const given = a.version;
    if (
      given !== undefined &&
      (typeof given !== "number" || !Number.isInteger(given) || given < 0)
    )
      return badArguments("version is the grant's version you read");
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const version =
      given ??
      (
        await ctx.call("auth", (token) =>
          AgentsClient.getGrant(at(ctx, token), { accountId: report.id }),
        )
      ).version;
    const view = await withGrant(
      asked,
      (names) =>
        ctx.call(
          "repo",
          (token) =>
            ReadsClient.readable(
              { RepoService: ctx.bindings.RepoService, token },
              { names },
            ),
          "reads",
        ),
      ({ grant }) =>
        ctx.call("auth", (token) =>
          AgentsClient.setGrant(
            at(ctx, token),
            { accountId: report.id },
            { grant, version },
          ),
        ),
    );
    return toolResult(
      false,
      {
        agent: report.login,
        version: view.version,
        permissions: asked.permissions,
        repositories: asked.repositories,
      },
      view.version === version
        ? report.login + " already has that grant."
        : "Set " +
            report.login +
            "'s grant (version " +
            String(view.version) +
            ").",
    );
  },
};

/**
 * set_grant with `change`: its grant read now (1), the repositories the change names (1, when it
 * names any), and the grant set at the version read (1), so a change made meanwhile is refused (409)
 * and never overwritten.
 */
async function changeGrant(
  a: Readonly<Record<string, unknown>>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const change = parseChange(a.change);
  if (typeof change === "string") return badArguments(change);
  const given = a.version;
  if (
    given !== undefined &&
    (typeof given !== "number" || !Number.isInteger(given) || given < 0)
  )
    return badArguments("version is the grant's version you read");
  const report = await reportOf(ctx, a);
  if (!isReport(report)) return report;
  const read = await ctx.call("auth", (token) =>
    AgentsClient.getGrant(at(ctx, token), { accountId: report.id }),
  );
  if (given !== undefined && given !== read.version)
    return badArguments(
      "its grant changed since you read it (version " +
        String(read.version) +
        " now, not " +
        String(given) +
        "): read it again",
    );
  const names = [...change.addRepositories, ...change.removeRepositories];
  const ids =
    names.length === 0
      ? []
      : await idsOf(names, (asked) =>
          ctx.call(
            "repo",
            (token) =>
              ReadsClient.readable(
                { RepoService: ctx.bindings.RepoService, token },
                { names: asked },
              ),
            "reads",
          ),
        );
  const next = applyChange(
    read.grant,
    change,
    ids.slice(0, change.addRepositories.length),
    ids.slice(change.addRepositories.length),
  );
  if (typeof next === "string") return badArguments(next);
  let view: Agents.GrantView;
  try {
    view = await ctx.call("auth", (token) =>
      AgentsClient.setGrant(
        at(ctx, token),
        { accountId: report.id },
        { grant: next, version: read.version },
      ),
    );
  } catch (error) {
    // auth names repositories by id: the names the change gave go back in their place.
    if (!(error instanceof HttpError) || error.status !== 403) throw error;
    throw new HttpError({
      status: error.status,
      type: error.type,
      message: error.message.replace(/\b(\d+)\b/g, (said, id: string) => {
        const name = names[ids.indexOf(Number(id))];
        return name === undefined ? said : name;
      }),
    });
  }
  return toolResult(
    false,
    {
      agent: report.login,
      version: view.version,
      permissions: next.scopes,
      repositories: next.repos === "all" ? "all" : next.repos.length,
      make_repositories: next.makesRepos,
      models: next.models ?? null,
      max_effort: next.effort ?? null,
    },
    view.version === read.version
      ? report.login + " already has that grant."
      : "Changed " +
          report.login +
          "'s grant (version " +
          String(view.version) +
          ").",
  );
}

const retireAgent: Tool = {
  name: "retire_agent",
  title: "Retire an agent",
  description:
    "End a report for good: its tokens end at once, what it held moves up to you, and the agents it made become yours. It can't be restored. A session a runner is running is stopped, and its unpushed work kept on an ended branch.",
  inputSchema: object({ agent: AGENT }, ["agent"]),
  annotations: { title: "Retire an agent", ...DESTRUCTIVE },
  purpose: "agents",
  // The directory read, the Account's POST /retire (its own fan-out runs in auth's saga).
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    // The Account decides who may (its owner, its chain, an organization's owner, an
    // administrator); a repeat is a no-op there, so this answers the same twice.
    await ctx.call("auth", (token) =>
      AgentsClient.retireAgent(
        at(ctx, token),
        { accountId: report.id },
        { reason: null },
      ),
    );
    return toolResult(
      false,
      { agent: report.login, retired: true },
      "Retired " +
        report.login +
        ": what it held moves to you, a page at a time.",
    );
  },
};

const renewAgent: Tool = {
  name: "renew_agent",
  title: "Renew an agent",
  description:
    "A fresh session for a report, in the same folder on the same runner, replacing its live one: a clean context with the work in place. Its goal and role carry over unless you give them; its role's guide is read again, as the program has it now.",
  inputSchema: object(
    {
      agent: AGENT,
      goal: GOAL,
      message: MESSAGE,
      role: ROLE,
      program: PROGRAM,
      repos: REPOS,
      model: MODEL,
      effort: EFFORT,
    },
    ["agent"],
  ),
  annotations: { title: "Renew an agent", ...WRITE_ONCE },
  purpose: "session",
  // The directory read, the renew.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const goal = goalOf(a);
    if (typeof goal === "string") return badArguments(goal);
    const message = messageOf(a);
    if (typeof message === "object") return badArguments(message.bad);
    const role = roleOf(a, goal);
    if (typeof role === "string") return badArguments(role);
    const repos = Session.parseRepos(a.repos);
    if (typeof repos === "string") return badArguments(repos);
    const runsOn = runsOnOf(a);
    if (typeof runsOn === "string") return badArguments(runsOn);
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const renewed = await ctx.call("auth", (token) =>
      SessionClient.startSession(
        at(ctx, token),
        { accountId: report.id },
        {
          runner: null,
          goal: goal ?? null,
          message: message ?? null,
          role,
          repos,
          fresh: true,
          resume: false,
          ...runsOn,
        },
      ),
    );
    return toolResult(
      false,
      {
        agent: report.login,
        session: renewed.id,
        state: renewed.state,
        renews: renewed.renews,
        pending: renewed.pending,
      },
      "Renewed " +
        report.login +
        ". " +
        startingWords(report.login, renewed.runner, renewed.pending),
    );
  },
};

// ---- transcript ----

/** Bytes one transcript read asks for: JSON-escaped, a page stays within a tool result. */
const TRANSCRIPT_BYTES = 40_000;

const transcript: Tool = {
  name: "transcript",
  title: "A report's transcript",
  description:
    "Read a report's session transcript (its harness's log: one JSON object a line), a page from byte `offset`. Default: its newest session, from the start. Read on from `next` while it isn't null; on a live session, ask again from `next` later to follow it. With `save: true`, nothing of it comes back here: you get a shell command that saves the whole transcript, byte for byte, to a file in your workspace (it waits while githost puts it together whole). The command signs in as you (`$GITHOST_TOKEN`, or else git's credential for githost), and githost checks you may read it as it's downloaded: there's no link that opens it to anyone else.",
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
      save: {
        type: "boolean",
        description:
          "Save the whole transcript to a file instead: answers the command to run, never the transcript itself.",
      },
    },
    ["agent"],
  ),
  annotations: { title: "A report's transcript", ...READ },
  purpose: "session",
  // The directory read, the newest session when none is named, the page.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const named = str(a, "session");
    if (
      a.session !== undefined &&
      (named === undefined || !SESSION_ID.test(named))
    )
      return badArguments("session is a session's id");
    const offset = a.offset ?? 0;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0)
      return badArguments("offset is a byte, 0 or more");
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    let session = named;
    if (session === undefined) {
      const list = await ctx.call("auth", (token) =>
        SessionClient.listSessions(
          at(ctx, token),
          { accountId: report.id },
          { before: null, limit: 1 },
        ),
      );
      session = list.sessions[0]?.id;
      if (session === undefined)
        return toolResult(
          true,
          { error: "no sessions" },
          "transcript: " + report.login + " has had no session",
        );
    }
    const id = session;
    if (a.save === true) {
      // No link or key: the download is the caller's own request, checked as it's made
      // (requirements.md, "Every mechanism": a transcript is its agent's, its owner's and its
      // chain's only, so a pasted URL reads nothing and losing access ends it at once).
      const url =
        ctx.links +
        "/api/v3/users/" +
        report.login +
        "/sessions/" +
        id +
        "/transcript.jsonl";
      const file = id + ".jsonl";
      // The caller's token never appears here: GITHOST_TOKEN when it's set, else git's credential
      // for githost (a githostd session's helper, which hands out the session's own token).
      const credential =
        "t=${GITHOST_TOKEN:-$(printf 'url=" +
        ctx.links +
        "\\n\\n' | git credential fill 2>/dev/null | sed -n 's/^password=//p')}; ";
      return toolResult(
        false,
        {
          agent: report.login,
          session: id,
          url,
          file,
          // 202 while it's put together whole: asked again every 3 s, for 3 minutes at most.
          command:
            credential +
            // On curl's stdin: its arguments are any process's on that machine to read.
            `for i in $(seq 60); do c=$(printf 'header = "Authorization: Bearer %s"' "$t" | curl -sS -K - -o ` +
            file +
            " -w '%{http_code}' '" +
            url +
            '\'); [ "$c" = 200 ] && break; [ "$c" = 202 ] || { echo "HTTP $c"; break; }; sleep 3; done',
        },
        "Run `command` to save " +
          report.login +
          "'s transcript of session " +
          id +
          " to " +
          file +
          ", downloaded as you.",
      );
    }
    const page = await ctx.call("auth", (token) =>
      SessionClient.getTranscript(
        at(ctx, token),
        { accountId: report.id },
        id,
        // A page a result holds (MAX_TEXT 90,000 characters, escaping counted): as main's 40,000.
        { from: offset, limit: TRANSCRIPT_BYTES },
      ),
    );
    return toolResult(false, {
      agent: report.login,
      session: id,
      offset: page.from,
      next: page.next,
      complete: page.final && page.next === null,
      text: page.text,
    });
  },
};

// ---- budget, fund ----

/** A ledger row as a supervisor reads it: USD, and who acted. */
function ledgerView(e: Budget.Line, named: Named): Record<string, unknown> {
  const usd = (n: number) => n / 1_000_000;
  const before = e.before;
  return {
    id: e.id,
    at: iso(e.at),
    kind: e.kind,
    amount_usd: usd(e.amount),
    by: loginOf(named, e.by),
    ...(e.other === null ? {} : { with: loginOf(named, e.other) }),
    ...(e.session === null ? {} : { session: e.session }),
    ...(e.kind === "spend"
      ? {
          uncached_input_tokens: e.uncached,
          cached_input_tokens: e.cached,
          output_tokens: e.output,
        }
      : {}),
    // A set says what it moved the budget from.
    ...(e.kind === "set" && before !== null
      ? { from_usd: before.budget === null ? null : usd(before.budget) }
      : {}),
    // What came back is amount_usd.
    ...(e.kind === "returned" && before !== null
      ? { spent_usd: usd(e.spent - before.spent) }
      : {}),
  };
}

const budget: Tool = {
  name: "budget",
  title: "A budget and its ledger",
  description:
    "An agent's budget (yours, or a report's): what it may spend in US dollars at list prices, what it and the agents without a budget of their own below it have spent, what it handed down to agents with one, and what's left (`headroom_usd`); with its ledger, newest first. A `spend` is what an agent spent in one session on one day, with its tokens: `with` names it when it's another agent spending from this budget. A `set` says what it moved the budget from (`from_usd`); `returned` is what came back from an agent this one gave it to, with what that one spent (`spent_usd`). `budget_usd` is null for an agent with no budget of its own: it spends from `spends_from`'s.",
  inputSchema: object(
    {
      agent: AGENT,
      before: {
        type: "integer",
        minimum: 1,
        description: "Older ledger rows: a page's `next`.",
      },
    },
    ["agent"],
  ),
  annotations: { title: "A budget and its ledger", ...READ },
  purpose: "budget",
  // The directory read, the budget, the ledger's people.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const before = a.before ?? null;
    if (
      before !== null &&
      (typeof before !== "number" || !Number.isInteger(before) || before < 1)
    )
      return badArguments("before is a page's `next`");
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const view = await ctx.call("auth", (token) =>
      BudgetClient.getBudget(
        at(ctx, token),
        { accountId: report.id },
        { before, limit: LEDGER_PAGE },
      ),
    );
    const named = await namedByIds(ctx.directory, [
      view.spendsFrom,
      ...view.ledger.flatMap((e) => [
        ...(e.by === null ? [] : [e.by]),
        ...(e.other === null ? [] : [e.other]),
      ]),
    ]);
    return toolResult(false, {
      agent: report.login,
      ...budgetView(view.state),
      spends_from: loginOf(named, view.spendsFrom),
      ledger: view.ledger.map((e) => ledgerView(e, named)),
      next: view.next,
    });
  },
};

const fund: Tool = {
  name: "fund",
  title: "Fund an agent",
  description:
    "Give a report more budget, in US dollars at list prices: out of the budget you spend from (an agent funds the agents it made and, with agents: write on an organization, any of its agents not above it; what's left of your part comes back when it's lowered or retires). One with no budget of its own gets one: from then on it spends from that. One that had spent its budget goes on where it stopped, with its memory: its session is told.",
  inputSchema: object(
    {
      agent: AGENT,
      amount_usd: {
        type: "number",
        exclusiveMinimum: 0,
        description: "US dollars to add.",
      },
      key: {
        type: "string",
        minLength: 1,
        maxLength: 255,
        description:
          "Any text naming this funding, so asking again (after a timeout, say) adds it once: the same key and amount for the same agent answers what the first did. Optional.",
      },
    },
    ["agent", "amount_usd"],
  ),
  annotations: { title: "Fund an agent", ...WRITE_ONCE },
  purpose: "budget",
  // The directory read, the fund.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const usd = a.amount_usd;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0)
      return badArguments("amount_usd is a positive number");
    const amount = micro(usd);
    if (amount < 1) return badArguments("amount_usd is too small to add");
    const key = a.key;
    if (
      key !== undefined &&
      (typeof key !== "string" || !Budget.IDEMPOTENCY_KEY.test(key))
    )
      return badArguments("key is 1 to 255 printable ASCII characters");
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const funded = await ctx.call("auth", (token) =>
      BudgetClient.fundBy(
        at(ctx, token),
        ctx.principal,
        { accountId: report.id },
        amount,
        undefined,
        key,
      ),
    );
    const view = budgetView(funded.state);
    const headroom = view.headroom_usd;
    return toolResult(
      false,
      {
        agent: report.login,
        ...view,
        resumed: funded.resumed,
        ...(funded.replayed === true ? { already: true } : {}),
      },
      (funded.replayed === true
        ? "Already funded under that key, nothing added: "
        : "Funded ") +
        report.login +
        (typeof headroom === "number"
          ? ": " + down(headroom) + " to spend"
          : "") +
        (funded.resumed ? "; it goes on." : "."),
    );
  },
};

const setBudget: Tool = {
  name: "set_budget",
  title: "Set an agent's budget",
  description:
    "Set a report's budget to a number of US dollars at list prices, up or down, while it works. Give `was_usd`, its budget_usd as you last read it (null when it had none): if it changed since, nothing is set and you get it as it stands. Never below what it has spent and handed on: asked for less, it's set to that, and it stops, as running out does. Lowered, it takes what people gave first, then other agents' parts, newest first, then its maker's, and each goes back to whoever gave it. It hears who set it and what it has left. An agent lowers the agents it made, never below what people gave them, and raises them out of its own budget; with agents: write on an organization, it lowers one it funded by its own part alone.",
  inputSchema: object(
    {
      agent: AGENT,
      budget_usd: {
        type: "number",
        minimum: 0,
        description: "US dollars it may spend in all.",
      },
      was_usd: {
        type: ["number", "null"],
        minimum: 0,
        description:
          "Its budget_usd as you last read it; null when it had none.",
      },
    },
    ["agent", "budget_usd", "was_usd"],
  ),
  annotations: { title: "Set an agent's budget", ...WRITE_ONCE },
  purpose: "budget",
  // The directory read, the set (or a maker's allotment).
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const usd = a.budget_usd;
    const wasUsd = a.was_usd;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0)
      return badArguments("budget_usd is a number, 0 or more");
    if (
      wasUsd !== null &&
      (typeof wasUsd !== "number" || !Number.isFinite(wasUsd) || wasUsd < 0)
    )
      return badArguments(
        "was_usd is its budget_usd as you last read it, or null when it had none",
      );
    const amount = micro(usd);
    const was = wasUsd === null ? null : micro(wasUsd);
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    // An agent raising one it made hands the difference down out of its own budget.
    if (ctx.principal.kind === "agent" && was !== null && amount > was) {
      const funded = await ctx.call("auth", (token) =>
        BudgetClient.fundBy(
          at(ctx, token),
          ctx.principal,
          { accountId: report.id },
          amount - was,
          was,
        ),
      );
      const view = budgetView(funded.state);
      return toolResult(
        false,
        { agent: report.login, set: true, ...view, resumed: funded.resumed },
        "Set " + report.login + "'s budget to " + asSet(amount / 1e6) + ".",
      );
    }
    const answer = await ctx.call("auth", (token) =>
      BudgetClient.setBudget(
        at(ctx, token),
        { accountId: report.id },
        {
          budget: amount,
          was,
        },
      ),
    );
    const view = budgetView(answer.state);
    const now = (answer.state.budget ?? 0) / 1e6;
    if (!answer.set)
      return toolResult(
        true,
        { agent: report.login, set: false, ...view },
        report.login +
          "'s budget changed since you read it, so nothing was set. It's " +
          asSet(now) +
          " now: set it again from that.",
      );
    const headroom = view.headroom_usd;
    return toolResult(
      false,
      {
        agent: report.login,
        set: true,
        ...view,
        floor: answer.floor,
        back_usd: answer.back / 1e6,
        resumed: answer.resumed,
      },
      "Set " +
        report.login +
        "'s budget to " +
        asSet(now) +
        (answer.floor
          ? ", what it had already spent and handed on, so it stops until it's raised"
          : typeof headroom === "number"
            ? ": " + down(headroom) + " left"
            : "") +
        (answer.back > 0
          ? "; " +
            asSet(answer.back / 1e6) +
            " goes back to the agent that made it"
          : "") +
        (answer.resumed ? "; it goes on." : "."),
    );
  },
};

export {
  applyChange,
  parseChange,
  ORG,
  treeOf,
  agent,
  agents,
  budget,
  fund,
  setBudget,
  renewAgent,
  reassign,
  adopt,
  retireAgent,
  setGoal,
  setGrant,
  startAgent,
  removeFolder,
  cancelSession,
  suspendAgent,
  unsuspendAgent,
  transcript,
};
