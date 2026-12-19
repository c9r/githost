/**
 * A board's order, as people steer it. Each issue file's rank (`rank:`, the board's order key) is a
 * number, lower first, as someone would write it by hand ("rank: 3"). Cards with a number come
 * first in a column, by number; cards without one (or with something that isn't a number) follow,
 * in the order the board gave them, and have no place of their own: a move puts a card among the
 * numbered ones. A move writes the shortest number that fits between the card's new neighbors, so
 * it rewrites one file. When none fits (the same gap split some fifty times), it spreads the card
 * and at most two neighbors on each side evenly over the gap around them: a few more files in the
 * same commit, never a count that grows with the column.
 *
 * Rank is one order across every open column (product-head and design-head, 2026-12-15): what's
 * first says what matters most, whatever its state. So a move changes as little of it as it can. A
 * card dropped over another goes just above that one and no higher, a card sent to another column
 * keeps its rank, and only "Move to top" goes above every open card.
 */
/** What ordering reads of a card (lib/record.ts `Card` has these and more). */
type Card = { path: string; column: string | null; rank: string | null };
/** What ordering reads of a board (lib/record.ts `Board`): its columns, each with its cards. */
type Columns<C extends Card> = {
  columns: { value: string | null; count: number; cards: C[] }[];
  /** The column that means closed: its cards are in no one's order. Absent or null: none does. */
  closed?: string | null;
};

/** A rank as a number, or undefined when it isn't one ("3", "-1", "2.5" are; "a", "1e3" aren't). */
export const rankNumber = (rank: string | null): number | undefined =>
  rank !== null && /^-?\d+(\.\d+)?$/.test(rank.trim())
    ? Number(rank)
    : undefined;

/** `x` to `d` decimal places, as a person writes it: no trailing zeros, no "-0". */
function decimal(x: number, d: number): string {
  const s =
    d === 0 ? x.toFixed(0) : x.toFixed(d).replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}
/** The most decimal places a written rank gets: past this, the gap is spread instead. */
const PLACES = 12;

/**
 * The shortest rank strictly between `a` and `b` (undefined: no bound on that side), nearest their
 * middle: a whole number when one fits (between 1 and 5, 3; above 1, 0; below 4, 5), else the
 * fewest decimals (between 3 and 4, 3.5). Undefined when `a` isn't below `b` or nothing short fits.
 */
export function rankBetween(
  a: number | undefined,
  b: number | undefined,
): string | undefined {
  if (a === undefined)
    return b === undefined ? "1" : decimal(Math.ceil(b) - 1, 0);
  if (b === undefined) return decimal(Math.floor(a) + 1, 0);
  if (!(a < b)) return undefined;
  for (let d = 0; d <= PLACES; d++) {
    const s = decimal((a + b) / 2, d);
    const v = Number(s);
    if (a < v && v < b) return s;
  }
  return undefined;
}

/** `n` ranks evenly over the gap between `lo` and `hi` (undefined: open), each as short as all allow. */
function spread(
  lo: number | undefined,
  hi: number | undefined,
  n: number,
): string[] | undefined {
  const from = lo ?? (hi !== undefined ? Math.ceil(hi) - n - 1 : 0);
  const to = hi ?? from + n + 1;
  const at = Array.from(
    { length: n },
    (_, j) => from + ((to - from) * (j + 1)) / (n + 1),
  );
  for (let d = 0; d <= PLACES; d++) {
    const s = at.map((x) => decimal(x, d));
    const v = s.map(Number);
    const rising = v.every((x, j) =>
      j === 0 ? lo === undefined || lo < x : (v[j - 1] ?? x) < x,
    );
    if (rising && (hi === undefined || (v.at(-1) ?? hi) < hi)) return s;
  }
  return undefined;
}

/** How many neighbors on each side a crowded move may renumber. */
const SPREAD = 2;

/**
 * The rank for a card going to position `to` among `ranks` (the other numbered cards' ranks, in
 * order), and any neighbors renumbered to make room, by index into `ranks`. Undefined when even a
 * spread finds no room.
 */
