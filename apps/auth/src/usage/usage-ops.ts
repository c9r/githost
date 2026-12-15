// The usage aspect's ops (program projects/runner/notebooks/server.md, "Usage" and "Spend (V9)"): what
// an agent's sessions used, priced (usage.ts) and spent from the budget it spends from
// (budget-spend-ops.ts), and that added up again for its pages. Nothing of it is kept here: a budget's
// ledger is the one record of what was spent.
//
// An agent in githost's own container is counted at the engine's door, from Claude's own answers (POST
// /usage/claude): the agent's code can rewrite its plugin, and can't rewrite Claude's answer. For those
// sessions (`metered`) the plugin's reports say only what the session is doing. Anywhere else the
// plugin reports each turn's tokens, and its reports are the spend.
//
// Each counts once, however often it's told: a call by the engine's id for it, a turn by the plugin's.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as BudgetSpendOps from "../budget/budget-spend-ops.ts";
import type * as Budget from "../budget/budget.ts";
import * as Ledger from "../budget/ledger.ts";
import * as LedgerSql from "../budget/ledger-sql.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import * as Session from "../session/session.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as UsageCauseOps from "./usage-cause-ops.ts";
import { spendsOf } from "./usage.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** The longest id a report names: a session or a turn. */
const MAX_NAME = 200;
/** The longest model id a report names (main's). */
const MAX_MODEL = 100;

const isName = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_NAME;

/**
 * The most of any one count a turn reports: far past any real turn (a million-token context,
 * many times over), and low enough that pricing every field at the dearest model stays well inside
 * a safe integer of micro-dollars, however many turns add up.
 */
const MAX_COUNT = 1e10;
const isCount = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= MAX_COUNT;

function parseModelTokens(value: unknown): Session.TurnTokens {
  if (!AccountOps.isRecord(value)) throw invalid("usage: objects");
  const { model, input, output, cacheCreation, cacheRead } = value;
  const cacheCreation1h = value.cacheCreation1h ?? 0;
  if (
    typeof model !== "string" ||
    model.length === 0 ||
    model.length > MAX_MODEL
  )
    throw invalid(
      "usage.model: a model id, at most " + MAX_MODEL + " characters",
    );
  if (
    !isCount(input) ||
    !isCount(output) ||
    !isCount(cacheCreation) ||
    !isCount(cacheRead) ||
    !isCount(cacheCreation1h)
  )
    throw invalid("usage: whole numbers, 0 or more");
  if (cacheCreation1h > cacheCreation)
    throw invalid("usage: an hour's cache writes are part of all of them");
  return {
    model,
    input,
    output,
    cacheCreation,
    cacheRead,
    cacheCreation1h,
  };
}

function parseTurn(value: unknown): Session.Turn {
  if (!AccountOps.isRecord(value)) throw invalid("turns: objects");
  const { turn, state, at, usage } = value;
  if (!isName(turn)) throw invalid("turn: the plugin's id for it");
  if (state !== "working" && state !== "idle")
    throw invalid("state: working or idle");
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0)
    throw invalid("at: a time");
  if (!Array.isArray(usage)) throw invalid("usage: a list");
  return { turn, state, at, usage: usage.map(parseModelTokens) };
}

/** POST /session/usage's body: within MAX_TURNS turns and MAX_MODELS models. */
function parseUsageBody(body: unknown): Session.UsageBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { session, turns } = body;
  if (!isName(session)) throw invalid("session: a session id");
  if (!Array.isArray(turns) || turns.length === 0)
    throw invalid("turns: a list of at least one");
  if (turns.length > Session.MAX_TURNS)
    throw invalid("turns: at most " + String(Session.MAX_TURNS));
  const parsed = turns.map(parseTurn);
  const models = new Set(parsed.flatMap((t) => t.usage.map((m) => m.model)));
  if (models.size > Session.MAX_MODELS)
    throw invalid("usage: at most " + String(Session.MAX_MODELS) + " models");
  return { session, turns: parsed };
}

/**
 * The agent's session a report names, as its record has it: undefined when it hasn't one by that id
 * (never, or pruned since), which is no-session.
 */
function reportedSession(
  context: Account.Context,
  session: string,
): Session.Val | undefined {
  if (context.entity.type !== "Bot") return undefined;
  return SessionSql.select(context.sql, {
    accountId: context.entity.accountId,
    id: session,
  });
}

/**
 * Only the agent itself reports, on a full credential (a fine-grained token spends nothing). A
 * session token reports for its own session, or late for one of its agent's that has ended: what an
 * earlier session used and couldn't report before it ended (the plugin keeps it on disk). Each turn
 * still counts once, under the session it was used in.
 */
