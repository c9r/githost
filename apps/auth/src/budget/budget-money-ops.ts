// Moving money between budgets: people and agents fund an agent, set its budget up or down, and hand it a
// share of their own; a share goes back when its agent retires.
//
// Whoever pays writes it out of their ledger first, and queues the rest in the same transaction
// (budget/land), so money on its way is in neither budget, and lands in the end however often it's
// sent: an entry counts once, by its id (ledger-sql.ts append).
//
// - A person's money is new: it's written at the agent alone.
// - An agent's comes out of the budget it spends from, its own or one above it, at most what's left.
// - Given any, an agent that spent from another's budget has its own from then on, and what's under it
//   spends from that. The budget above hears so, and sends those who still ask it there.
// - A lower number takes what people gave first, then agents' parts, newest first, each back to the
//   budget it came from. It's never below what's spent and handed on: asked for less, it's set to that,
//   and it stops.
// - Retired, what's left goes to the budget of the agent that made it, even below nothing. One a person
//   made keeps it.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as DeputyOps from "../agents/deputy-ops.ts";
import { signService } from "../sign.ts";
import * as BudgetClient from "./budget-client.ts";
import * as BudgetLowOps from "./budget-low-ops.ts";
import * as BudgetOps from "./budget-ops.ts";
import * as BudgetSpendOps from "./budget-spend-ops.ts";
import * as BudgetToldOps from "./budget-told-ops.ts";
import * as Budget from "./budget.ts";
import * as Ledger from "./ledger.ts";
import * as LedgerSql from "./ledger-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** More than the budget it comes out of has left: a smaller amount, or more budget there, would do. */
const tooMuch = (message: string): HttpError =>
  new HttpError({
    status: 422,
    type: "invalid",
    message,
    code: "budget_limit",
  });

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

const retired = (): HttpError => invalid("This agent is retired");

/** The same key, for another funding: never applied, and said so. */
const keyReused = (): HttpError =>
  invalid(
    "Idempotency-Key: this key named another funding (another amount or agent): nothing was added. Use a new key for a new funding",
  );

const changed = (budget: number | null): HttpError =>
  new HttpError({
    status: 409,
    type: "changed",
    message:
      "Its budget changed since you saw it (it's " +
      (budget === null ? "none" : Budget.usd(budget)) +
      " now): nothing was added. Set it again from that",
  });

/** A funding's id: its client's key for it, by who funds, or a new one. */
const fundingId = (by: number, key: string | undefined): string =>
  key === undefined
    ? "fund:" + crypto.randomUUID()
    : "key:" + String(by) + ":" + key;

// ---- Landing