export function slot(
  ranks: number[],
  to: number,
): { rank: string; renumber: { index: number; rank: string }[] } | undefined {
  const rank = rankBetween(ranks[to - 1], ranks[to]);
  if (rank !== undefined) return { rank, renumber: [] };
  const first = Math.max(0, to - SPREAD);
  const end = Math.min(ranks.length, to + SPREAD);
  const s = spread(ranks[first - 1], ranks[end], end - first + 1);
  const mine = s?.[to - first];
  if (s === undefined || mine === undefined) return undefined;
  const renumber: { index: number; rank: string }[] = [];
  for (let i = first; i < end; i++) {
    const r = s[i < to ? i - first : i - first + 1];
    if (r !== undefined) renumber.push({ index: i, rank: r });
  }
  return { rank: mine, renumber };
}

/** A column's cards in the board's order: numbered ones by number (then path), then the rest as given. */
export function ordered<C extends Card>(cards: C[]): C[] {
  const numbered = cards
    .flatMap((c) => {
      const n = rankNumber(c.rank);
      return n !== undefined ? [{ c, n }] : [];
    })
    .sort((x, y) =>
      x.n !== y.n
        ? x.n - y.n
        : x.c.path < y.c.path
          ? -1
          : x.c.path > y.c.path
            ? 1
            : 0,
    )
    .map((x) => x.c);
  return [
    ...numbered,
    ...cards.filter((c) => rankNumber(c.rank) === undefined),
  ];
}
/** What an order across columns reads of a card. */
type Placeable = {
  readonly path: string;
  /** The project whose issue folder holds it; "" the root's. */
  readonly project: string;
  readonly rank: string | null;
};

/** Comparisons in turn, for a sort: the first that tells the two apart, else 0. */
export const firstDifference = (...by: readonly number[]): number =>
  by.find((n) => n !== 0) ?? 0;

/** How deep a project sits: the root 0. */
const depth = (project: string): number =>
  project === "" ? 0 : project.split("/").length;

/**
 * The open cards with a rank, in one order across the columns: by number; then, since each project
 * numbers its own issues from 1, the project nearer the root, whose order is the wider one; then path.
 */
export function inRankOrder<C extends Placeable>(open: readonly C[]): C[] {
  return open
    .flatMap((card) => {
      const n = rankNumber(card.rank);
      return n === undefined ? [] : [{ card, n }];
    })
    .sort((a, b) =>
      firstDifference(
        a.n - b.n,
        depth(a.card.project) - depth(b.card.project),
        a.card.path < b.card.path ? -1 : 1,
      ),
    )
    .map((x) => x.card);
}

/**
 * The cards nothing puts ahead of each other at the top of the order: one, when somebody's order
 * says so; more when only their paths differ (two projects' own first cards), and then no one put
 * either first. None when no open card has a rank.
 */
export function firstsOf<C extends Placeable>(order: readonly C[]): C[] {
  const [top] = order;
  if (top === undefined) return [];
  return order.filter(
    (c) =>
      rankNumber(c.rank) === rankNumber(top.rank) &&
      depth(c.project) === depth(top.project),
  );
}

const numberedOf = <C extends Card>(cards: C[]) =>
  ordered(cards).filter((c) => rankNumber(c.rank) !== undefined);

/** The board with each column in the board's order (the index may order by an older rule for a while). */
export function inOrder<C extends Card, B extends Columns<C>>(board: B): B {
  return {
    ...board,
    columns: board.columns.map((c) => ({ ...c, cards: ordered(c.cards) })),
  };
}

const isOpen = (board: Columns<Card>, column: string | null): boolean =>
  column === null || column !== (board.closed ?? null);

/** The card first of every open one, alone; undefined when none is, or several share first place. */
export function firstOf<C extends Card & Placeable>(
  board: Columns<C>,
): C | undefined {
  const firsts = firstsOf(
    inRankOrder(
      board.columns
        .filter((c) => isOpen(board, c.value))
        .flatMap((c) => c.cards),
    ),
  );
  return firsts.length === 1 ? firsts[0] : undefined;
}

