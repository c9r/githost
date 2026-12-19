// Asking a budget before a call to Claude, and writing to it what the call cost.
//
// A budget belongs to one agent and covers the agents under it (ledger.ts). Each agent keeps whose
// budget it spends from (LedgerSql.from), so a call asks one question of one ledger: is anything left?
// If there is, the call goes as its client wrote it, and its cost is written there when it's known, so
// calls that run at once can pass the number by what they cost, and nothing stops short of it.
//
// What an agent kept can be out of date: the budget's agent retired, or an agent between them was
// given a share of its own. Whoever is asked knows better, and answers who to ask instead; the agent
// asks them, and keeps the one that answered.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import type * as Client from "../client.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as SessionSql from "../session/session-sql.ts";
import * as UsageCauseOps from "../usage/usage-cause-ops.ts";
import * as UsageGoalOps from "../usage/usage-goal-ops.ts";
import * as BudgetClient from "./budget-client.ts";
import * as BudgetLowOps from "./budget-low-ops.ts";
import * as BudgetMoneyOps from "./budget-money-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as BudgetToldOps from "./budget-told-ops.ts";
import * as Budget from "./budget.ts";
import * as Ledger from "./ledger.ts";
import * as LedgerSql from "./ledger-sql.ts";

/**
 * The most accounts one question is passed on to: each is one that has changed whose budget it spends
 * from since the last time it was asked, so it's nearly always one, and two just after a change.
 */
const MAX_PASSES = 6;

const unreachable = (): HttpError =>
  new HttpError({
    status: 503,
    type: "budget-unreachable",
    message: "This agent's budget can't be read right now; try again shortly",
  });

type Asked<A> =
  | { readonly at: number; readonly answer: A }
  /** This agent has its own share there, opened by this entry: it's the one to ask. */
  | { readonly at: "here"; readonly open: Ledger.Entry | undefined };

/** Ask `to`, and whoever it says to ask instead, as this agent or one it's making (1 call each). */
async function follow<A extends object>(
  context: Account.Context,
  rid: string,
  to: number,
  ask: (
    access: Client.AccountAccess,
    ref: Account.Ref,
  ) => Promise<A | Budget.Ask>,
  {
    self = context.entity.accountId,
    most = MAX_PASSES,
  }: {
    readonly self?: number | undefined;
    readonly most?: number | undefined;
  } = {},
): Promise<Asked<A>> {
  const access = await BudgetOps.budgetAccess(context, self, rid);
  let at = to;
  for (let passes = 0; passes < most; passes++) {
    const answer = await ask(access, { accountId: at });
    if (!("ask" in answer)) return { at, answer };
    if (answer.ask === self) return { at: "here", open: answer.open };
    at = answer.ask;
  }
  throw unreachable();
}

/**
 * As follow, from the budget this agent spends from, keeping the one that answered as its own from now
 * on, or the last it was sent to, so the next try goes on from there. undefined: the one to ask is this agent itself, whose own share has landed if it hadn't.
 */
async function askBudget<A extends object>(
  context: Account.Context,
  rid: string,
  ask: Parameters<typeof follow<A>>[3],
  most = MAX_PASSES,
): Promise<{ readonly at: number; readonly answer: A } | undefined> {
  const from = LedgerSql.from(context);
  const self = context.entity.accountId;
  if (from === self) return undefined;
  let at = from;
  // After an await: only if it still spends from the one it started at.
  const stands = (): boolean => LedgerSql.from(context) === from;
  const keep = (): void => {
    if (at !== from && stands())
      LedgerSql.setFrom(context.sql, self, at, Date.now());
  };
  const asked = await follow<A>(
    context,
    rid,
    from,
    async (access, ref) => {
      at = ref.accountId;
      const answer = await ask(access, ref);
      if ("ask" in answer && answer.ask !== self) at = answer.ask;
      return answer;
    },
    { most },
  ).catch((error: unknown) => {
    keep();
    throw error;
  });
  if (asked.at !== "here") {
    keep();
    return { at: asked.at, answer: asked.answer };
  }
  const { open } = asked;
  if (stands()) {
    if (open === undefined) throw unreachable();
    context.storage.transactionSync(() =>
      BudgetMoneyOps.receive(context, open, Date.now()),
    );
  }
  return undefined;
}

/** What entries cost, added up (spends are negative). */
const sumOf = (entries: readonly Ledger.Entry[]): number =>
  entries.reduce((sum, e) => sum + e.microUsd, 0);

