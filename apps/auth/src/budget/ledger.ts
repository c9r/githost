// A budget's ledger, added up. Pure: the rows come from ledger-sql.ts, in the order they happened.
//
// A ledger is at the budget's own agent. Money in is positive, money handed on or spent negative, so
// what's left is the sum. Everything a page says of a budget (what was handed on, what each agent or
// issue took, how fast it goes) is worked out here from the same rows, and kept nowhere else.
import * as Prices from "../usage/prices.ts";
import * as Budget from "./budget.ts";

const DAY_MS = 86_400_000;
/** Spending is summed in slots this long, and its pace is read from them. */
const SLOT_MS = 300_000;
/** The slots the pace by the hour is taken over: the latest hour it was working. */
const HOUR_SLOTS = 12;
/** The slots in a day. */
const DAY_SLOTS = 288;

/** A row of the ledger (migrations/ledger/0001-ledger.sql). */
interface LedgerEntry {
  readonly id: string;
  readonly kind: "open" | "transfer" | "close" | "spend";
  readonly at: number;
  readonly microUsd: number;
  readonly agentId: number;
  readonly otherId: number | null;
  readonly byId: number | null;
  readonly session: string | null;
  readonly goal: string | null;
  readonly rule: string | null;
  readonly model: string | null;
  readonly uncached: number;
  readonly cached: number;
  readonly output: number;
}

/** A spend: what one model cost an agent, in a call or a turn. */
interface LedgerSpend extends LedgerEntry {
  readonly kind: "spend";
  readonly model: string;
}

/** What an agent used on one day in one session, for one goal and rule, on one model. */
interface LedgerUsed {
  readonly day: string;
  readonly agentId: number;
  readonly session: string | null;
  readonly goal: string | null;
  readonly rule: string | null;
  readonly model: string;
  microUsd: number;
  uncached: number;
  cached: number;
  output: number;
  firstAt: number;
  lastAt: number;
}

/** An agent's share of this budget, as it was given and taken back. */
interface LedgerShare {
  /** What it holds now of what was given it: negative, since it left here. */
  net: number;
  /** The entry that gave it a limit of its own; null: it has none from here, or it ended. */
  open: LedgerEntry | null;
}

/** A ledger's sums, kept up as entries are added. */
interface LedgerBooks {
  readonly self: number;
  /** Every entry but the spends, oldest first. */
  readonly money: LedgerEntry[];
  readonly used: Map<string, LedgerUsed>;
  readonly shares: Map<number, LedgerShare>;
  /** Spent by slot (SLOT_MS), by its start. */
  readonly slots: Map<number, number>;
  /** Somebody put money in, or a limit on: without, there's none to reach. */
  limited: boolean;
  /** Its agent retired, and what was left went on: nothing more is spent from it. */
  closedAt: number | null;
  /** Its own money, before anything spent or handed on. */
  given: number;
  /**
   * What agents were given and took with them or spent, of shares that have ended. What one hands on
   * before it retires is in here until that one's comes back too.
   */
  gone: number;
  /** What agents sent back beyond what was given from here. */
  back: number;
  spent: number;
  /** Everything added up, its close left out. */
  sum: number;
  /** Since when nothing has been left; null while something is. */
  exhaustedAt: number | null;
  /** When money last came in: that it's spent is said once until it does again. */
  fundedAt: number;
  /**
   * When money last came in and left it no longer running low, at each horizon: that it's low is said
   * once until then, so a sum too small to change it isn't news.
   */
  readonly eased: { soon: number; day: number };
  /** The oldest spend not yet closed into its day; null: none. */
  openSince: number | null;
  /**
   * Who was last asked about its running low, and for which money (eased). Forgotten when the
   * object sleeps, and then they're asked again: whoever hears it hears it once (budget-low-ops.ts).
   */
  readonly asked: { soon: number | null; day: number | null; dayAt: number };
}

/** A day's total, closed (ledger-sql.ts closeDays): its id starts so. */
const CLOSED = "day:";

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

function newBooks(self: number): LedgerBooks {
  return {
    self,
    money: [],
    used: new Map(),
    shares: new Map(),
    slots: new Map(),
    limited: false,
    closedAt: null,
    given: 0,
    gone: 0,
    back: 0,
    spent: 0,
    sum: 0,
    exhaustedAt: null,
    fundedAt: 0,
    eased: { soon: 0, day: 0 },
    openSince: null,
    asked: { soon: null, day: null, dayAt: 0 },
  };
}

function shareOf(books: LedgerBooks, agentId: number): LedgerShare {
  const was = books.shares.get(agentId);
  if (was !== undefined) return was;
  const share: LedgerShare = { net: 0, open: null };
  books.shares.set(agentId, share);
  return share;
}