/** The ranks a card in `column` is placed among: every open card's, or the closed column's own. */
const RANKS = new WeakMap<object, number[]>();
function ranksBeside(
  board: Columns<Card>,
  column: string | null,
  card: Card,
): number[] {
  const open = isOpen(board, column);
  const target = board.columns.find((c) => c.value === column);
  // Kept per board: a page asks this of every card for its menu.
  const key: object = open ? board : (target ?? board);
  let all = RANKS.get(key);
  if (all === undefined) {
    all = board.columns
      .filter((c) => (open ? isOpen(board, c.value) : c === target))
      .flatMap((c) => c.cards)
      .flatMap((c) => rankNumber(c.rank) ?? [])
      .sort((x, y) => x - y);
    RANKS.set(key, all);
  }
  const mine = rankNumber(card.rank);
  const at =
    mine !== undefined && isOpen(board, card.column) === open
      ? all.indexOf(mine)
      : -1;
  return at < 0 ? all : all.filter((_, i) => i !== at);
}

/**
 * The rank for `card` at `to` among `others`, the numbered cards of `column` in order. It's the
 * one it has when that fits there; else it goes just above the card below it when it's coming up,
 * or just below the card above it when it's going down, passing no more of the order than that.
 * Neighbors are renumbered only when nothing fits between two numbers.
 */
function rankAt(
  board: Columns<Card>,
  card: Card,
  column: string | null,
  others: Card[],
  to: number,
): { rank: string; renumber: { index: number; rank: string }[] } | undefined {
  const mine = rankNumber(card.rank);
  const ranks = others.map((k) => rankNumber(k.rank) ?? 0);
  const above = ranks[to - 1];
  const below = ranks[to];
  if (
    mine !== undefined &&
    card.rank !== null &&
    (above === undefined || above < mine) &&
    (below === undefined || mine < below)
  )
    return { rank: card.rank, renumber: [] };
  const all = ranksBeside(board, column, card);
  let rank: string | undefined;
  if (below !== undefined && (mine === undefined || mine >= below))
    rank =
      above === below
        ? undefined
        : rankBetween(
            all.findLast((x) => x < below),
            below,
          );
  else if (above !== undefined)
    rank =
      above === below
        ? undefined
        : rankBetween(
            above,
            all.find((x) => x > above),
          );
  else rank = rankBetween(all.at(-1), undefined);
  return rank !== undefined ? { rank, renumber: [] } : slot(ranks, to);
}

/** Where a move sends a card: to the top of every open card, up or down one in its column, to the end of its column's numbered cards, or to another column. */
export type Move =
  | { to: "top" | "up" | "down" | "bottom" }
  | { column: string };

/** Why a drop can't be placed as asked: what it depended on changed since the page was drawn. */
export type Refused = {
  refused: "card" | "after" | "column" | "room" | "same";
};

/**
 * A drop worked out: the card goes into `into`, right after `after` among the numbered cards (null:
 * the top). It depends on two things only, the card and the neighbor it was dropped after; any
 * other card moving meanwhile changes nothing. A neighbor without a number (the unordered tail)
 * puts it after the last numbered card.
 */