const NO_USE: Budget.Use = { microUsd: 0, uncached: 0, cached: 0, output: 0 };

const plus = (a: Budget.Use, b: Budget.Use): Budget.Use => ({
  microUsd: a.microUsd + b.microUsd,
  uncached: a.uncached + b.uncached,
  cached: a.cached + b.cached,
  output: a.output + b.output,
});

/** How this budget stands, to `agentId`. */
function standingHere(
  context: Account.Context,
  agentId: number,
): Budget.Standing {
  const books = LedgerSql.booksOf(context);
  const lowered = books.money.findLast(
    (e) => e.agentId === books.self && e.kind === "transfer" && e.microUsd < 0,
  );
  return {
    budgetId: books.self,
    state: Ledger.stateOf(books),
    spentAt: Ledger.spentAt(books),
    used: Ledger.usedBy(books, agentId).reduce<Budget.Use>(plus, NO_USE),
    lowered:
      lowered === undefined || lowered.byId === null
        ? null
        : { by: lowered.byId, at: lowered.at },
  };
}

/** How the budget this agent spends from stands, its own or one above it (1 call each, at most `most`). */
async function standing(
  context: Account.Context,
  rid: string,
  most?: number,
): Promise<Budget.Standing> {
  const self = context.entity.accountId;
  const { chain } = BudgetOps.treeOf(context);
  const asked = await askBudget<Budget.Standing>(
    context,
    rid,
    (access, ref) =>
      BudgetClient.askBelow(access, ref, { agentId: self, chain }),
    most,
  );
  return asked === undefined ? standingHere(context, self) : asked.answer;
}

/** A budget's standing as it was asked, read again when it's this agent's own: no call. */
const again = (
  context: Account.Context,
  was: Budget.Standing,
): Budget.Standing =>
  was.budgetId === context.entity.accountId
    ? standingHere(context, was.budgetId)
    : was;

/**
 * Who to ask instead of this account: it spends from another's budget itself, or its budget went on
 * when it retired.
 */
function passesOn(context: Account.Context): Budget.Ask | undefined {
  const from = LedgerSql.from(context);
  return from === context.entity.accountId ? undefined : { ask: from };
}

/** The asker, or an agent between it and this one, that has a share of its own. */
function nearer(
  context: Account.Context,
  asker: Budget.BelowBody,
): Budget.Ask | undefined {
  const books = LedgerSql.booksOf(context);
  for (const id of [asker.agentId, ...asker.chain]) {
    if (id === books.self) return undefined;
    const open = books.shares.get(id)?.open ?? null;
    if (open === null) continue;
    return id === asker.agentId
      ? {
          ask: id,
          open: { ...open, microUsd: -open.microUsd, otherId: books.self },
        }
      : { ask: id };
  }
  return undefined;
}

/** POST /budget/below/ask: how this budget stands, or who to ask instead. */
function askBelow(
  access: Account.ContextAccess,
  body: Budget.BelowBody,
): Budget.BelowAnswer {
  BudgetOps.requireBudgetOf(access, body.agentId);
  const { context } = access;
  return (
    passesOn(context) ??
    nearer(context, body) ??
    standingHere(context, body.agentId)
  );
}

/** POST /budget/below/spend: what an agent spent from this budget, or who takes it instead. */
function spendBelow(
  access: Account.ContextAccess,
  body: Budget.BelowSpendBody,
  now: number,
): Budget.BelowAnswer {
  BudgetOps.requireBudgetOf(access, body.agentId);
  const { context } = access;
  const on =
    passesOn(context) ?? (body.letGo ? undefined : nearer(context, body));
  if (on !== undefined) return on;
  spendHere(context, body.entries, body.chain, now);
  return standingHere(context, body.agentId);
}

/** How long after a call its cost may still come and count when it was: later, it counts as it comes. */
const LATE_MS = Ledger.DAY_MS;
/** How long a spend stays by itself before it's closed into its day: past any retry of it. */
const CLOSE_AFTER_MS = 2 * Ledger.DAY_MS;

/**
 * Write what calls cost to this account's own ledger: each once, however often it's told. The one that
 * uses the budget up queues the telling, in the same transaction, so it's said once.
 */
