// `timeline`: what the agents below the caller said (statuses), were told and told others
// (messages, whole), pushed and had done to them (acts), one list newest first (S(mcp, timeline)). A supervisor follows its
// work here: the agents it made and those below them, as `agents` shows them, or one agent's.
//
// Who reads is decided twice, by what already decides it: auth's tree answers only at or below the
// caller (a person: all of theirs), and the agents' home Tenant reads each agent named as that
// agent's own timeline (tenant/timeline/timeline-ops.ts). Pushes are the agent's acts wherever it
// acted, so those in repositories the caller doesn't read are left out, as REST's timeline does.
//
// Fixed calls whatever the tree's size: the directory for `agent` or `under` (1), the tree (1, not
// for one agent), the timeline over at most Timeline.MAX_AGENTS of it (1), the names (1), and the
// pushes' repositories (1, only when the page has pushes). A tree past MAX_AGENTS is read that many
// at a time, in the tree's order: `more_agents` is where the next ones start.
import * as AgentsClient from "@githost/auth/agents-client";
import { agentsByLogins, namedByIds } from "@githost/directory/read";
import { readable } from "@githost/repo/reads";
import * as TenantClient from "@githost/repo/tenant";
import type { Timeline } from "@githost/repo/tenant";
import { iso, loginOf } from "./collab-kit.ts";
import { ORG, treeOf } from "./supervisor-tools.ts";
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

const { Status } = TenantClient;

/** A page's events by default: each message is whole, so a smaller page reads more of each. */
const PAGE = 30;
/** How deep the tree is read at most (auth's MAX_TREE_DEPTH). */
const DEPTH_MAX = 8;
/** The agents one read covers (the home's Timeline.MAX_AGENTS). */
const AGENTS_AT_ONCE = 100;
const KINDS: readonly Timeline.Kind[] = ["message", "status", "push", "act"];
/** A login: bare, or an owned agent's `owner/name`. */
const LOGIN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,98}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,98})?$/;

const tenant = (ctx: ToolContext, token: string) => ({
  TenantDomain: ctx.bindings.TenantDomain,
  token,
});

/** The owner whose agents a bare name means: the caller's own, or an agent's person owner. */
function ownerLogin(ctx: ToolContext): string {
  const login = ctx.principal.login;
  const slash = login.indexOf("/");
  return slash < 0 ? login : login.slice(0, slash);
}

/** An agent named by login (1 directory read): its id and home, or the refusal. */
async function agentOf(
  ctx: ToolContext,
  field: string,
  given: string,
): Promise<{ readonly id: number; readonly home: number } | ToolResult> {
  if (!LOGIN.test(given)) return badArguments(field + " is an agent's login");
  const login = given.includes("/") ? given : ownerLogin(ctx) + "/" + given;
  const found = (await agentsByLogins(ctx.directory, [login])).get(
    login.toLowerCase(),
  );
  if (found === undefined)
    return badArguments("no agent " + login + " you can see");
  return { id: found.id, home: found.ownerId };
}

const isRefusal = (x: object): x is ToolResult => "content" in x;

/** `kinds`: every kind when absent, or the message why it isn't a list of them. */
function kindsOf(a: ToolArgs): readonly Timeline.Kind[] | string {
  const k = a.kinds;
  if (k === undefined) return [];
  if (!Array.isArray(k)) return "kinds is a list of " + KINDS.join(", ");
  const known = k.filter((x): x is Timeline.Kind => KINDS.some((t) => t === x));
  return known.length === k.length
    ? known
    : "kinds is a list of " + KINDS.join(", ");
}

/** Whose timeline: the agents read, at which home, and where the tree goes on (null: it doesn't). */
interface Whose {
  readonly home: number;
  /** One agent's alone, as `agent` asked. */
  readonly one: boolean;
  readonly ids: readonly number[];
  readonly moreAgents: string | null;
}