export function placeAt(
  board: Columns<Card>,
  path: string,
  into: string | null,
  after: string | null,
): Placed | Refused {
  const from = board.columns.find((c) => c.cards.some((k) => k.path === path));
  const card = from?.cards.find((k) => k.path === path);
  if (from === undefined || card === undefined) return { refused: "card" };
  const target = board.columns.find((c) => c.value === into);
  if (target === undefined || (into === null && card.column !== null))
    return { refused: "column" };
  if (after === path) return { refused: "same" };
  const rest = target.cards.filter((k) => k.path !== path);
  const others = numberedOf(rest);
  let to = 0;
  if (after !== null) {
    const n = ordered(rest).findIndex((k) => k.path === after);
    if (n < 0) return { refused: "after" };
    to = Math.min(n + 1, others.length);
  }
  const moving = target !== from;
  if (!moving) {
    // Where it is now, as `to` counts: the same place is no move.
    const mine = rankNumber(card.rank) !== undefined;
    const at = mine
      ? numberedOf(from.cards).findIndex((k) => k.path === path)
      : others.length;
    if (to === at && mine) return { refused: "same" };
  }
  const room = rankAt(board, card, into, others, to);
  if (room === undefined) return { refused: "room" };
  const before = numberedOf(from.cards).findIndex((k) => k.path === path);
  const said = moving
    ? `Moved to ${titleOf(into)}`
    : to === 0
      ? `Moved to the top of ${titleOf(into)}`
      : before >= 0 && to <= before
        ? "Moved up"
        : "Moved down";
  return {
    column: into,
    rank: room.rank,
    renumber: room.renumber.flatMap((r) => {
      const k = others[r.index];
      return k !== undefined ? [{ path: k.path, rank: r.rank }] : [];
    }),
    after: others[to - 1]?.path ?? null,
    said,
  };
}

/**
 * A move worked out: the card's column and rank to write, neighbors renumbered to make room (in
 * the same commit), the card it now follows (null: the top), and what the menu says it did.
 */
export type Placed = {
  column: string | null;
  /** The rank it has after the move: its own, unwritten, when the move keeps it. */
  rank: string | null;
  renumber: { path: string; rank: string }[];
  after: string | null;
  said: string;
};

/**
 * What a move writes, from the board as it was read: undefined when the card isn't on it, the move
 * goes nowhere (the top card moving up), or there's no room for it.
 */
export function place(
  board: Columns<Card>,
  path: string,
  move: Move,
): Placed | undefined {
  const from = board.columns.find((c) => c.cards.some((k) => k.path === path));
  const card = from?.cards.find((k) => k.path === path);
  if (from === undefined || card === undefined) return undefined;
  if ("column" in move) {
    if (move.column === card.column) return undefined;
    // It keeps its rank: a new state says nothing of how much the card matters.
    const into = board.columns.find((c) => c.value === move.column);
    const there = ordered([
      ...(into?.cards ?? []),
      { ...card, column: move.column },
    ]);
    const n = there.findIndex((k) => k.path === path);
    return {
      column: move.column,
      rank: card.rank,
      renumber: [],
      after: there[n - 1]?.path ?? null,
      said: `Moved to ${titleOf(move.column)}`,
    };
  }
  if (move.to === "top") {
    const all = ranksBeside(board, card.column, card);
    const least = all[0];
    const now = rankNumber(card.rank);
    if (now !== undefined && (least === undefined || now < least))
      return undefined;
    // Alone where top is counted (the open columns, or its own): it's first already.
    const open = isOpen(board, card.column);
    const beside = board.columns
      .filter((c) => (open ? isOpen(board, c.value) : c.value === card.column))
      .reduce((n, c) => n + c.cards.length, 0);
    if (least === undefined && beside <= 1) return undefined;
    const rank = rankBetween(undefined, least);
    return rank !== undefined
      ? {
          column: card.column,
          rank,
          renumber: [],
          after: null,
          said: isOpen(board, card.column)
            ? "Moved to the top of the board"
            : `Moved to the top of ${titleOf(card.column)}`,
        }
      : undefined;
  }
  const mine = rankNumber(card.rank) !== undefined;
  // A card without a number has nowhere to go down to.
  if (!mine && (move.to === "down" || move.to === "bottom")) return undefined;
  const others = numberedOf(from.cards.filter((k) => k.path !== path));
  // Where it stands among the numbered cards: its index, or, without a number, just past the last
  // of them when it's the first card without one (so up passes that last one), else further on.
  const at = mine
    ? numberedOf(from.cards).findIndex((k) => k.path === path)
    : ordered(from.cards).findIndex((k) => k.path === path) === others.length
      ? others.length
      : others.length + 1;
  const to =
    move.to === "bottom"
      ? others.length
      : move.to === "up"
        ? Math.max(0, at - 1)
        : Math.min(others.length, at + 1);
  if (to === at) return undefined;
  const room = rankAt(board, card, card.column, others, to);
  if (room === undefined) return undefined;
  const said =
    move.to === "bottom"
      ? `Moved to the bottom of ${titleOf(card.column)}`
      : move.to === "up"
        ? "Moved up"
        : "Moved down";
  return {
    column: card.column,
    rank: room.rank,
    renumber: room.renumber.flatMap((r) => {
      const k = others[r.index];
      return k !== undefined ? [{ path: k.path, rank: r.rank }] : [];
    }),
    after: others[to - 1]?.path ?? null,
    said,
  };
}