function spendHere(
  context: Account.Context,
  entries: readonly Ledger.Entry[],
  chain: readonly number[],
  now: number,
): void {
  context.storage.transactionSync(() => {
    const was = LedgerSql.booksOf(context);
    const wasSpent = was.exhaustedAt !== null;
    const written = entries.filter((e) =>
      LedgerSql.append(context, {
        ...e,
        at: e.at <= now && e.at > now - LATE_MS ? e.at : now,
      }),
    );
    const last = written.at(-1);
    if (last === undefined) return;
    LedgerSql.addOwn(
      context.sql,
      context.entity.accountId,
      -written
        .filter((e) => e.agentId === context.entity.accountId)
        .reduce((sum, e) => sum + e.microUsd, 0),
    );
    const books = LedgerSql.booksOf(context);
    if (!wasSpent && books.exhaustedAt !== null)
      BudgetLowOps.noteSpent(context, books, { entry: last, chain });
    else BudgetLowOps.noteLow(context, books, now);
    for (const e of written) {
      if (e.goal !== null)
        UsageGoalOps.noteGoal(context, e.goal, e.agentId, chain);
      if (e.rule !== null) UsageCauseOps.noteCause(context, e.rule, e.agentId);
    }
    if (books.openSince !== null && books.openSince < closesBefore(now))
      QueueSql.ensure<Budget.CloseMessage>(
        context.sql,
        { type: "budget/close" },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    if (wasSpent === (books.exhaustedAt !== null)) BudgetToldOps.spent(context);
    else BudgetToldOps.moved(context);
  });
}

/** Whole days (UTC) of spends at least CLOSE_AFTER_MS old end here. */
const closesBefore = (now: number): number =>
  Math.floor(now / Ledger.DAY_MS) * Ledger.DAY_MS - CLOSE_AFTER_MS;

/** The budget/close message: one entry a day for what was spent before then. Local SQL only. */
function receiveClose(context: Account.Context): void {
  LedgerSql.closeDays(context, closesBefore(Date.now()));
}

/**
 * Write what this agent's calls cost, to the budget that let them go (`budgetId`, as POST /budget/ask
 * named it), or, with none named, the one it spends from now (1 call, and 1 for each passed on to).
 * Throws when it can't be reached: nothing was written, or the same entries again change nothing.
 */
async function spend(
  context: Account.Context,
  rid: string,
  entries: readonly Ledger.Entry[],
  budgetId: number | null,
): Promise<Budget.Standing> {
  const self = context.entity.accountId;
  const { chain } = BudgetOps.treeOf(context);
  const from = LedgerSql.from(context);
  const tell =
    (letGo: boolean): Parameters<typeof follow<Budget.Standing>>[3] =>
    (access, ref) =>
      BudgetClient.spendBelow(access, ref, {
        agentId: self,
        chain,
        letGo,
        entries,
      });
  // Its own, gone on since (it retired): the one it went to takes it.
  const letGo =
    budgetId !== null &&
    (budgetId !== self || from === self) &&
    LedgerSql.selectAllFrom(context.sql, self).includes(budgetId);
  if (letGo && budgetId !== self) {
    const told = await follow(context, rid, budgetId, tell(true));
    if (told.at !== "here") {
      context.storage.transactionSync(() => {
        LedgerSql.addOwn(context.sql, self, -sumOf(entries));
        BudgetToldOps.spent(context);
      });
      return told.answer;
    }
  } else if (!letGo) {
    const told = await askBudget(context, rid, tell(false));
    if (told !== undefined) {
      context.storage.transactionSync(() => {
        LedgerSql.addOwn(context.sql, self, -sumOf(entries));
        BudgetToldOps.spent(context);
      });
      return told.answer;
    }
  }
  spendHere(context, entries, chain, Date.now());
  return standingHere(context, self);
}

const RETRY_MS = 5_000;
const MAX_RETRY_MS = 600_000;
/** Tries of a cost over about two days, past which its budget may have closed the day it was in. */
const SPEND_TRIES = 290;

/** A budget that can't be written to now gets what was spent from the queue, until it has it. */
function queueSpend(
  context: Account.Context,
  entries: readonly Ledger.Entry[],
  budgetId: number | null,
  tries = 0,
): void {
  QueueSql.enqueue<Budget.SpendMessage>(
    context.sql,
    { type: "budget/spend", budgetId, entries, tries },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled:
        Date.now() + Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.min(tries, 8)),
    },
  );
}

/** The budget/spend message: never throws; what fails is queued again. */
async function receiveSpend(
  context: Account.Context,
  message: Budget.SpendMessage,
): Promise<void> {
  try {
    await spend(
      context,
      crypto.randomUUID(),
      message.entries,
      message.budgetId,
    );
  } catch (error) {
    console.error("budget/spend:", context.entity.accountId, error);
    const tries = (message.tries ?? 0) + 1;
    if (tries < SPEND_TRIES)
      queueSpend(context, message.entries, message.budgetId, tries);
  }
}