/** Send `entry` to `to`'s budget from the queue, in the caller's transaction. */
function queueLand(
  context: Account.Context,
  to: number,
  entry: Ledger.Entry,
  undoes?: string,
): void {
  QueueSql.enqueue<Budget.LandMessage>(
    context.sql,
    {
      type: "budget/land",
      to,
      entry,
      ...(undoes === undefined ? {} : { undoes }),
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** Send money to `to`, or whoever its budget went on to (1 call each). Idempotent, by its id. */
async function send(
  context: Account.Context,
  rid: string,
  to: number,
  body: Budget.LandBody,
): Promise<Budget.Funded> {
  if (to === context.entity.accountId) {
    const here = landHere(context, body, Date.now());
    if (!("ask" in here)) return here;
    return await send(context, rid, here.ask, body);
  }
  const landed = await BudgetSpendOps.follow<Budget.Funded>(
    context,
    rid,
    to,
    (access, ref) => BudgetClient.land(access, ref, body),
  );
  return landed.at === "here"
    ? await send(context, rid, context.entity.accountId, body)
    : landed.answer;
}

const LAND_RETRY_MS = 5_000;
const LAND_MAX_RETRY_MS = 3_600_000;

/** The budget/land message: never throws, and never gives up, since the money is in neither budget. */
async function receiveLand(
  context: Account.Context,
  message: Budget.LandMessage,
): Promise<void> {
  const { to, entry, undoes } = message;
  try {
    await send(context, crypto.randomUUID(), to, {
      entry,
      ...(undoes === undefined ? {} : { undoes }),
    });
  } catch (error) {
    console.error("budget/land:", context.entity.accountId, to, error);
    const tries = (message.tries ?? 0) + 1;
    QueueSql.enqueue<Budget.LandMessage>(
      context.sql,
      { ...message, tries },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled:
          Date.now() +
          Math.min(LAND_MAX_RETRY_MS, LAND_RETRY_MS * 2 ** Math.min(tries, 12)),
      },
    );
  }
}

/** POST /budget/land: money from another budget, on auth's word. */
function land(
  access: Account.ContextAccess,
  body: Budget.LandBody,
  now: number,
): Budget.Landed {
  const { caller, context } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.purpose !== "budget" ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw forbidden("Only auth moves money between budgets");
  return landHere(context, body, now);
}

function landHere(
  context: Account.Context,
  { entry, undoes }: Budget.LandBody,
  now: number,
): Budget.Landed {
  const self = context.entity.accountId;
  const from = LedgerSql.from(context);
  const replayed = replayOf(context, entry);
  if (replayed !== undefined) return replayed;
  // Another agent's share comes back to the budget this one spends from; and so does its own, once it
  // has retired.
  if (
    from !== self &&
    (entry.agentId !== self || context.entity.retiredAt !== null)
  )
    return { ask: from };
  return context.storage.transactionSync((): Budget.Landed => {
    const e = { ...entry, at: now };
    if (entry.agentId === self) return fundedBy(context, e, false, now);
    const books = LedgerSql.booksOf(context);
    const share = books.shares.get(entry.agentId);
    if (
      undoes === undefined &&
      entry.microUsd === 0 &&
      entry.kind === "close" &&
      (share === undefined || (share.open === null && share.net === 0))
    )
      // It holds nothing from here: there's nothing to close.
      return { state: Ledger.stateOf(books), resumed: false };
    const undone =
      undoes === undefined ? undefined : LedgerSql.selectEntry(context, undoes);
    if (undoes === undefined || undone !== undefined)
      move(
        context,
        [undone === undefined ? e : { ...e, microUsd: -undone.microUsd }],
        now,
      );
    return {
      state: Ledger.stateOf(LedgerSql.booksOf(context)),
      resumed: false,
    };
  });
}

/**
 * What an entry already here was answered when it was written; undefined when it isn't here. Another
 * amount or agent under its id is refused.
 */
function replayOf(
  context: Account.Context,
  entry: Ledger.Entry,
): Budget.Funded | undefined {
  const was = LedgerSql.selectEntry(context, entry.id);
  if (was === undefined) return undefined;
  if (was.microUsd !== entry.microUsd || was.agentId !== entry.agentId)
    throw keyReused();
  const state = Ledger.stateOf(LedgerSql.booksAt(context, was, true));
  const before = LedgerSql.booksAt(context, was, false);
  return {
    state,
    resumed: before.exhaustedAt !== null && state.exhaustedAt === null,
    replayed: true,
  };
}

// ---- What a movement sets off

/**
 * Write movements to this account's ledger, and what they change: agents stopped for want of money hear
 * when there's some again. `uses`: this agent handed it on itself, so using it up that way is said as
 * spending it is. In the caller's transaction.
 */
function move(
  context: Account.Context,
  entries: readonly Ledger.Entry[],
  now: number,
  uses = false,
): void {
  const wasSpent = LedgerSql.booksOf(context).exhaustedAt !== null;
  for (const e of entries) LedgerSql.append(context, e);
  const books = LedgerSql.booksOf(context);
  if (wasSpent && books.exhaustedAt === null)
    BudgetSpendOps.noteRaised(context);
  else if (uses && !wasSpent && books.exhaustedAt !== null)
    BudgetLowOps.noteSpent(context, books, undefined);
  else if (uses) BudgetLowOps.noteLow(context, books, now);
  BudgetToldOps.moved(context);
}

/**
 * Money for this agent, in the caller's transaction. Given some for the first time, it has its own
 * budget from now on: its limit starts where it stands, so what's left is what came.
 */
function receive(context: Account.Context, e: Ledger.Entry, now: number): void {
  const books = LedgerSql.booksOf(context);
  const { self } = books;
  const from = LedgerSql.from(context);
  if (books.limited) move(context, [{ ...e, kind: "transfer" }], now);
  else if (books.sum === 0) move(context, [{ ...e, kind: "open" }], now);
  else
    move(
      context,
      [
        Ledger.moneyEntry({
          id: "open:" + e.id,
          kind: "open",
          at: e.at - 1,
          microUsd: -books.sum,
          agentId: self,
          byId: e.byId,
        }),
        { ...e, kind: "transfer" },
      ],
      now,
    );
  if (from === self) return;
  LedgerSql.setFrom(context.sql, self, self, now);
  if (e.otherId !== from || e.kind !== "open")
    // The budget it spent from sends whoever is under this agent here from now on.
    queueLand(
      context,
      from,
      Ledger.moneyEntry({
        id: "own:" + e.id,
        kind: "open",
        at: now,
        microUsd: 0,
        agentId: self,
        byId: e.byId,
      }),
    );
}

/**
 * Money for this agent, and telling it: when it ends a spent budget (its own, or `stopped`: the one it
 * spent from), and a session that's up even when it doesn't, since a plugin stopped on its own count,
 * with its use not yet reported, hasn't been counted spent, and only this tells it to go on. One asleep
 * with nothing spent hears nothing: a delivery would wake it to read just this, and it reads its budget
 * when it wakes.
 */
function fundedBy(
  context: Account.Context,
  e: Ledger.Entry,
  stopped: boolean,
  now: number,
): Budget.Funded {
  const wasSpent = LedgerSql.booksOf(context).exhaustedAt !== null;
  receive(context, e, now);
  const books = LedgerSql.booksOf(context);
  const state = Ledger.stateOf(books);
  const resumed =
    (wasSpent || stopped || BudgetOps.waitsOnBudget(context)) &&
    state.exhaustedAt === null;
  if (resumed || BudgetOps.isUp(context)) {
    const left = Ledger.leftOf(books);
    BudgetOps.noteTell(context, {
      to: books.self,
      news: "funded",
      by: e.byId,
      title:
        "Budget: funded" +
        (left === null ? "" : ", " + Budget.usd(left) + " to spend"),
      at: now,
    });
  }
  return { state, resumed };
}

// ---- People

/**
 * Whether the budget above that this agent spends from is spent, before money of its own ends that (1
 * call for each passed on to). One that can't be reached says nothing: the money still counts.
 */
async function stoppedAbove(access: Account.ContextAccess): Promise<boolean> {
  const { context } = access;
  const self = context.entity.accountId;
  if (LedgerSql.from(context) === self) return false;
  try {
    const { budgetId, spentAt } = await BudgetSpendOps.standing(
      context,
      access.rid,
    );
    return budgetId !== self && spentAt !== null;
  } catch (error) {
    console.error("budget: reading the one above", self, error);
    return false;
  }
}

/** Its own budget as its setters see it; null: none. */
const ownBudget = (context: Account.Context): number | null =>
  Ledger.stateOf(LedgerSql.booksOf(context)).budget;

/**
 * POST /budget/fund: more budget, by a person. One without a budget of its own gets one: what it has
 * spent of its own, plus `amount`.
 */
async function fund(
  access: Account.ContextAccess,
  body: Budget.FundBody,
  now: number,
): Promise<Budget.Funded> {
  const by = await BudgetOps.requireFunder(access);
  const { context } = access;
  const stopped = await stoppedAbove(access);
  // After the awaits: read the agent and its budget as they stand now.
  if (context.entity.retiredAt !== null) throw retired();
  const entry = Ledger.moneyEntry({
    id: fundingId(by, body.key),
    kind: "transfer",
    at: now,
    microUsd: body.amount,
    agentId: context.entity.accountId,
    byId: by,
  });
  return context.storage.transactionSync((): Budget.Funded => {
    const replayed = replayOf(context, entry);
    if (replayed !== undefined) return replayed;
    const budget = ownBudget(context);
    if (body.was !== undefined && budget !== body.was) throw changed(budget);
    return fundedBy(context, entry, stopped, now);
  });
}

/** Who sets a budget: a person, the agent that made it, or an agent of its organization outside its chain. */
type Setter = "person" | "maker" | "funder";

/**
 * Who sets it: the agent that made it (`maker`), an agent of its organization outside its chain with
 * agents: write (`funder`, DeputyOps.deputyOf, 2), or a person who may fund it (its person owner, an
 * owner of its organization, a person in its chain, a site administrator). Never itself, never on a
 * fine-grained token.
 */
async function requireSetter(
  access: Account.ContextAccess,
  now: number,
): Promise<{ readonly by: number; readonly as: Setter }> {
  const principal = AccountOps.principalOf(access);
  const tree = BudgetOps.treeOf(access.context);
  if (principal?.kind === "agent" && !AccountOps.isSelf(access)) {
    if (principal.id === tree.creatorId) {
      AccountOps.requireFullCredential(access);
      return { by: principal.id, as: "maker" };
    }
    const deputy = await DeputyOps.deputyOf(access, now);
    if (deputy !== undefined) {
      AccountOps.requireFullCredential(access);
      return { by: deputy.id, as: "funder" };
    }
    throw forbidden(
      "An agent sets the budget of the agents it made, and, with agents: write on their organization, lowers its other agents' by what it gave them",
    );
  }
  return { by: await BudgetOps.requireFunder(access), as: "person" };
}

/** Whose money a setter may take: a funder only its own; a maker all but people's. */
const mayTake =
  (as: Setter, by: number) =>
  (part: Ledger.Part): boolean =>
    as === "person" || (part.by !== null && (as === "maker" || part.by === by));

/** PUT /budget: set it to a number, from the one its setter saw (see the top of this file). */
async function setBudget(
  access: Account.ContextAccess,
  body: Budget.SetBody,
  now: number,
): Promise<Budget.SetAnswer> {
  const { by, as } = await requireSetter(access, now);
  const { context } = access;
  const stopped = await stoppedAbove(access);
  // After the awaits: the agent and its budget as they stand now.
  if (context.entity.retiredAt !== null) throw retired();
  return context.storage.transactionSync((): Budget.SetAnswer => {
    const books = LedgerSql.booksOf(context);
    const { self } = books;
    const was = Ledger.stateOf(books);
    if (was.budget !== body.was) return { set: false, state: was };
    const gone = was.spent + was.allotted;
    const base = was.budget ?? gone;
    const taken = Ledger.take(
      Ledger.partsOf(books),
      base - Math.max(gone, body.budget),
      mayTake(as, by),
    );
    const back = taken.reduce((sum, t) => sum + t.microUsd, 0);
    const target = Math.max(gone, body.budget, base - back);
    if (as !== "person" && target > base)
      throw invalid(
        "An agent raises another's budget out of its own: fund it (PUT /budget/children/:id)",
      );
    const id = "set:" + crypto.randomUUID();
    if (target > base || was.budget === null)
      receive(
        context,
        Ledger.moneyEntry({
          id,
          kind: "transfer",
          at: now,
          microUsd: target - base,
          agentId: self,
          byId: by,
        }),
        now,
      );
    else lower(context, taken, { by, id }, now);
    const state = Ledger.stateOf(LedgerSql.booksOf(context));
    const resumed =
      (was.exhaustedAt !== null ||
        stopped ||
        BudgetOps.waitsOnBudget(context)) &&
      state.exhaustedAt === null;
    const lowered = target < base;
    // A raise or lowering is told even when it didn't end a spent budget, to a session that's up
    // (fundedBy says why). One asleep hears only what ends a spent budget.
    if (resumed || ((lowered || target > base) && BudgetOps.isUp(context)))
      BudgetOps.noteTell(context, {
        to: self,
        news: lowered ? "lowered" : "funded",
        by,
        title: setTitle(state, lowered),
        at: now,
      });
    return {
      set: true,
      state,
      floor: body.budget < target,
      back: taken
        .filter((t) => t.part.from !== null)
        .reduce((sum, t) => sum + t.microUsd, 0),
      resumed,
    };
  });
}

/** Take what a lowering took out of this budget, each part back to where it came from. */
function lower(
  context: Account.Context,
  taken: readonly Ledger.Taken[],
  act: { readonly by: number; readonly id: string },
  now: number,
): void {
  const self = context.entity.accountId;
  const entries = taken.map(({ part, microUsd }, i) =>
    Ledger.moneyEntry({
      id: act.id + ":" + String(i),
      kind: "transfer",
      at: now,
      microUsd: -microUsd,
      agentId: self,
      otherId: part.from,
      byId: act.by,
    }),
  );
  move(context, entries, now);
  for (const e of entries)
    if (e.otherId !== null)
      queueLand(context, e.otherId, {
        ...e,
        microUsd: -e.microUsd,
        otherId: self,
      });
}

/** What the agent hears of a set. */
function setTitle(state: Budget.State, lowered: boolean): string {
  const left = Budget.usdDown(Math.max(0, Budget.headroomOf(state) ?? 0));
  const to = Budget.usd(state.budget ?? 0);
  if (!lowered) return "Budget: set to " + to + ", " + left + " to spend";
  return (
    "Budget: lowered to " +
    to +
    (state.exhaustedAt !== null
      ? ", what you had already spent, so nothing more is sent to the model until it's raised. Save your work now"
      : ", " + left + " left. Save your work before it runs out")
  );
}

// ---- Agents

/**
 * POST /budget/give, at the budget an agent hands money on from: out of what's left, written here
 * first, and sent on from here too (`land`), should the giver not get to.
 */
function give(
  access: Account.ContextAccess,
  body: Budget.GiveBody,
  now: number,
): Budget.Given {
  BudgetOps.requireBudgetOf(access, body.giver);
  const { context } = access;
  return (
    BudgetSpendOps.passesOn(context) ??
    BudgetSpendOps.nearer(context, {
      agentId: body.giver,
      chain: body.chain,
    }) ??
    giveHere(context, body, now)
  );
}

function giveHere(
  context: Account.Context,
  { entry, land: sendOn }: Budget.GiveBody,
  now: number,
): Exclude<Budget.Given, Budget.Ask> {
  return context.storage.transactionSync(() => {
    const books = LedgerSql.booksOf(context);
    const out = {
      ...entry,
      at: now,
      microUsd: -entry.microUsd,
      otherId: entry.agentId,
    };
    const was = LedgerSql.selectEntry(context, entry.id);
    if (was === undefined) {
      const left = books.closedAt === null ? Ledger.leftOf(books) : 0;
      if (left !== null && entry.microUsd > left)
        return { allotted: false, short: Math.max(0, left) };
      move(context, [out], now, true);
      if (sendOn)
        queueLand(context, entry.agentId, { ...entry, otherId: books.self });
    } else if (was.microUsd !== out.microUsd || was.agentId !== out.agentId)
      throw keyReused();
    return {
      allotted: true,
      state: Ledger.stateOf(LedgerSql.booksOf(context)),
    };
  });
}

/** Hand money on from the budget this agent spends from (1 call for each passed on to, none for its own). */
async function giveFrom(
  context: Account.Context,
  rid: string,
  entry: Ledger.Entry,
  sendOn: boolean,
): Promise<{
  readonly budgetId: number;
  readonly given: Exclude<Budget.Given, Budget.Ask>;
}> {
  const self = context.entity.accountId;
  const body: Budget.GiveBody = {
    giver: self,
    chain: BudgetOps.treeOf(context).chain,
    entry,
    land: sendOn,
  };
  const asked = await BudgetSpendOps.askBudget<
    Exclude<Budget.Given, Budget.Ask>
  >(context, rid, (access, ref) => BudgetClient.give(access, ref, body));
  return asked === undefined
    ? { budgetId: self, given: giveHere(context, body, Date.now()) }
    : { budgetId: asked.at, given: asked.answer };
}

/**
 * PUT /budget/children/:id: the agent itself hands `amount` of the budget it spends from to an agent it
 * made, or to any agent of its organization not above it when it has agents: write there. That one judges
 * it first (1 call), then the budget writes it out, then it lands (1). Short, nothing moves and what's
 * left is answered.
 */
async function handOn(
  access: Account.ContextAccess,
  childId: number,
  body: Budget.AllotBody,
  now: number,
): Promise<Budget.Allotted> {
  const { context, rid } = access;
  const self = context.entity.accountId;
  BudgetOps.treeOf(context);
  if (!AccountOps.isSelf(access))
    throw forbidden("Only the agent itself hands on its budget");
  if (childId === self)
    throw forbidden("An agent's budget is funded from above it");
  const id = fundingId(self, body.key);
  // On its own seal, so an agent it didn't make can judge it as an agent of its organization.
  const seal = BudgetOps.sealOf(access);
  const { limited } = await BudgetClient.fundable(
    {
      AccountDomain: context.env.AccountDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "budget",
        aud: ["auth"],
        acting: seal === undefined ? { for: self } : { on: seal },
        rid,
      }),
    },
    { accountId: childId },
    { id, ...(body.was === undefined ? {} : { was: body.was }) },
  );
  const entry = Ledger.moneyEntry({
    id,
    kind: limited ? "transfer" : "open",
    at: now,
    microUsd: body.amount,
    agentId: childId,
    byId: self,
  });
  const { budgetId, given } = await giveFrom(context, rid, entry, true);
  if (!given.allotted) return given;
  const child = await send(context, rid, childId, {
    entry: { ...entry, otherId: budgetId },
  });
  return { allotted: true, state: given.state, child };
}