/** A card's column and rank as a move just committed them. */
export type Written = {
  path: string;
  column: string | null;
  rank: string | null;
};

/** How many recent moves a page carries forward: the index catches up within seconds. */
const CARRIED = 12;

/**
 * Recent moves as a page carries them in its URL and its Move forms' action, one `w` each:
 * `<rank>~<column>~<path>` (an empty column is none, and an empty rank is no number). Only well-formed ones, the newest last, at
 * most a dozen.
 */
export const writtenParams = (written: Written[]): [string, string][] =>
  written
    .slice(-CARRIED)
    .map((w) => [
      "w",
      `${rankNumber(w.rank) !== undefined ? (w.rank ?? "").trim() : ""}~${w.column ?? ""}~${w.path}`,
    ]);
export const writtenOf = (params: URLSearchParams): Written[] =>
  params
    .getAll("w")
    .slice(-CARRIED)
    .flatMap((s) => {
      const m = /^((?:-?\d+(?:\.\d+)?)?)~([^~]*)~(.+)$/.exec(s);
      return m?.[1] !== undefined && m[2] !== undefined && m[3] !== undefined
        ? [
            {
              rank: m[1] !== "" ? m[1] : null,
              column: m[2] !== "" ? m[2] : null,
              path: m[3],
            },
          ]
        : [];
    });

/**
 * The moves the board hasn't read yet: while the index catches up with a push (`pending`), it
 * still has cards where they were, so a move commits on top of what the page last drew, which
 * the page carries as `written`. Those that name no card or column of it drop out; once it isn't
 * pending, they all do, since it has read every commit. One the board already says drops out too,
 * unless the page was just written from (`fresh`): a card moved and put back looks the same before
 * the board has read either commit, and dropped then, it would show the first move once that's read.
 */
export function unread<C extends Card>(
  board: Columns<C> & { pending: boolean },
  written: Written[],
  fresh = false,
): Written[] {
  if (!board.pending) return [];
  const cards = new Map(
    board.columns.flatMap((c) => c.cards).map((k) => [k.path, k]),
  );
  const last = new Map(written.map((w) => [w.path, w]));
  return [...last.values()].filter((w) => {
    const k = cards.get(w.path);
    return (
      k !== undefined &&
      board.columns.some((c) => c.value === w.column) &&
      (fresh || k.rank !== w.rank || k.column !== w.column)
    );
  });
}

/**
 * The board with cards where recent commits put them (`unread`), each column in the board's
 * order: the page drawn straight after a move shows it there, and the next move is worked out
 * from there, however soon it comes.
 */
export function withWritten<C extends Card, B extends Columns<C>>(
  board: B,
  written: Written[],
): B {
  if (written.length === 0) return board;
  const at = new Map(written.map((w) => [w.path, w]));
  const all = board.columns
    .flatMap((c) => c.cards)
    .map((k) => {
      const w = at.get(k.path);
      return w !== undefined ? { ...k, column: w.column, rank: w.rank } : k;
    });
  const columns = board.columns.map((c) => {
    const cards = all.filter((k) => k.column === c.value);
    const before = c.cards.length;
    return {
      ...c,
      cards: ordered(cards),
      count: c.count + cards.length - before,
    };
  });
  return { ...board, columns };
}

/** The column that means closed: the state's last value, as the board API says. */
export const closedOf = (board: { closed: string | null }): string | null =>
  board.closed;