/**
 * POST /budget/ask, auth's own for the agent's owner (POST /claude/spend): may a call to Claude go? A
 * stop or a retirement refuses it from the moment it's made, whatever is left: githostd ends the
 * session and keeps its work itself, with no call to Claude. Then the one question, of the budget it
 * spends from.
 */
async function ask(access: Account.ContextAccess): Promise<Budget.Asked> {
  const ended = SessionOps.endedOf(access);
  if (ended.retiredAt !== null || ended.revokedAt !== null)
    return { kind: "ended", by: "retire" };
  if (ended.stoppedAt !== null) return { kind: "ended", by: "stop" };
  const { budgetId, spentAt } = await standing(access.context, access.rid);
  return spentAt === null ? { kind: "go", budgetId } : { kind: "spent" };
}

/** What `agentId` used from this budget, summed by `by` and model, newest first. */
function usedHere(
  context: Account.Context,
  agentId: number,
  by: Budget.UsedBy,
  keep: (u: Ledger.Used) => boolean,
): Budget.Used[] {
  const sums = new Map<string, Budget.Used>();
  for (const u of Ledger.usedBy(LedgerSql.booksOf(context), agentId, keep)) {
    const key = by === "total" ? "" : (u[by] ?? "");
    const id = JSON.stringify([key, u.model]);
    const was = sums.get(id);
    sums.set(id, {
      key,
      model: u.model,
      ...plus(was ?? NO_USE, u),
      firstAt: Math.min(was?.firstAt ?? u.firstAt, u.firstAt),
      lastAt: Math.max(was?.lastAt ?? u.lastAt, u.lastAt),
    });
  }
  return [...sums.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** What a question about use is narrowed to. */
interface UsedQuery {
  readonly by: Budget.UsedBy;
  /** Sessions, by id; absent: all. */
  readonly sessions?: readonly string[] | undefined;
  /** The first day (UTC); absent: ever. */
  readonly since?: string | undefined;
}

const keepOf =
  (q: UsedQuery) =>
  (u: Ledger.Used): boolean =>
    (q.sessions === undefined ||
      (u.session !== null && q.sessions.includes(u.session))) &&
    (q.since === undefined || u.day >= q.since);

/** Sessions one question may name: a page of them. */
const MAX_USED_SESSIONS = 100;

function parseUsed(params: URLSearchParams): UsedQuery & {
  readonly agentId: number;
} {
  const agentId = Number(params.get("agentId"));
  const by = (["total", "session", "goal", "day"] as const).find(
    (b) => b === params.get("by"),
  );
  if (!Number.isSafeInteger(agentId) || agentId <= 0 || by === undefined)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "agentId: an agent's id; by: total, session, goal or day",
    });
  const sessions = params.get("sessions");
  const since = params.get("since");
  return {
    agentId,
    by,
    ...(sessions === null
      ? {}
      : { sessions: sessions.split(",").slice(0, MAX_USED_SESSIONS) }),
    ...(since === null ? {} : { since }),
  };
}

/** GET /budget/used: what an agent used from this budget, for that agent's own pages. */
function getUsed(
  access: Account.ContextAccess,
  params: URLSearchParams,
): readonly Budget.Used[] {
  const q = parseUsed(params);
  BudgetOps.requireBudgetOf(access, q.agentId);
  return usedHere(access.context, q.agentId, q.by, keepOf(q));
}

/** Budgets an agent's pages ask for what it used: the ones it spent from last. */
const MAX_USED_BUDGETS = 6;