/** POST /budget/fundable: may the agent asking fund this one, and has this one a budget of its own? */
async function fundable(
  access: Account.ContextAccess,
  body: Budget.FundableBody,
  now: number,
): Promise<Budget.Fundable> {
  await BudgetOps.requireAgentFunder(access, now);
  const { context } = access;
  if (context.entity.retiredAt !== null) throw retired();
  LedgerSql.from(context);
  const budget = ownBudget(context);
  if (
    body.was !== undefined &&
    body.was !== budget &&
    LedgerSql.selectEntry(context, body.id) === undefined
  )
    throw changed(budget);
  return { limited: budget !== null };
}

// ---- Making, retiring and moving agents

const shareId = (childId: number): string => "open:" + String(childId);

const madeWithAnother = (): HttpError =>
  invalid(
    "budget: this agent is already being made with another budget; give the same one to finish it",
  );

/** Whether an agent this one is making has had its share written out already (1 call or more, or none). */
async function sharedAlready(
  context: Account.Context,
  rid: string,
  childId: number,
): Promise<boolean> {
  const self = context.entity.accountId;
  const from = LedgerSql.from(context);
  const chain = [self, ...BudgetOps.treeOf(context).chain];
  if (from === self)
    return (
      BudgetSpendOps.nearer(context, { agentId: childId, chain }) !== undefined
    );
  const asked = await BudgetSpendOps.follow<Budget.Standing>(
    context,
    rid,
    from,
    (access, ref) =>
      BudgetClient.askBelow(access, ref, { agentId: childId, chain }),
    { self: childId },
  );
  return asked.at === "here";
}