function requireReporter(
  access: Account.ContextAccess,
  body: Session.UsageBody,
): Session.Val {
  const { context } = access;
  if (context.entity.type !== "Bot")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent",
    });
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || !AccountOps.isSelf(access))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the agent itself reports its usage",
    });
  AccountOps.requireFullCredential(access);
  const row = reportedSession(context, body.session);
  if (row === undefined)
    throw new HttpError({
      status: 404,
      type: "no-session",
      message: "No such session",
    });
  if (
    principal.session !== null &&
    principal.session !== body.session &&
    row.state !== "ended"
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A session's token reports for that session, or late for one that has ended",
    });
  return row;
}

/** What a turn or a call used, as entries of the ledger it's spent from: one for each model. */
function entriesOf(
  context: Account.Context,
  session: Session.Val,
  id: string,
  at: number,
  usage: readonly Session.TurnTokens[],
): Ledger.Entry[] {
  const goal = Session.goalKey(session.goal);
  return spendsOf(usage).map((s) => ({
    id: id + ":" + s.model,
    kind: "spend",
    at,
    microUsd: -s.microUsd,
    agentId: context.entity.accountId,
    otherId: null,
    byId: null,
    session: session.id,
    goal: goal === "" ? null : goal,
    rule: UsageCauseOps.ruleOf(session.cause),
    model: s.model,
    uncached: s.uncached,
    cached: s.cached,
    output: s.output,
  }));
}

/**
 * What a session is doing, from a turn or a call at `at`, in one transaction. One Claude answered,
 * after the session failed, says it's back at work (session-ops.ts turnRan).
 */
function noteTurn(
  context: Account.Context,
  ref: Session.Ref,
  turn: Pick<Session.Turn, "state" | "at"> & { readonly answered: boolean },
  now: number,
): void {
  context.storage.transactionSync(() => {
    if (SessionSql.setActivity(context.sql, ref, turn, now))
      SessionOps.relist(context);
    if (turn.answered) SessionOps.turnRan(context, ref, turn.at, now);
  });
}

const recordedOf = (standing: Budget.Standing): Session.UsageRecorded => ({
  budget: standing.state,
  lowered: standing.lowered,
});

/**
 * POST /session/usage: what the plugin reports of its session. Its turns are spent from the budget the
 * agent spends from (1 call, when that's another's, and 1 for each it's passed on to), and the answer
 * says how that stands: exhaustedAt set while nothing is left, so the plugin tells the session to stop
 * and wait. 503 when it can't be reached: the plugin keeps the report and sends it again.
 */
async function reportUsage(
  access: Account.ContextAccess,
  body: Session.UsageBody,
  now: number,
): Promise<Session.UsageRecorded> {
  const session = requireReporter(access, body);
  const { context, rid } = access;
  const entries = session.metered
    ? []
    : body.turns.flatMap((t) =>
        entriesOf(
          context,
          session,
          "turn:" + session.id + ":" + t.turn,
          t.at,
          t.usage,
        ),
      );
  const standing =
    entries.length === 0
      ? await BudgetSpendOps.standing(context, rid)
      : await BudgetSpendOps.spend(context, rid, entries, null);
  const used = (t: Session.Turn): boolean =>
    spendsOf(t.usage).some((s) => s.microUsd > 0);
  for (const { state, at, usage, turn } of body.turns.toSorted(
    (a, b) => a.at - b.at,
  ))
    noteTurn(
      context,
      session,
      { state, at, answered: used({ state, at, usage, turn }) },
      now,
    );
  return recordedOf(standing);
}

/** POST /usage/claude's body: what one call to Claude used, as the engine read Claude's answer. */
interface ClaudeUsedBody {
  readonly call: string;
  readonly at: number;
  /** The budget that let it go (POST /claude/spend's answer); null: an engine that doesn't say. */
  readonly budgetId: number | null;
  /** null: the call was answered with an error, and used nothing. */
  readonly usage: Session.TurnTokens | null;
}

function parseClaudeUsed(body: unknown): ClaudeUsedBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { call, at, usage } = body;
  const budgetId = body.budgetId ?? null;
  if (!isName(call)) throw invalid("call: the engine's id for it");
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0)
    throw invalid("at: a time");
  if (
    budgetId !== null &&
    (typeof budgetId !== "number" || !isAgentId(budgetId))
  )
    throw invalid("budgetId: whose budget let it go");
  return {
    call,
    at,
    budgetId,
    usage: usage === null ? null : parseModelTokens(usage),
  };
}

/**
 * POST /usage/claude: the engine's count of one call its container's agent made to Claude, on its
 * claim for this agent alone. Recorded on the agent's newest session there, whatever its state now (a
 * call that ends as the session stops was still paid for), and spent from the budget that let it go.
 * One that can't be reached gets it from this agent's queue: the engine tells a call's cost once, and
 * it was paid for whatever comes after.
 */