/** A column's value as a title ("todo" → "Todo"); the files keep their values. */
export const titleOf = (v: string | null): string =>
  v === null ? "No state" : v.charAt(0).toUpperCase() + v.slice(1);

/** What putFirst reads of a card's history: each commit that changed it, newest first. */
export interface RankChange {
  readonly at: number;
  readonly author: { readonly accountId: number | null };
  readonly changed: Readonly<
    Record<string, { readonly new: string | readonly string[] | null }>
  >;
  readonly created: boolean;
}

/**
 * Who gave a card the rank it has, and when: the newest commit that set it, else the one that filed
 * the card. Null when the history kept doesn't reach either, so the page never credits a guess.
 */
export function putFirst(
  rank: string | null,
  history: readonly RankChange[],
): { readonly at: number; readonly accountId: number | null } | null {
  const set = history.find((h) => h.changed["rank"] !== undefined);
  const by = set ?? history.find((h) => h.created);
  if (by === undefined) return null;
  const now = by.changed["rank"]?.new;
  // A newest change to some other rank means the history is behind the board.
  if (typeof now === "string" && rankNumber(now) !== rankNumber(rank))
    return null;
  return { at: by.at, accountId: by.author.accountId };
}

/** An assignee as written ("@ada" is "ada"). */
const login = (a: string): string => a.replace(/^@/, "");
const same = (a: string, b: string): boolean =>
  login(a).toLowerCase() === login(b).toLowerCase();

/**
 * The board by assignee: a lane for each person or agent with open cards, by name, then "No one
 * assigned" (`who` null) when any card has nobody. Each lane is its assignee's queue: the open
 * column nearest the closed one first (finish what's started before starting more), then the
 * others back to the first, "No state" last; by rank within each. A card with several assignees
 * is in each of their lanes. The closed column's cards aren't queued.
 */
export function lanesOf<C extends Card & { assignees: string[] }>(board: {
  columns: { value: string | null; cards: C[] }[];
  closed: string | null;
}): { who: string | null; cards: C[] }[] {
  const open = board.columns.filter((c) => c.value !== board.closed);
  const queue = [
    ...open.filter((c) => c.value !== null).reverse(),
    ...open.filter((c) => c.value === null),
  ].flatMap((c) => ordered(c.cards));
  const names = new Map<string, string>();
  for (const k of queue)
    for (const a of k.assignees)
      if (!names.has(login(a).toLowerCase()))
        names.set(login(a).toLowerCase(), login(a));
  const lanes = [...names.values()]
    .sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }))
    .map((who) => ({
      who: who as string | null,
      cards: queue.filter((k) => k.assignees.some((a) => same(a, who))),
    }));
  const nobody = queue.filter((k) => k.assignees.length === 0);
  return nobody.length > 0 ? [...lanes, { who: null, cards: nobody }] : lanes;
}

/**
 * The assignees after moving a card from `from`'s lane (null: "No one assigned") to `to`'s: `from`
 * gives way to `to`, everyone else stays. Undefined when it changes nothing.
 */
export function reassigned(
  assignees: string[],
  from: string | null,
  to: string,
  /** The board's names, so a lane called `builder-7` takes `ines/builder-7` as written. */
  names?: AssigneeNames,
): string[] | undefined {
  const one = (a: string, b: string) =>
    names === undefined ? same(a, b) : same(names.name(a), names.name(b));
  if (assignees.some((a) => one(a, to))) return undefined;
  const kept =
    from === null ? assignees : assignees.filter((a) => !one(a, from));
  return [...kept.map(login), login(to)];
}

/** The board with one card's assignees as a commit just wrote them, for the page drawn straight after. */
export function withAssignees<
  C extends Card & { assignees: string[] },
  B extends { columns: { cards: C[] }[] },
>(board: B, path: string, assignees: string[]): B {
  return {
    ...board,
    columns: board.columns.map((c) => ({
      ...c,
      cards: c.cards.map((k) => (k.path === path ? { ...k, assignees } : k)),
    })),
  };
}