/**
 * A share for an agent this one is making (tree-ops startMaking): written out of the budget this one
 * spends from before the agent exists, which is constructed with the same entry. The same again changes
 * nothing (`again`: it was recorded before), and another amount is refused. With no amount, it spends
 * from this agent's budget. Whose budget that is.
 */
async function shareMaking(
  access: Account.ContextAccess,
  childId: number,
  share: { readonly amount: number | null; readonly again: boolean },
  now: number,
): Promise<number> {
  const { context, rid } = access;
  const self = context.entity.accountId;
  const { amount } = share;
  if (amount === null) {
    if (share.again && (await sharedAlready(context, rid, childId)))
      throw madeWithAnother();
    return LedgerSql.from(context);
  }
  const { budgetId, given } = await giveFrom(
    context,
    rid,
    Ledger.moneyEntry({
      id: shareId(childId),
      kind: "open",
      at: now,
      microUsd: amount,
      agentId: childId,
      byId: self,
    }),
    false,
  ).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 422)
      throw madeWithAnother();
    throw error;
  });
  if (!given.allotted)
    throw tooMuch(
      "budget: at most " +
        Budget.usd(Math.floor(given.short / 10_000) * 10_000) +
        " now: it comes out of the budget " +
        context.entity.login +
        " spends from, which has no more left",
    );
  return budgetId;
}