async function claudeUsed(
  access: Account.ContextAccess,
  body: ClaudeUsedBody,
  now: number,
): Promise<void> {
  const { context, rid } = access;
  const { accountId, type } = context.entity;
  if (type !== "Bot" || RunnerOps.containerAgentOf(access) !== accountId)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not this container's agent",
    });
  // Refused by Claude, it used nothing.
  if (body.usage === null) return;
  // Before its budget is set up, its newest: what the call cost waits for that with the rest.
  const session =
    SessionSql.selectLastMetered(context.sql, accountId) ??
    (LedgerSql.isSetUp(context)
      ? undefined
      : SessionSql.selectNewest(context.sql, accountId));
  if (session === undefined)
    throw new HttpError({
      status: 404,
      type: "no-session",
      message: "This agent has no session in githost's container",
    });
  const entries = entriesOf(context, session, "call:" + body.call, body.at, [
    body.usage,
  ]);
  try {
    await BudgetSpendOps.spend(context, rid, entries, body.budgetId);
  } catch (error) {
    console.error("usage/claude: spending it", accountId, error);
    BudgetSpendOps.queueSpend(context, entries, body.budgetId);
  }
  noteTurn(
    context,
    session,
    { state: "working", at: body.at, answered: true },
    now,
  );
}

/** Adds up what each key of `used` came to, over its models. */
function byKey(used: readonly Budget.Used[]): Budget.Used[] {
  const sums = new Map<string, Budget.Used>();
  for (const u of used) {
    const was = sums.get(u.key);
    sums.set(u.key, {
      ...u,
      microUsd: (was?.microUsd ?? 0) + u.microUsd,
      firstAt: Math.min(was?.firstAt ?? u.firstAt, u.firstAt),
      lastAt: Math.max(was?.lastAt ?? u.lastAt, u.lastAt),
    });
  }
  return [...sums.values()];
}

/** A page's `limit`, or `otherwise`: 1 to `most`. */
function countOf(
  params: URLSearchParams,
  name: string,
  otherwise: number,
  most: number,
): number {
  const text = params.get(name);
  const count = text === null ? otherwise : Number(text);
  if (!Number.isSafeInteger(count) || count < 1 || count > most)
    throw invalid(name + ": 1 to " + String(most));
  return count;
}

/**
 * GET /usage/goals?limit=: the agent's spend by goal; who may read its budget may read this (1 call
 * for each budget it has spent from but its own).
 */
async function getGoals(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Session.Goals> {
  await BudgetOps.requireBudgetReader(access);
  const limit = countOf(
    params,
    "limit",
    Session.GOALS_TOP,
    Session.MAX_GOALS_TOP,
  );
  const spent = byKey(
    await BudgetSpendOps.usedOf(access.context, access.rid, { by: "goal" }),
  ).sort((a, b) => b.microUsd - a.microUsd);
  const sum = (of: readonly Budget.Used[]): number =>
    of.reduce((total, u) => total + u.microUsd, 0);
  const said = spent.filter((u) => u.key !== "");
  return {
    goals: said.slice(0, limit).map((u) => ({
      goal: u.key,
      microUsd: u.microUsd,
      firstAt: u.firstAt,
      lastAt: u.lastAt,
    })),
    others: sum(said.slice(limit)),
    notSaid: sum(spent) - sum(said),
    total: sum(spent),
  };
}

const modelOf = (u: Budget.Used): Session.ModelTokens => ({
  model: u.model,
  uncached: u.uncached,
  cached: u.cached,
  output: u.output,
});

/** GET /usage/days?days=: what the agent used and spent by day; who may read its budget may read this. */
async function getDays(
  access: Account.ContextAccess,
  params: URLSearchParams,
  now: number,
): Promise<Session.Days> {
  await BudgetOps.requireBudgetReader(access);
  const days = countOf(params, "days", Session.DAYS, Session.MAX_DAYS);
  const used = await BudgetSpendOps.usedOf(access.context, access.rid, {
    by: "day",
    since: Ledger.dayOf(now - (days - 1) * Ledger.DAY_MS),
  });
  return {
    days: byKey(used)
      .sort((a, b) => (a.key < b.key ? 1 : -1))
      .map(({ key, microUsd }) => ({
        day: key,
        microUsd,
        models: used
          .filter((u) => u.key === key && u.model !== "")
          .map(modelOf)
          .sort((a, b) => (a.model < b.model ? -1 : 1)),
      })),
  };
}

export type { ClaudeUsedBody };
export {
  claudeUsed,
  getDays,
  getGoals,
  modelOf,
  parseClaudeUsed,
  parseUsageBody,
  reportUsage,
};
