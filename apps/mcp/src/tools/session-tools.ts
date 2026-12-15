// whoami (program design/mcp.md, "Sessions, budget"): who you are and what you're for, from auth's
// Account `GET /whoami`, the account, its current session and its budget in one read
// (S(mcp, profile)), with the people it names in one directory batch and a goal issue's title from
// its Repo. `session` and `report_usage` follow when the Account serves /session and its usage
// (runner-server's port); the goal's project status line comes back with the record.
import * as AccountClient from "@githost/auth/account-client";
import type * as Account from "@githost/auth/account";
import type * as Budget from "@githost/auth/budget";
import type * as Session from "@githost/auth/session";
import { namedByIds, type Named } from "@githost/directory/read";
import * as IssuesClient from "@githost/repo/issues-client";
import {
  collab,
  isResult,
  iso,
  loginOf,
  pageOf,
  resolve,
} from "./collab-kit.ts";
import {
  READ,
  object,
  toolResult,
  type Tool,
  type ToolContext,
} from "./tool.ts";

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

/** The commit identity githost writes for an account (`<id>+<login>@noreply.<host>`, `/` as `.`). */
function gitIdentity(
  login: string,
  id: number,
  origin: string,
): { readonly name: string; readonly email: string } {
  let host = "localhost";
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    // A malformed origin leaves the local host, as the gateway did.
  }
  return {
    name: login,
    email: String(id) + "+" + login.replace(/\//g, ".") + "@noreply." + host,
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
): Promise<Record<string, unknown> | undefined> {
  const slash = goal.repo.indexOf("/");
  if (slash <= 0) return undefined;
  const names = await resolve(
    ctx,
    goal.repo.slice(0, slash),
    goal.repo.slice(slash + 1),
    [],
  );
  if (isResult(names)) return undefined;
  try {
    const issue = await ctx.call("repo", (token) =>
      IssuesClient.get(collab(ctx, token), names.repo.id, goal.number),
    );
    return {
      title: issue.title,
      state: issue.state,
      url: pageOf(ctx, names, goal.number, issue.isPull),
    };
  } catch {
    // Unreadable now: the goal is still the session's, named without its title.
    return undefined;
  }
}

const whoami: Tool = {
  name: "whoami",
  title: "Who you are",
  description:
    "Who you are and what you're for: your login, git identity, owner, and chain (who made you, and who made them); and, in a session a runner started, who started it, their first words to you (your brief), your goal with its title and state, and your budget. Read from the record each time, so it's current after a goal changes.",
  inputSchema: object({}, []),
  annotations: { title: "Who you are", ...READ },
  purpose: "profile",
  // The Account's whoami, the names, and a goal issue's repository and issue.
  bound: 4,
  write: false,
  async handler(_a, ctx) {
    const me = await ctx.call("auth", (token) =>
      AccountClient.whoAmI(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
      ),
    );
    const { account, session, budget } = me;
    const chain = ctx.principal.chain;
    const named = await namedByIds(
      ctx.directory,
      namedIds(account, chain, session),
    );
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
      ...(budget === null ? {} : { budget: budgetView(budget) }),
    };
    if (session === null) return toolResult(false, { ...who, session: null });
    const view = sessionView(session, named);
    const goal = session.goal;
    if (goal !== null && "number" in goal) {
      const read = await goalIssue(ctx, goal);
      if (read !== undefined) view.goal = { ...goal, ...read };
    }
    return toolResult(false, { ...who, session: view });
  },
};

export { whoami };