/** Take back what shareMaking gave an agent that wasn't made, if it gave any. In the caller's transaction. */
function unshareMaking(
  context: Account.Context,
  childId: number,
  now: number,
): void {
  const self = context.entity.accountId;
  queueLand(
    context,
    LedgerSql.from(context),
    Ledger.moneyEntry({
      id: "undo:" + String(childId),
      kind: "close",
      at: now,
      microUsd: 0,
      agentId: childId,
      byId: self,
    }),
    shareId(childId),
  );
}

/**
 * The budget an agent is made with (its construction, in that stretch): a person's agent its own, with
 * no limit unless it's given an amount; an agent's, its share when it's given one, else `budgetId`, its
 * maker's.
 */
function construct(
  context: Account.Context,
  made: {
    readonly amount: number | null;
    readonly by: number;
    readonly budgetId: number | null;
  },
  now: number,
): void {
  const self = context.entity.accountId;
  const { amount, by } = made;
  const above = isAgentId(by) ? (made.budgetId ?? by) : null;
  LedgerSql.setFrom(
    context.sql,
    self,
    amount === null && above !== null ? above : self,
    now,
  );
  if (amount !== null)
    move(
      context,
      [
        Ledger.moneyEntry({
          id: shareId(self),
          kind: "open",
          at: now,
          microUsd: amount,
          agentId: self,
          otherId: above,
          byId: by,
        }),
      ],
      now,
    );
}