/** One agent's, or the tree's below `under` (the caller by default): 1 or 2 calls. */
async function whoseOf(
  ctx: ToolContext,
  a: ToolArgs,
): Promise<Whose | ToolResult> {
  const one = str(a, "agent");
  const under = str(a, "under");
  if (one !== undefined) {
    if (
      under !== undefined ||
      a.org !== undefined ||
      a.depth !== undefined ||
      a.agents_after !== undefined
    )
      return badArguments(
        "agent reads one agent's: without org, under, depth or agents_after",
      );
    const found = await agentOf(ctx, "agent", one);
    if (isRefusal(found)) return found;
    return { home: found.home, one: true, ids: [found.id], moreAgents: null };
  }
  const depth = int(a, "depth", 1, DEPTH_MAX);
  if (typeof depth === "string") return badArguments(depth);
  const where = await treeOf(ctx, str(a, "org"), under);
  if (!("home" in where)) return where;
  const { home } = where;
  const tree = await ctx.call(
    "auth",
    (token) =>
      AgentsClient.agentTree(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: home },
        {
          under: where.under,
          // Null is auth's default, TREE_DEPTH (agents-ops.ts), which the description says: 4.
          depth: depth ?? null,
          after: str(a, "agents_after") ?? null,
          limit: AGENTS_AT_ONCE,
        },
      ),
    "agents",
  );
  return {
    home,
    one: false,
    ids: tree.agents.map((g) => g.key.accountId),
    moreAgents: tree.next,
  };
}

const typeOf = (kind: Timeline.AccountKind): "User" | "Bot" =>
  kind === "agent" ? "Bot" : "User";