/** What this agent has used, from each budget it has spent from (1 call for each but its own). */
async function usedOf(
  context: Account.Context,
  rid: string,
  q: UsedQuery,
): Promise<Budget.Used[]> {
  const self = context.entity.accountId;
  const budgets = LedgerSql.selectAllFrom(context.sql, self).slice(
    0,
    MAX_USED_BUDGETS,
  );
  const access = budgets.some((id) => id !== self)
    ? await BudgetOps.budgetAccess(context, self, rid)
    : undefined;
  const used = await Promise.all(
    budgets.map(async (id) =>
      id === self || access === undefined
        ? usedHere(context, self, q.by, keepOf(q))
        : await BudgetClient.getUsed(
            access,
            { accountId: id },
            {
              agentId: self,
              by: q.by,
              since: q.since ?? null,
              sessions: q.sessions?.join(",") ?? null,
            },
          ),
    ),
  );
  const sums = new Map<string, Budget.Used>();
  for (const u of used.flat()) {
    const id = JSON.stringify([u.key, u.model]);
    const was = sums.get(id);
    sums.set(
      id,
      was === undefined
        ? u
        : {
            ...u,
            ...plus(was, u),
            firstAt: Math.min(was.firstAt, u.firstAt),
            lastAt: Math.max(was.lastAt, u.lastAt),
          },
    );
  }
  return [...sums.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** Agents told of a raise at once: one call each. */
const RAISED_PAGE = 8;
/** Tries of a page before it's passed over, the wait doubling from RETRY_MS. */
const RAISED_TRIES = 6;

/**
 * The budget/raised message, at a budget that was spent and has something left again: tell a page of
 * the agents that spent from it (POST /budget/above at each, 1 call each), then queue the next page.
 * Never throws: a page that fails is tried again later, and passed over in the end.
 */
async function tellRaised(
  context: Account.Context,
  message: Budget.RaisedMessage,
): Promise<void> {
  const { sql } = context;
  const books = LedgerSql.booksOf(context);
  // Spent again since, or retired: they'd hear nothing they can use.
  if (Ledger.spentAt(books) !== null) return;
  const page = raisedPage(books, message.after);
  let failed = false;
  try {
    const access = await BudgetOps.budgetAccess(
      context,
      books.self,
      crypto.randomUUID(),
    );
    const told = await Promise.allSettled(
      page.map((id) =>
        BudgetClient.raisedAbove(
          access,
          { accountId: id },
          { budgetId: books.self, left: Ledger.leftOf(books) },
        ),
      ),
    );
    failed = told.some((t) => t.status === "rejected");
  } catch (error) {
    console.error("budget/raised:", books.self, error);
    failed = true;
  }
  const tries = (message.tries ?? 0) + 1;
  if (failed && tries < RAISED_TRIES) {
    QueueSql.enqueue<Budget.RaisedMessage>(
      sql,
      { type: "budget/raised", after: message.after, tries },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + RETRY_MS * 2 ** (tries - 1),
      },
    );
    return;
  }
  const last = page.at(-1);
  if (page.length === RAISED_PAGE && last !== undefined)
    QueueSql.enqueue<Budget.RaisedMessage>(
      sql,
      { type: "budget/raised", after: last },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/** A page of the other agents that have spent from a budget, in id order, past `after`. */
const raisedPage = (books: Ledger.Books, after: number): number[] =>
  [...new Set([...books.used.values()].map((u) => u.agentId))]
    .filter((id) => id !== books.self && id > after)
    .sort((a, b) => a - b)
    .slice(0, RAISED_PAGE);

/** In the caller's transaction: this budget was spent, and something is left of it again. */
function noteRaised(context: Account.Context): void {
  if (raisedPage(LedgerSql.booksOf(context), 0).length === 0) return;
  QueueSql.ensure<Budget.RaisedMessage>(
    context.sql,
    { type: "budget/raised", after: 0 },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * POST /budget/above, at an agent: a budget it spent from was spent, and has something left. When it's
 * the one it spends from now, it's told on its own Inbox (1), which wakes it.
 */
async function raised(
  access: Account.ContextAccess,
  body: Budget.AboveBody,
  now: number,
): Promise<void> {
  BudgetOps.requireBudgetOf(access, body.budgetId);
  const { context } = access;
  const { sql, entity } = context;
  if (
    entity.type !== "Bot" ||
    entity.retiredAt !== null ||
    LedgerSql.selectFrom(sql, entity.accountId) !== body.budgetId
  )
    return;
  // Its home no longer counts it stopped by that budget.
  context.storage.transactionSync(() => {
    SessionSql.setHeld(sql, entity.accountId, null);
    SessionOps.restop(context);
  });
  await BudgetOps.tell(access, {
    to: entity.accountId,
    news: "funded",
    by: body.budgetId,
    title:
      "Budget: the budget you spend from was raised" +
      (body.left === null
        ? ""
        : ", " +
          Budget.usdDown(body.left) +
          " to spend between you and the rest of your team"),
    at: now,
  });
}

export type { UsedQuery };
export {
  MAX_USED_BUDGETS,
  MAX_PASSES,
  again,
  ask,
  askBelow,
  askBudget,
  follow,
  getUsed,
  nearer,
  noteRaised,
  passesOn,
  queueSpend,
  raised,
  receiveClose,
  receiveSpend,
  spend,
  spendBelow,
  standing,
  standingHere,
  tellRaised,
  usedOf,
};