/**
 * At an agent as it retires (tree-ops retire, in its transaction): what's left of its own budget goes to
 * the budget of the agent that made it, and whoever spent from it spends from that one. Other budgets
 * that gave it some hear it's over. A person's agent keeps what's left, whoever gave it.
 */
function close(context: Account.Context, by: number | null, now: number): void {
  const books = LedgerSql.booksOf(context);
  const { self } = books;
  if (LedgerSql.from(context) !== self) return;
  const left = Ledger.leftOf(books);
  const id = "close:" + String(self);
  const ended = Ledger.moneyEntry({
    id,
    kind: "close",
    at: now,
    microUsd: -(left ?? 0),
    agentId: self,
    byId: by,
  });
  if (left !== null && !LedgerSql.append(context, ended)) return;
  const { creatorId } = BudgetOps.treeOf(context);
  const above = isAgentId(creatorId) ? creatorId : null;
  if (left !== null) leaveOthers(context, books, id, above, now);
  if (above === null) return;
  LedgerSql.setFrom(context.sql, self, above, now);
  if (left === null) return;
  queueLand(context, above, {
    ...ended,
    microUsd: left,
    otherId: self,
  });
}

/**
 * Tell each budget that gave this agent some, but `except`, that none of it comes back: it counts what
 * this one still holds as gone.
 */