const timeline: Tool = {
  name: "timeline",
  title: "What your agents said and did",
  description:
    "What the agents below you said they were on (statuses), were told and told others (messages, whole), pushed, and what was done to them (acts: made, its grant or goal set, stopped, funded, moved to another creator, each with `what`, `by`, `why`, `before` and `after`), one list newest first: those you made and those below them, to `depth` (a person: all of yours, from the top; `org`: an organization's, if you're one of its owners; a member who isn't sees its agents in `agents` but none of their events here). Read it to follow your agents' work, or to see why one did what it did. `agent` reads one agent's alone; `under` starts below another agent below you. `kinds` narrows it; `told` set to `steering` keeps only the messages that steer an agent (from a person or its chain), each with when it heard it (`read_at`, `read_in`), and with `agent` says how many it hasn't heard yet. `next` continues, as `before`. A tree of more than 100 agents is read 100 at a time, in `agents`' order: `more_agents` is the next 100's `agents_after`. Pushes to repositories you can't read are left out.",
  inputSchema: object(
    {
      org: ORG,
      agent: {
        type: "string",
        description: "One agent's login (owner/name, or its name alone).",
      },
      under: {
        type: "string",
        description:
          "Start below this agent (a login, yours or below you) instead of you.",
      },
      depth: {
        type: "integer",
        minimum: 1,
        maximum: DEPTH_MAX,
        description: "How many levels down. Default 4.",
      },
      kinds: {
        type: "array",
        items: { enum: [...KINDS] },
        description: "Only these: message, status, push, act. Default: all.",
      },
      told: {
        enum: ["steering"],
        description:
          "Only the messages that steer the agent: received from a person or an agent above it in its chain.",
      },
      before: {
        type: "string",
        description: "Continue before this place (a page's `next`).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Events in a page. Default 30.",
      },
      agents_after: {
        type: "string",
        description:
          "The next agents of a tree past 100 (a page's `more_agents`).",
      },
    },
    [],
  ),
  annotations: { title: "What your agents said and did", ...READ },
  purpose: "timeline",
  otherPurposes: ["agents", "reads"],
  // The directory for `agent` or `under`, the tree, the timeline, the names, the pushes' repositories.
  bound: 5,
  write: false,
  async handler(a, ctx) {
    const kinds = kindsOf(a);
    if (typeof kinds === "string") return badArguments(kinds);
    const limit = int(a, "limit", 1, 100);
    if (typeof limit === "string") return badArguments(limit);
    const told = str(a, "told");
    if (told !== undefined && told !== "steering")
      return badArguments('told is "steering", or not given');
    const whose = await whoseOf(ctx, a);
    if (isRefusal(whose)) return whose;
    if (whose.ids.length === 0)
      return toolResult(false, {
        events: [],
        next: null,
        more_agents: whose.moreAgents,
      });
    const page = await ctx.call("repo", (token) =>
      TenantClient.agentTimeline(
        tenant(ctx, token),
        { tenantId: whose.home },
        {
          ...(whose.one
            ? { accountId: whose.ids[0] ?? 0 }
            : { agentIds: whose.ids }),
          with: null,
          kinds,
          steering: told === "steering",
          before: str(a, "before") ?? null,
          limit: limit ?? PAGE,
        },
      ),
    );
    const repoIds = [
      ...new Set(
        page.events.flatMap((e) => (e.kind === "push" ? [e.repoId] : [])),
      ),
    ];
    const repos = new Map<number, string>();
    if (repoIds.length > 0) {
      const { found } = await ctx.call(
        "repo",
        (token) =>
          readable(
            { RepoService: ctx.bindings.RepoService, token },
            { names: [], ids: repoIds },
          ),
        "reads",
      );
      for (const f of found) repos.set(f.repo.repoId, f.asked);
    }
    const named = await namedByIds(
      ctx.directory,
      page.events.flatMap((e) =>
        e.kind === "message"
          ? [e.agentId, e.fromId, e.toId]
          : e.kind === "status" && e.status.removed !== null
            ? [e.agentId, e.status.removed.by]
            : e.kind === "act" && e.by !== null
              ? [e.agentId, e.by.id]
              : [e.agentId],
      ),
    );
    const events = page.events.flatMap((e): Record<string, unknown>[] => {
      const base = {
        at: iso(e.at),
        agent: loginOf(named, e.agentId),
        kind: e.kind,
      };
      switch (e.kind) {
        case "message":
          return [
            {
              ...base,
              direction: e.direction,
              from: {
                login: loginOf(named, e.fromId),
                type: typeOf(e.fromKind),
                // A program a person sent it through: "agent-programs, for c9r" (githost#112).
                ...(e.via === null ? {} : { via: e.via }),
              },
              to: { login: loginOf(named, e.toId), type: typeOf(e.toKind) },
              text: e.text,
              ...(e.direction === "received"
                ? {
                    steering: e.steering,
                    read_at: e.heard === null ? null : iso(e.heard.at),
                    read_in: e.heard?.session ?? null,
                  }
                : {}),
            },
          ];
        case "status": {
          const s = e.status;
          return [
            {
              ...base,
              text: s.text,
              issue: s.issue === null ? null : Status.formatIssue(s.issue),
              assuming: s.assuming,
              ...(s.removed === null
                ? {}
                : {
                    removed: {
                      by: loginOf(named, s.removed.by),
                      at: iso(s.removed.at),
                    },
                  }),
            },
          ];
        }
        case "push": {
          const repo = repos.get(e.repoId);
          return repo === undefined
            ? []
            : [{ ...base, repo, ref: e.ref, before: e.before, after: e.after }];
        }
        case "act":
          return [
            {
              ...base,
              what: e.what,
              by:
                e.by === null
                  ? null
                  : {
                      login: loginOf(named, e.by.id),
                      type: e.by.kind === "agent" ? "Bot" : "User",
                    },
              ...(e.admin ? { admin: true } : {}),
              why: e.why,
              before: e.before,
              after: e.after,
              session: e.session,
            },
          ];
        default:
          // A kind newer than this tool: left out, not shown half-read.
          return [];
      }
    });
    return toolResult(false, {
      events,
      next: page.next,
      ...(whose.moreAgents === null ? {} : { more_agents: whose.moreAgents }),
      ...(page.unheard === null ? {} : { unread_steering: page.unheard }),
      pushes_since: iso(page.retainedSince),
    });
  },
};

export { timeline };
