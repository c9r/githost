// whoami (program design/mcp.md, "Sessions, budget"): who you are and what you're for, from auth's
// Account `GET /whoami`, the account, its current session and its budget in one read
// (S(mcp, profile)), with the people it names in one directory batch and a goal issue's title from
// its Repo. report_usage: the plugin's per-turn usage, onto the Account's POST /session/usage
// (S(mcp, session)). `session` follows when the Account serves GET /session (runner-server's
// port); the goal's project status line comes back with the record. An agent's whoami also says what
// it and those around it are on (around-kit.ts).
import * as AccountClient from "@githost/auth/account-client";
import type * as Account from "@githost/auth/account";
import type * as Agents from "@githost/auth/agents";
import type * as Budget from "@githost/auth/budget";
import type * as Session from "@githost/auth/session";
import {
  namedByIds,
  repoAndLogins,
  reposByIds,
  type Named,
} from "@githost/directory/read";
import { permissionsOfToken, type Principal } from "@githost/lib/claims";
import * as IssuesClient from "@githost/repo/issues-client";
import { HttpError } from "@githost/lib/http-error";
import { COLLAB_PURPOSE, collab, iso, loginOf, pageOf } from "./collab-kit.ts";
import * as SessionClient from "@githost/auth/session-client";
import {
  AROUND_NAMES,
  AROUND_PURPOSES,
  around,
  aroundView,
} from "./around-kit.ts";
import {
  READ,
  badArguments,
  object,
  toolResult,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";
import { gitIdentity } from "@githost/lib/git-identity";

/** Micro-dollars as USD. */
const usd = (micro: number): number => micro / 1_000_000;

/** A budget as an agent reads it: USD at list prices, as reported. */
function budgetView(b: Budget.State): Record<string, unknown> {
  return {
    budget_usd: b.budget === null ? null : usd(b.budget),
    spent_usd: usd(b.spent),
    allotted_usd: usd(b.allotted),
    headroom_usd:
      b.budget === null
        ? null
        : usd(Math.max(0, b.budget - b.spent - b.allotted)),
    exhausted: b.exhaustedAt !== null,
    ...(b.unpriced.length > 0 ? { unpriced_models: b.unpriced } : {}),
  };
}

/** The ids whoami names: the chain, the owner, who started the session and set its goal. */
function namedIds(
  account: Account.Val,
  chain: readonly number[],
  session: Session.View | null,
): number[] {
  return [
    ...chain,
    ...(account.ownerId === null ? [] : [account.ownerId]),
    ...(session === null ? [] : [session.startedBy, session.goalSetBy]),
  ];
}

/** The session as an agent reads it, its goal without its title yet. */
function sessionView(s: Session.View, named: Named): Record<string, unknown> {
  return {
    id: s.id,
    state: s.state,
    started_at: iso(s.startedAt),
    started_by: loginOf(named, s.startedBy),
    brief: s.message,
    goal: s.goal,
    goal_set_at: iso(s.goalSetAt),
    goal_set_by: loginOf(named, s.goalSetBy),
    role: s.guide?.role ?? null,
  };
}

/**
 * A goal issue's title, state and page: its repository in one directory batch, the issue in one
 * Repo call. Undefined when it can't be read (gone, or not the agent's to read): the session still
 * names it.
 */
async function goalIssue(
  ctx: ToolContext,
  goal: { readonly repo: string; readonly number: number },
  purpose: string,
): Promise<Record<string, unknown> | undefined> {
  const slash = goal.repo.indexOf("/");
  if (slash <= 0) return undefined;
  // Not `resolve`: the session is what the call is about, not its goal's repository.
  const names = await repoAndLogins(
    ctx.directory,
    goal.repo.slice(0, slash),
    goal.repo.slice(slash + 1),
    [],
  );
  const { repo } = names;
  if (repo === undefined) return undefined;
  try {
    const issue = await ctx.call(
      "repo",
      (token) => IssuesClient.get(collab(ctx, token), repo.id, goal.number),
      purpose,
    );
    return {
      title: issue.title,
      state: issue.state,
      url: pageOf(ctx, { ...names, repo }, goal.number, issue.isPull),
    };
  } catch {
    // Unreadable now: the goal is still the session's, named without its title.
    return undefined;
  }
}

/**
 * What the credential this call came on may do: `full` for a session or a full-access token, which
 * reach what the account does (an agent's within its grant, which whoami doesn't read); a
 * fine-grained token's permissions (metadata read always), repositories by name ("all", or those it
 * names that still exist), refs and paths (null: any), and when it ends. Over REST the same
 * permissions come back on every answer, as `X-Githost-Token-Permissions` (docs/api/auth.md).
 */
async function credentialView(
  ctx: ToolContext,
  principal: Principal,
  grant: Agents.GrantView | null,
): Promise<Record<string, unknown>> {
  const token = principal.token;
  const limits = grant?.grant ?? null;
  // The token's and the grant's repositories, named in one directory read.
  const ids = [
    ...(token === null || token.repos === "all" ? [] : token.repos),
    ...(limits === null || limits.repos === "all" ? [] : limits.repos),
  ];
  const named = await reposByIds(ctx.directory, ids);
  const reposOf = (repos: readonly number[] | "all"): unknown =>
    repos === "all"
      ? "all"
      : repos.flatMap((id) => {
          const r = named.get(id);
          return r === undefined ? [] : [r.owner + "/" + r.name];
        });
  const own: Record<string, unknown> =
    token === null
      ? { kind: "full" }
      : {
          kind: "fine-grained",
          permissions: Object.fromEntries(permissionsOfToken(token)),
          repositories: reposOf(token.repos),
          refs: token.refs,
          paths: token.paths,
          expires_at: token.expiresAt === null ? null : iso(token.expiresAt),
        };
  if (grant === null) return own;
  // An agent: its grant bounds whatever credential it uses; null is its whole reach.
  return {
    ...own,
    grant:
      limits === null
        ? null
        : {
            permissions: limits.scopes,
            repositories: reposOf(limits.repos),
            refs: limits.refs,
            paths: limits.paths,
            expires_at:
              limits.expiresAt === null ? null : iso(limits.expiresAt),
          },
  };
}

/**
 * Which commit this githost runs, and since when: its upload's tag and time. Null where no deploy
 * tagged it. Every Worker of an instance is deployed from one commit, so mcp's is the instance's.
 */
function instanceView(
  version: { readonly tag: string; readonly timestamp: string } | undefined,
): { commit: string | null; deployed_at: string | null } {
  const tag = version?.tag ?? "";
  const at = version === undefined ? NaN : Date.parse(version.timestamp);
  return {
    commit: tag === "" ? null : tag,
    deployed_at: Number.isNaN(at) ? null : new Date(at).toISOString(),
  };
}

const whoami: Tool = {
  name: "whoami",
  title: "Who you are",
  description:
    "Who you are and what you're for: your login, git identity, owner, and chain (who made you, and who made them); what the credential you're using may do (full, or a fine-grained token's permissions, repositories, refs, paths and end); and, in a session a runner started, who started it, their first words to you (your brief), your goal with its title and state, and your budget; and which commit this githost runs (`githost`: its `commit`, and `deployed_at`, since when every Worker serves it), so you needn't guess whether a change is live. An agent also gets what it last said it was on (`status`) and the agents around it, each with what it last said: who it answers to, those beside it (made by the same account), and those it made. `send` reaches any of them. Read from the record each time, so it's current after a goal changes or a compaction.",
  inputSchema: object({}, []),
  annotations: { title: "Who you are", ...READ },
  purpose: "profile",
  otherPurposes: [COLLAB_PURPOSE, ...AROUND_PURPOSES],
  // The Account's whoami, what those around it said, what its words name and which of it the agent
  // reads, the names, a fine-grained token's repositories, and a goal issue's repository and issue.
  bound: 7 + AROUND_NAMES,
  write: false,
  async handler(_a, ctx) {
    const [me, near] = await Promise.all([
      ctx.call("auth", (token) =>
        AccountClient.whoAmI(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
        ),
      ),
      around(ctx),
    ]);
    const { account, session, budget } = me;
    const chain = ctx.principal.chain;
    const named = await namedByIds(ctx.directory, [
      ...namedIds(account, chain, session),
      ...(near === null ? [] : near.ids),
    ]);
    const who: Record<string, unknown> = {
      login: account.login,
      name: account.name,
      type: account.type,
      git: gitIdentity(account.login, account.accountId, ctx.links),
      ...(account.type === "Bot"
        ? {
            owner: loginOf(named, account.ownerId),
            chain: chain.map((id) => loginOf(named, id)),
          }
        : {}),
      credential: await credentialView(ctx, ctx.principal, me.grant),
      ...(budget === null ? {} : { budget: budgetView(budget) }),
      ...(account.type === "Bot" ? aroundView(near, named) : {}),
      githost: instanceView(ctx.bindings.VERSION),
    };
    if (session === null) return toolResult(false, { ...who, session: null });
    const view = sessionView(session, named);
    const goal = session.goal;
    if (goal !== null && "number" in goal) {
      const read = await goalIssue(ctx, goal, COLLAB_PURPOSE);
      if (read !== undefined) view.goal = { ...goal, ...read };
    }
    return toolResult(false, { ...who, session: view });
  },
};

/** The `session` purpose: the Account's GET /session for the caller's seal. */
const SESSION_PURPOSE = "session";

/**
 * The session as the plugin reads it: whole in the structured content; in the text, the guide's
 * length in place of its text, so a 64 KB guide never meets the text's cap. `agent`: whether the
 * caller is one, with a session or without, as the goal check is only for an agent.
 */
function sessionResult(
  agent: boolean,
  session: Record<string, unknown> | null,
  text: number | null,
): ToolResult {
  const brief =
    session === null || text === null
      ? { agent, session }
      : {
          agent,
          session: {
            ...session,
            guide: {
              ...(isRecord(session.guide) ? session.guide : {}),
              text:
                "(" + String(text) + " characters, in the structured content)",
            },
          },
        };
  return {
    content: [{ type: "text", text: JSON.stringify(brief) }],
    structuredContent: { agent, session },
  };
}

const session: Tool = {
  name: "session",
  title: "Your session",
  description:
    "For githost's plugin: your live session, if a runner started you: who started it, its goal (with an issue goal's title and page), the goal's first words, and its role with the guide read for it (the guide's text in the structured content). `{session: null}` when none is live.",
  inputSchema: object({}, []),
  annotations: { title: "Your session", ...READ },
  purpose: SESSION_PURPOSE,
  otherPurposes: [COLLAB_PURPOSE],
  // The Account's session, the names, and a goal issue's repository and issue.
  bound: 4,
  write: false,
  async handler(_a, ctx) {
    const agent = ctx.principal.kind === "agent";
    let s: Session.View;
    try {
      s = await ctx.call("auth", (token) =>
        SessionClient.getSession(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
        ),
      );
    } catch (error) {
      // No session at all: none is live.
      if (error instanceof HttpError && error.status === 404)
        return sessionResult(agent, null, null);
      throw error;
    }
    if (s.endedAt !== null) return sessionResult(agent, null, null);
    const named = await namedByIds(ctx.directory, [
      s.startedBy,
      s.goalSetBy,
      ...(s.guide === null ? [] : [s.guide.setBy]),
    ]);
    const view: Record<string, unknown> = {
      ...sessionView(s, named),
      goal_version: s.goalVersion,
      message: s.message,
      guide:
        s.guide === null
          ? null
          : {
              role: s.guide.role,
              program: s.guide.program,
              commit: s.guide.commit,
              cut: s.guide.cut,
              text: s.guide.text,
              set_at: iso(s.guide.setAt),
              set_by: loginOf(named, s.guide.setBy),
            },
    };
    const goal = s.goal;
    if (goal !== null && "number" in goal) {
      const read = await goalIssue(ctx, goal, COLLAB_PURPOSE);
      if (read !== undefined) view.goal = { ...goal, ...read };
    }
    return sessionResult(
      agent,
      view,
      s.guide === null ? null : s.guide.text.length,
    );
  },
};

/** A report's most turns, and one turn's most models, as the gateway took them. */
const MAX_TURNS = 20;
const MAX_MODELS = 8;

/** A session id as the Account mints them: 20 hex digits. */
const SESSION_ID = /^[0-9a-f]{20}$/;

/** A token count: 0 or more, 0 when absent; the message when it's anything else. */
function count(
  o: Readonly<Record<string, unknown>>,
  k: string,
): number | string {
  const v = o[k];
  if (v === undefined || v === null) return 0;
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : k + " is a count, 0 or more";
}

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** One model's tokens, in the Messages API's names as the plugin reports them. */
function modelOf(v: unknown): Session.TurnTokens | string {
  if (!isRecord(v)) return "each usage is an object";
  const model = v.model;
  if (typeof model !== "string" || model === "" || model.length > 100)
    return "model is the model's id";
  const input = count(v, "input_tokens");
  const output = count(v, "output_tokens");
  const cacheCreation = count(v, "cache_creation_input_tokens");
  const cacheRead = count(v, "cache_read_input_tokens");
  const cacheCreation1h = count(v, "ephemeral_1h_input_tokens");
  if (typeof input === "string") return input;
  if (typeof output === "string") return output;
  if (typeof cacheCreation === "string") return cacheCreation;
  if (typeof cacheRead === "string") return cacheRead;
  if (typeof cacheCreation1h === "string") return cacheCreation1h;
  return {
    model,
    input,
    output,
    cacheCreation,
    cacheRead,
    cacheCreation1h,
  };
}

/** One turn of a report, checked as the gateway checked it. */
function turnOf(v: unknown): Session.Turn | string {
  if (!isRecord(v)) return "each turn is an object";
  const turn = v.turn;
  if (typeof turn !== "string" || turn === "" || turn.length > 200)
    return "turn is the turn's id, at most 200 characters";
  const state = v.state;
  if (state !== "working" && state !== "idle")
    return 'state is "working" or "idle"';
  const at = typeof v.at === "string" ? Date.parse(v.at) : Number.NaN;
  if (Number.isNaN(at)) return "at is when the turn ended, ISO 8601";
  const raw = v.usage ?? [];
  // A model may come twice: for the main conversation and for its helpers.
  if (!Array.isArray(raw) || raw.length > MAX_MODELS * 2)
    return "usage is a list of at most " + String(MAX_MODELS) + " models";
  const usage: Session.TurnTokens[] = [];
  for (const u of raw) {
    const m = modelOf(u);
    if (typeof m === "string") return m;
    usage.push(m);
  }
  return { turn, state, at, usage };
}

const reportUsage: Tool = {
  name: "report_usage",
  title: "Report usage",
  description:
    "For githost's plugin: report your session's turns, each with its token sums by model and whether you're working or idle. Counted at list prices; a turn already reported counts once. The answer has the budget you spend from: `exhausted` when it's used up.",
  inputSchema: object(
    {
      session: {
        type: "string",
        description: "Your live session's id (from `whoami`).",
      },
      turns: {
        type: "array",
        maxItems: MAX_TURNS,
        items: {
          type: "object",
          properties: {
            turn: { type: "string" },
            state: { type: "string", enum: ["working", "idle"] },
            at: { type: "string" },
            usage: {
              type: "array",
              maxItems: MAX_MODELS * 2,
              items: { type: "object" },
            },
          },
          required: ["turn", "state", "at"],
        },
      },
    },
    ["session", "turns"],
  ),
  annotations: {
    title: "Report usage",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: "session",
  // The report, and the name of whoever lowered the budget lately.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const session = a.session;
    if (typeof session !== "string" || !SESSION_ID.test(session))
      return badArguments("session is your session's id (from `whoami`)");
    if (!Array.isArray(a.turns) || a.turns.length > MAX_TURNS)
      return badArguments(
        "turns is a list of at most " + String(MAX_TURNS) + " turns",
      );
    const turns: Session.Turn[] = [];
    for (const t of a.turns) {
      const turn = turnOf(t);
      if (typeof turn === "string") return badArguments(turn);
      turns.push(turn);
    }
    const recorded = await ctx.call("auth", (token) =>
      SessionClient.reportUsage(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        { session, turns },
      ),
    );
    const { lowered } = recorded;
    const budget = {
      ...budgetView(recorded.budget),
      ...(lowered === null
        ? {}
        : {
            lowered_by: loginOf(
              await namedByIds(ctx.directory, [lowered.by]),
              lowered.by,
            ),
            lowered_at: new Date(lowered.at).toISOString(),
          }),
    };
    const exhausted = recorded.budget.exhaustedAt !== null;
    const data = { exhausted, budget };
    return exhausted
      ? toolResult(
          false,
          data,
          "Your budget is used up, so githost's plugin sends nothing more to the model. Your supervisor has been told. When it funds you, you go on from here, with your memory.",
        )
      : toolResult(false, data);
  },
};

export { budgetView, reportUsage, session, whoami };