function leaveOthers(
  context: Account.Context,
  books: Ledger.Books,
  id: string,
  except: number | null,
  now: number,
): void {
  for (const { from } of Ledger.partsOf(books))
    if (from !== null && from !== except)
      queueLand(
        context,
        from,
        Ledger.moneyEntry({
          id: id + ":" + String(from),
          kind: "close",
          at: now,
          microUsd: 0,
          agentId: books.self,
          otherId: books.self,
        }),
      );
}

/** Where an agent's budget goes when it answers to another account (tree-ops rechain, adopt). */
interface Moving {
  readonly creatorId: number;
  /** Its old maker retired, so its money's other end went on too. */
  readonly retired: boolean;
  /** What it spends from now has a limit (limitedNow): moved to a person, it has one of its own, at nothing. */
  readonly limited: boolean;
}

/** Whether the budget this agent spends from has a limit, before it moves to a person (1 call or more). */
async function limitedNow(
  context: Account.Context,
  rid: string,
): Promise<boolean> {
  return (await BudgetSpendOps.standing(context, rid)).state.budget !== null;
}

/**
 * In the transaction that gives this agent another maker: its own money goes with it; with none, it
 * spends from its new maker's budget. Moved up to a person from under a limit, it's stopped until
 * they give it one: it never goes on unbounded because of who it answers to.
 */
function moveTo(context: Account.Context, to: Moving, now: number): void {
  const books = LedgerSql.booksOf(context);
  const { self } = books;
  const { sql } = context;
  const from = LedgerSql.from(context);
  const agent = isAgentId(to.creatorId);
  if (from === self && books.limited) {
    if (!to.retired)
      leaveOthers(context, books, "left:" + crypto.randomUUID(), null, now);
    return;
  }
  if (agent) {
    LedgerSql.setFrom(sql, self, to.creatorId, now);
    return;
  }
  if (from === self) return;
  LedgerSql.setFrom(sql, self, self, now);
  if (to.limited)
    move(
      context,
      [
        Ledger.moneyEntry({
          id: "open:" + crypto.randomUUID(),
          kind: "open",
          at: now,
          microUsd: 0,
          agentId: self,
        }),
      ],
      now,
    );
}

/** In the transaction that gives this agent its maker's new chain: a budget no longer above it isn't its own. */
function followChain(
  context: Account.Context,
  creatorId: number,
  chain: readonly number[],
  now: number,
): void {
  const self = context.entity.accountId;
  const from = LedgerSql.from(context);
  if (from !== self && !chain.includes(from))
    LedgerSql.setFrom(context.sql, self, creatorId, now);
}

export {
  close,
  construct,
  followChain,
  fund,
  fundable,
  give,
  handOn,
  land,
  limitedNow,
  moveTo,
  receive,
  receiveLand,
  setBudget,
  shareMaking,
  unshareMaking,
};