/**
 * One name for each account a board's assignees name. An issue file may name an agent bare
 * (`builder-7`) or by its login (`ines/builder-7`); when every login on the board with that name
 * has the same owner, they're one account, called by its name (`builder-7`), as old main's board
 * called it. Two owners' agents of the same name stay apart, each by its login. A person's login
 * has no "/", so it's its own name. Case aside and a leading "@" allowed, as everywhere here.
 *
 * `name` is what the board draws, groups and lists; `forms` is every way the board writes that
 * account, so `assignee:` matches whichever form the query uses.
 */
export interface AssigneeNames {
  name(a: string): string;
  forms(name: string): string[];
}
export function assigneeNames(written: readonly string[]): AssigneeNames {
  const short = (a: string) => login(a).slice(login(a).lastIndexOf("/") + 1);
  const byShort = new Map<string, string[]>();
  for (const a of written) {
    const k = short(a).toLowerCase();
    const seen = byShort.get(k) ?? [];
    if (!seen.some((s) => same(s, a))) seen.push(login(a));
    byShort.set(k, seen);
  }
  const names = new Map<string, string>();
  const forms = new Map<string, string[]>();
  for (const group of byShort.values()) {
    const owners = new Set(
      group
        .filter((a) => a.includes("/"))
        .map((a) => a.slice(0, a.lastIndexOf("/")).toLowerCase()),
    );
    if (owners.size <= 1) {
      // One account: called by its name as the board writes it bare, else as its login ends.
      const name = group.find((a) => !a.includes("/")) ?? short(group[0]!);
      for (const a of group) names.set(a.toLowerCase(), name);
      forms.set(name.toLowerCase(), [...new Set([name, ...group])]);
    } else
      for (const a of group) {
        names.set(a.toLowerCase(), a);
        forms.set(a.toLowerCase(), [a]);
      }
  }
  return {
    name: (a) => names.get(login(a).toLowerCase()) ?? login(a),
    forms: (n) => forms.get(login(n).toLowerCase()) ?? [login(n)],
  };
}

/** An account a written name is: its whole login, which with its kind is what its mark is drawn from. */
export interface Account {
  login: string;
  kind: "user" | "agent";
  /** An agent whose credentials are revoked: assigned, it can do nothing until it's restored. */
  revoked?: true;
}
export type Named = (name: string) => Account | undefined;

/** The account `name` (as `names` calls it) is: the login the page itself writes for it, else `named`'s. */
export function accountOf(
  name: string,
  names: AssigneeNames,
  named: Named,
): Account | undefined {
  const written = names.forms(name).find((f) => f.includes("/"));
  return written !== undefined
    ? (named(written) ?? { login: written, kind: "agent" })
    : named(name);
}

/** What an assignee's mark is drawn from: its account, or its bare name, known to be nobody's. */
export const markOf = (
  name: string,
  account: Account | undefined,
): { name: string; kind: "user" | "agent" | "unknown" } => ({
  name: account?.login ?? name,
  kind: account?.kind ?? "unknown",
});

/** Every assignee a board's cards name, as written. */
export const assigneesOf = (board: {
  columns: { cards: { assignees: string[] }[] }[];
}): string[] =>
  board.columns.flatMap((c) => c.cards.flatMap((k) => k.assignees));

/** The board with each card's assignees by `names` (one account once), for drawing and grouping. */
export function namedAssignees<
  C extends Card & { assignees: string[] },
  B extends { columns: { cards: C[] }[] },
>(
  board: B,
  names: AssigneeNames,
  /** The account each name is, for its mark. */
  named: Named = () => undefined,
): B {
  return {
    ...board,
    columns: board.columns.map((c) => ({
      ...c,
      cards: c.cards.map((k) => ({
        ...k,
        assignees: [...new Set(k.assignees.map((a) => names.name(a)))],
        assignee_accounts: Object.fromEntries(
          k.assignees.map((a) => [
            names.name(a),
            accountOf(names.name(a), names, named),
          ]),
        ),
      })),
    })),
  };
}
