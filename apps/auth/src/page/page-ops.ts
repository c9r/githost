// The page aspect's ops: what an agent's page reads of its Account, in one call where each read was
// one. Every part is the op its own route runs, with that route's own judgment of who reads it, so
// there is no second rule here to keep in step. The parts ask the same questions of the owner's
// Tenant (is this person still a member?); `asked` has each question put once for the request.
import { HttpError } from "@githost/lib/http-error";
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as GoalOps from "../goal/goal-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as TreeOps from "../tree/tree-ops.ts";
import type * as Page from "./page.ts";

/** A part's answer, or its refusal. Anything else that goes wrong is the whole read's failure. */
async function part<T>(read: () => Promise<T>): Promise<Page.Part<T>> {
  try {
    return { value: await read() };
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return { refused: error.status };
    throw error;
  }
}

/** Whether `check` lets the caller through: false where it refuses them (403 or 404). */
async function allows(check: () => Promise<unknown>): Promise<boolean> {
  try {
    await check();
    return true;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return false;
    throw error;
  }
}

/** What the caller may do to the agent: each act's own first check, which writes nothing. */
async function mayOf(
  access: Account.ContextAccess,
  now: number,
): Promise<Page.May> {
  const [goal, start, wake, stop, fund, give, revoke] = await Promise.all([
    allows(() => SessionOps.requireMayRun(access, "set the goal of", now)),
    allows(async () => {
      const by = await StopOps.standingOf(access, "start", now);
      if (by.rank === "agent")
        await AgentsOps.requireStartsAgents(access, by, now);
    }),
    allows(() => SessionOps.requireMayRun(access, "wake", now)),
    allows(() => StopOps.standingOf(access, "stop", now)),
    allows(() => BudgetOps.requireFunder(access)),
    allows(() => BudgetOps.requireAgentFunder(access, now)),
    allows(() => TreeOps.requireRevoker(access)),
  ]);
  return { goal, start, wake, stop, fund, give, revoke };
}

/** ?sessions=&ledger=&tokens=1: a page of each when not said. The ops refuse a number past theirs. */
function parseQuery(params: URLSearchParams): Page.Query {
  return {
    sessions: Number(params.get("sessions") ?? "10"),
    ledger: Number(params.get("ledger") ?? "1"),
    tokens: params.get("tokens") === "1",
  };
}

/** GET /page: at an agent's own object; 404 for an account that isn't an agent. */
async function read(
  given: Account.ContextAccess,
  q: Page.Query,
  now: number,
): Promise<Page.View> {
  if (given.context.entity.type !== "Bot")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such agent",
    });
  const access: Account.ContextAccess = { ...given, asked: new Map() };
  const limited = (limit: number) =>
    new URLSearchParams({ limit: String(limit) });
  const [account, tree, grant, goal, sessions, budget, tokens, may] =
    await Promise.all([
      part(async () => {
        const whole = await AccountOps.readsWhole(access);
        const { entity } = access.context;
        return whole ? entity : AccountOps.publicView(entity);
      }),
      part(() => AgentsOps.getTree(access)),
      part(() => AgentsOps.getGrant(access)),
      part(() => GoalOps.read(access)),
      part(() => SessionOps.listSessions(access, limited(q.sessions))),
      part(() => BudgetOps.getBudget(access, limited(q.ledger))),
      q.tokens ? part(() => CredentialOps.tokensOf(access)) : null,
      mayOf(access, now),
    ]);
  return { account, tree, grant, goal, sessions, budget, tokens, may };
}

export { parseQuery, read };