function addSpend(books: LedgerBooks, e: LedgerEntry): void {
  const microUsd = -e.microUsd;
  const day = dayOf(e.at);
  const model = e.model ?? "";
  const key = JSON.stringify([
    day,
    e.agentId,
    e.session,
    e.goal,
    e.rule,
    model,
  ]);
  const was = books.used.get(key);
  if (was === undefined)
    books.used.set(key, {
      day,
      agentId: e.agentId,
      session: e.session,
      goal: e.goal,
      rule: e.rule,
      model,
      microUsd,
      uncached: e.uncached,
      cached: e.cached,
      output: e.output,
      firstAt: e.at,
      lastAt: e.at,
    });
  else {
    was.microUsd += microUsd;
    was.uncached += e.uncached;
    was.cached += e.cached;
    was.output += e.output;
    was.firstAt = Math.min(was.firstAt, e.at);
    was.lastAt = Math.max(was.lastAt, e.at);
  }
  books.spent += microUsd;
  if (e.id.startsWith(CLOSED)) return;
  const slot = Math.floor(e.at / SLOT_MS) * SLOT_MS;
  books.slots.set(slot, (books.slots.get(slot) ?? 0) + microUsd);
  if (books.openSince === null || e.at < books.openSince)
    books.openSince = e.at;
}

/** Add one entry to the sums. An entry of this ledger's own money, or of an agent's share of it. */
function add(books: LedgerBooks, e: LedgerEntry): void {
  if (e.kind === "spend") addSpend(books, e);
  else {
    books.money.push(e);
    if (e.agentId === books.self) {
      if (e.kind === "close") {
        books.closedAt = e.at;
        return;
      }
      if (e.kind === "open") books.limited = true;
      books.given += e.microUsd;
    } else {
      const share = shareOf(books, e.agentId);
      share.net += e.microUsd;
      if (e.kind === "open") share.open = e;
      if (e.kind === "close" || share.net > 0) {
        // What it was given and didn't bring back is gone; what it brings beyond that was gone
        // before, with an agent that had handed it on, or else is money in.
        const found = Math.min(books.gone, Math.max(0, share.net));
        books.gone += Math.max(0, -share.net) - found;
        books.back += Math.max(0, share.net) - found;
        share.net = 0;
        if (e.kind === "close") share.open = null;
      }
    }
  }
  books.sum += e.microUsd;
  const left = leftOf(books);
  books.exhaustedAt =
    left !== null && left <= 0 ? (books.exhaustedAt ?? e.at) : null;
  if (e.kind === "spend" || e.microUsd <= 0) return;
  books.fundedAt = Math.max(books.fundedAt, e.at);
  const low = Budget.lowOf(stateOf(books), paceOf(books, e.at));
  if (!low.soon) books.eased.soon = books.fundedAt;
  if (!low.day) books.eased.day = books.fundedAt;
}

/** What's left to spend or hand on; null: no limit. Its agent's retirement doesn't change it. */
const leftOf = (books: LedgerBooks): number | null =>
  books.limited ? books.sum : null;

/** Since when nothing may be spent from it: nothing left, or its agent retired; null while it may. */
const spentAt = (books: LedgerBooks): number | null =>
  books.closedAt ?? books.exhaustedAt;

/** The budget as it's shown: left = budget − spent − allotted. */
function stateOf(books: LedgerBooks): Budget.State {
  let allotted = 0;
  for (const { net } of books.shares.values()) allotted += Math.max(0, -net);
  const unpriced = new Set<string>();
  for (const { model } of books.used.values())
    if (model !== "" && !Prices.priceOf(model).known) unpriced.add(model);
  return {
    budget: books.limited ? books.given + books.back : null,
    spent: books.spent + books.gone,
    allotted,
    unpriced: [...unpriced].slice(0, Budget.MAX_UNPRICED),
    exhaustedAt: books.exhaustedAt,
  };
}

/** How fast it's going: each slot it was spent from in the last day, newest first. */
function paceOf(books: LedgerBooks, now: number): Budget.Pace {
  const from = now - DAY_SLOTS * SLOT_MS;
  const slots: [number, number][] = [];
  for (const [at, microUsd] of books.slots)
    if (at > from) slots.push([at, microUsd]);
    else books.slots.delete(at);
  slots.sort((a, b) => b[0] - a[0]);
  return paceOfSlots(slots.map(([, microUsd]) => microUsd));
}

/** The pace slots show, newest first, none older than a day. */
function paceOfSlots(slots: readonly number[]): Budget.Pace {
  const hour = slots.slice(0, HOUR_SLOTS);
  const sum = (a: readonly number[]): number => a.reduce((s, m) => s + m, 0);
  return {
    perHour:
      hour.length === 0
        ? 0
        : Math.round((sum(hour) / hour.length) * HOUR_SLOTS),
    lastDay: sum(slots),
  };
}

/** What one agent has used from it, by any of its groups `keep` lets through. */
function usedBy(
  books: LedgerBooks,
  agentId: number,
  keep: (u: LedgerUsed) => boolean = () => true,
): LedgerUsed[] {
  return [...books.used.values()].filter(
    (u) => u.agentId === agentId && keep(u),
  );
}

/** A part of the budget's own money, by the budget it came out of. */
interface LedgerPart {
  /** Where it came from, and goes back to; null: people. */
  readonly from: number | null;
  /** The agent that last gave some from there; null: people. */
  readonly by: number | null;
  readonly microUsd: number;
  readonly since: number;
}

/** Whose money it is now, oldest first: what came from each, less what went back. */
function partsOf(books: LedgerBooks): LedgerPart[] {
  const parts = new Map<number | null, LedgerPart>();
  for (const e of books.money) {
    if (e.agentId !== books.self || e.kind === "close") continue;
    const was = parts.get(e.otherId);
    parts.set(e.otherId, {
      from: e.otherId,
      by:
        e.otherId === null
          ? null
          : e.microUsd > 0 || was === undefined
            ? (e.byId ?? e.otherId)
            : was.by,
      microUsd: (was?.microUsd ?? 0) + e.microUsd,
      since: was?.since ?? e.at,
    });
  }
  return [...parts.values()];
}

/** What a lowering takes, and from whom. */
interface LedgerTaken {
  readonly part: LedgerPart;
  readonly microUsd: number;
}

/**
 * Take up to `amount` of the parts `may` allows: people's first, then the agents', newest first. What
 * they don't hold isn't taken.
 */
function take(
  parts: readonly LedgerPart[],
  amount: number,
  may: (part: LedgerPart) => boolean,
): LedgerTaken[] {
  let rest = Math.max(0, amount);
  return parts
    .filter((p) => may(p) && p.microUsd > 0)
    .sort((a, b) =>
      a.from === null ? -1 : b.from === null ? 1 : b.since - a.since,
    )
    .flatMap((part) => {
      const microUsd = Math.min(part.microUsd, rest);
      rest -= microUsd;
      return microUsd > 0 ? [{ part, microUsd }] : [];
    });
}

/** The ledger as a page reads it: each movement of money, and what each agent spent in a session on a day. */
function linesOf(books: LedgerBooks): Budget.Line[] {
  const spends = new Map<string, LedgerEntry>();
  for (const u of books.used.values()) {
    const id = JSON.stringify([u.day, u.agentId, u.session]);
    const was = spends.get(id);
    spends.set(id, {
      id: "spend:" + id,
      kind: "spend",
      at: Math.max(was?.at ?? 0, u.lastAt),
      microUsd: (was?.microUsd ?? 0) - u.microUsd,
      agentId: u.agentId,
      otherId: null,
      byId: null,
      session: u.session,
      goal: null,
      rule: null,
      model: null,
      uncached: (was?.uncached ?? 0) + u.uncached,
      cached: (was?.cached ?? 0) + u.cached,
      output: (was?.output ?? 0) + u.output,
    });
  }
  const rows = [...books.money, ...spends.values()].sort((a, b) =>
    a.at !== b.at ? a.at - b.at : a.id < b.id ? -1 : 1,
  );
  // Each told with the budget before and after it, so a page of it explains itself.
  const running = newBooks(books.self);
  let before: Budget.After | null = null;
  return rows.map((e) => {
    add(running, e);
    const { budget, spent, allotted } = stateOf(running);
    const after = { budget, spent, allotted };
    const line = lineOf(books.self, e, after, before);
    before = after;
    return line;
  });
}

/** What an entry is called on a page. */
function kindOf(self: number, e: LedgerEntry): Budget.Kind {
  if (e.kind === "spend") return "spend";
  if (e.agentId === self) {
    if (e.kind === "open") return "set";
    if (e.kind === "close") return "return";
    if (e.microUsd >= 0) return "fund";
    return e.otherId === null ? "set" : "return";
  }
  if (e.kind === "close") return "returned";
  return e.microUsd > 0 ? "release" : "allot";
}

function lineOf(
  self: number,
  e: LedgerEntry,
  after: Budget.After,
  before: Budget.After | null,
): Budget.Line {
  const kind = kindOf(self, e);
  return {
    id: e.id,
    at: e.at,
    kind,
    amount: kind === "set" ? (after.budget ?? 0) : Math.abs(e.microUsd),
    by: e.byId,
    other:
      e.agentId === self ? (e.kind === "spend" ? null : e.otherId) : e.agentId,
    session: e.session,
    uncached: e.uncached,
    cached: e.cached,
    output: e.output,
    ...after,
    before: kind === "spend" ? null : before,
  };
}

/** An entry with no spend in it. */
function moneyEntry(
  e: Pick<LedgerEntry, "id" | "at" | "microUsd" | "agentId"> & {
    readonly kind: "open" | "transfer" | "close";
    readonly otherId?: number | null;
    readonly byId?: number | null;
  },
): LedgerEntry {
  return {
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
  };
}

export type {
  LedgerBooks as Books,
  LedgerEntry as Entry,
  LedgerPart as Part,
  LedgerSpend as Spend,
  LedgerTaken as Taken,
  LedgerUsed as Used,
};
export {
  CLOSED,
  DAY_MS,
  SLOT_MS,
  add,
  dayOf,
  leftOf,
  linesOf,
  moneyEntry,
  newBooks,
  paceOf,
  paceOfSlots,
  partsOf,
  spentAt,
  stateOf,
  take,
  usedBy,
};
