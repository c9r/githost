// The merged reads' merge (org-views-design.md, pull reads): each source's page, ranked by that
// source for the reader, merged into one page in the list's order, and a compound cursor that
// keeps each source's own position. No I/O: the root hands it the pages.
//
// A page takes an item only where no source could still hold one before it. A source that has
// more (its cursor isn't null) is known only up to where its scan stopped, so nothing past the
// nearest such frontier is taken; the next read resumes each source after the last item taken
// from it, so nothing is skipped and nothing repeats.
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryNarrow from "../tenant/directory/directory-narrow.ts";
import type * as Directory from "../tenant/directory/directory.ts";
import type * as Feed from "../tenant/feed/feed.ts";
import type * as Reviews from "../tenant/reviews/reviews.ts";
import type * as Reads from "./reads.ts";

/** A source's position: its own cursor, null to start, or "end" once it has nothing more. */
type Position = string | null;
const END = "end";

/** The compound cursor: each source's position, by tenant id. */
type Positions = ReadonlyMap<number, Position>;

const gone = (): never => {
  throw new HttpError({
    status: 400,
    type: "contract",
    message: "cursor is not one this read gave",
  });
};

/** `c1.` and base64url of `[[tenantId, position], …]`. */
function encodeCursor(positions: Positions): string | null {
  const entries = [...positions].filter(([, p]) => p !== END);
  if (entries.length === 0) return null;
  const json = JSON.stringify([...positions]);
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(json)));
  return (
    "c1." + b64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
  );
}

function decodeCursor(cursor: string | null): Positions {
  if (cursor === null) return new Map();
  if (!cursor.startsWith("c1.")) return gone();
  let v: unknown;
  try {
    const b64 = cursor.slice(3).replaceAll("-", "+").replaceAll("_", "/");
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    v = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return gone();
  }
  if (!Array.isArray(v)) return gone();
  const out = new Map<number, Position>();
  for (const e of v) {
    if (!Array.isArray(e) || e.length !== 2) return gone();
    const id: unknown = e[0];
    const p: unknown = e[1];
    if (typeof id !== "number" || !(p === null || typeof p === "string"))
      return gone();
    out.set(id, p);
  }
  return out;
}

/** An order: a sort key per item, compared field by field; the first field decides direction. */
type Key = readonly (string | number)[];

function compare(a: Key, b: Key, desc: boolean): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const c = x < y ? -1 : 1;
    return desc ? -c : c;
  }
  return 0;
}

/** How one kind merges: its items' keys, the key a source's cursor stands at, a cursor after an item. */
interface Order<T> {
  readonly desc: boolean;
  key(item: T): Key;
  /** Where a source's scan stopped, from its own cursor. */
  at(cursor: string): Key;
  /** The source's cursor resuming after `item`. */
  after(item: T): string;
}

/** Repositories by name, case-insensitive (each source's `name` keyset: `name.asc.<id>.<name_lc>`). */
const REPOS: Order<Directory.RepoEntry> = {
  desc: false,
  key: (r) => [r.name.toLowerCase(), r.repoId],
  at(cursor) {
    const [, , id, ...rest] = cursor.split(".");
    const repoId = Number(id);
    return Number.isSafeInteger(repoId) ? [rest.join("."), repoId] : gone();
  },
  after: (r) => "name.asc." + String(r.repoId) + "." + r.name.toLowerCase(),
};

/** Repositories by last update, newest first (each source's `updated.desc.<id>.<updatedAt>`). */
const RECENT: Order<Directory.RepoEntry> = {
  desc: true,
  key: (r) => [r.updatedAt, r.repoId],
  at(cursor) {
    const [sort, direction, id, at] = cursor.split(".");
    const repoId = Number(id);
    const updatedAt = Number(at);
    return sort === "updated" &&
      direction === "desc" &&
      Number.isSafeInteger(repoId) &&
      Number.isSafeInteger(updatedAt)
      ? [updatedAt, repoId]
      : gone();
  },
  after: (r) => "updated.desc." + String(r.repoId) + "." + String(r.updatedAt),
};

/**
 * Repositories by last push, newest first (each source's `pushed.desc.<id>.<pushedAt>`, where a
 * repository never pushed stands at 0, so it sorts last).
 */
const PUSHED: Order<Directory.RepoEntry> = {
  desc: true,
  key: (r) => [r.pushedAt ?? 0, r.repoId],
  at(cursor) {
    const [sort, direction, id, at] = cursor.split(".");
    const repoId = Number(id);
    const pushedAt = Number(at);
    return sort === "pushed" &&
      direction === "desc" &&
      Number.isSafeInteger(repoId) &&
      Number.isSafeInteger(pushedAt)
      ? [pushedAt, repoId]
      : gone();
  },
  after: (r) =>
    "pushed.desc." + String(r.repoId) + "." + String(r.pushedAt ?? 0),
};

/** Reviews by last update, newest first (each source's keyset: `<updatedAt>.<repoId>.<number>`). */
const REVIEWS: Order<Reviews.Listed> = {
  desc: true,
  key: (r) => [r.updatedAt, r.repoId, r.number],
  at(cursor) {
    const parts = cursor.split(".").map(Number);
    return parts.length === 3 && parts.every(Number.isSafeInteger)
      ? parts
      : gone();
  },
  after: (r) =>
    String(r.updatedAt) + "." + String(r.repoId) + "." + String(r.number),
};

/**
 * Open pull requests, the longest waiting first (each source's keyset:
 * `waiting.<waitingSince>.<repoId>.<number>`).
 */
const WAITING: Order<Reviews.Listed> = {
  desc: false,
  key: (r) => [r.waitingSince ?? 0, r.repoId, r.number],
  at(cursor) {
    const [w, ...rest] = cursor.split(".");
    const parts = rest.map(Number);
    return w === "waiting" &&
      parts.length === 3 &&
      parts.every(Number.isSafeInteger)
      ? parts
      : gone();
  },
  after: (r) =>
    "waiting." +
    String(r.waitingSince ?? 0) +
    "." +
    String(r.repoId) +
    "." +
    String(r.number),
};

/**
 * Search matches for the words `q`, in directory-narrow.ts's order: tier by how the name meets the
 * words, then pushed newest first, then id. Each source keys a match from its own row exactly as the
 * merge does here, so every source agrees (each source's keyset: `<tier>.<pushedAt>.<repoId>`).
 */
function searchOrder(q: string): Order<Directory.RepoEntry> {
  return {
    desc: false,
    key: (r) => [
      DirectoryNarrow.searchTier(q, r.name),
      -(r.pushedAt ?? 0),
      r.repoId,
    ],
    at(cursor) {
      const k = DirectoryNarrow.searchKeyOf(cursor);
      return k === undefined ? gone() : [k.tier, -k.pushedAt, k.repoId];
    },
    after: (r) => DirectoryNarrow.searchCursor(q, r),
  };
}

/** One source's page as the merge sees it. */
interface SourcePage<T> {
  readonly tenantId: number;
  readonly items: readonly T[];
  /** The source's own next cursor; null when it has nothing past this page. */
  readonly cursor: string | null;
}

/**
 * Merge `pages` into at most `limit` items, and each source's next position. `before` is each
 * source's position going in, kept for one that answered nothing or wasn't read.
 */
function mergePages<T>(
  order: Order<T>,
  pages: readonly SourcePage<T>[],
  before: Positions,
  limit: number,
): { readonly items: T[]; readonly positions: Map<number, Position> } {
  // The nearest frontier among sources that have more: nothing past it is safe to take.
  let frontier: Key | null = null;
  for (const p of pages) {
    if (p.cursor === null) continue;
    const k = order.at(p.cursor);
    if (frontier === null || compare(k, frontier, order.desc) < 0) frontier = k;
  }
  const all = pages.flatMap((p) =>
    p.items.map((item) => ({ tenantId: p.tenantId, item })),
  );
  all.sort((a, b) =>
    compare(
      [...order.key(a.item), a.tenantId],
      [...order.key(b.item), b.tenantId],
      order.desc,
    ),
  );
  const taken = all
    .filter(
      (x) =>
        frontier === null ||
        compare(order.key(x.item), frontier, order.desc) <= 0,
    )
    .slice(0, limit);
  const positions = new Map<number, Position>(before);
  for (const p of pages) {
    const mine = taken.filter((x) => x.tenantId === p.tenantId);
    const last = mine.at(-1);
    if (mine.length === p.items.length)
      // All of this page: the source's own cursor (past rows it scanned and the reader can't see).
      positions.set(p.tenantId, p.cursor ?? END);
    else if (last !== undefined)
      positions.set(p.tenantId, order.after(last.item));
    // Nothing taken, and never read before: it starts here next time, not done.
    else if (!positions.has(p.tenantId)) positions.set(p.tenantId, null);
  }
  return { items: taken.map((x) => x.item), positions };
}

/**
 * Events, newest first. Each source pages its feed by seq, newest first, but an event's `at` is
 * the time its stream gave it, not when the Tenant appended it, so `at` needn't fall as seq does.
 * The merge orders by each source's running floor: an event's effective time is the least `at`
 * of it and everything its source answered before it. That falls with seq by construction, so the
 * keyset holds across sources (nothing skipped, nothing repeated), and an event that arrived late
 * shows where its source delivered it, no later than the events after it. A position is
 * `<seq>:<floor>`: the source's own cursor and its floor so far.
 */
function eventsCursor(position: Position): string | null {
  if (position === null) return null;
  const i = position.indexOf(":");
  return i === -1 ? gone() : position.slice(0, i);
}

function floorOf(position: Position | undefined): number {
  if (position === undefined || position === null)
    return Number.POSITIVE_INFINITY;
  const f = Number(position.slice(position.indexOf(":") + 1));
  return Number.isSafeInteger(f) ? f : gone();
}

function mergeEvents(
  pages: readonly SourcePage<Feed.Item>[],
  before: Positions,
  limit: number,
): {
  readonly items: Reads.MergedEvent[];
  readonly positions: Map<number, Position>;
} {
  let frontier: Key | null = null;
  const all: { key: Key; floor: number; event: Reads.MergedEvent }[] = [];
  for (const p of pages) {
    let floor = floorOf(before.get(p.tenantId));
    for (const item of p.items) {
      floor = Math.min(floor, item.at);
      all.push({
        key: [floor, p.tenantId, item.seq],
        floor,
        event: { ...item, tenantId: p.tenantId },
      });
    }
    if (p.cursor !== null) {
      const k: Key = [floor, p.tenantId, Number(p.cursor)];
      if (frontier === null || compare(k, frontier, true) < 0) frontier = k;
    }
  }
  all.sort((a, b) => compare(a.key, b.key, true));
  const taken = all
    .filter((x) => frontier === null || compare(x.key, frontier, true) <= 0)
    .slice(0, limit);
  const positions = new Map<number, Position>(before);
  for (const p of pages) {
    const mine = taken.filter((x) => x.event.tenantId === p.tenantId);
    const last = mine.at(-1);
    if (mine.length === p.items.length) {
      const floor = last?.floor ?? floorOf(before.get(p.tenantId));
      positions.set(
        p.tenantId,
        p.cursor === null
          ? END
          : p.cursor +
              ":" +
              String(Number.isFinite(floor) ? floor : Number.MAX_SAFE_INTEGER),
      );
    } else if (last !== undefined)
      positions.set(
        p.tenantId,
        String(last.event.seq) + ":" + String(last.floor),
      );
    else if (!positions.has(p.tenantId)) positions.set(p.tenantId, null);
  }
  return { items: taken.map((x) => x.event), positions };
}

/**
 * The tail: what each source added after its position, oldest first. As with the pages, `at` needn't
 * rise with seq, so the merge orders by each source's running ceiling of `at` within this read: it
 * rises with seq by construction, so a source with more to read (one that stopped at its scan or
 * page limit) bounds what's safe to take. A position is the source's last seq read (as a string).
 * The page's `cursor` says whether it has more; its `head`, where it stopped scanning.
 */
function mergeTail(
  pages: readonly (SourcePage<Feed.Item> & { readonly head: number })[],
  before: Positions,
  limit: number,
): {
  readonly items: Reads.MergedEvent[];
  readonly positions: Map<number, Position>;
} {
  let frontier: Key | null = null;
  const all: { key: Key; event: Reads.MergedEvent }[] = [];
  for (const p of pages) {
    let ceiling = Number.NEGATIVE_INFINITY;
    for (const item of p.items) {
      ceiling = Math.max(ceiling, item.at);
      all.push({
        key: [ceiling, p.tenantId, item.seq],
        event: { ...item, tenantId: p.tenantId },
      });
    }
    if (p.cursor !== null) {
      const k: Key = [ceiling, p.tenantId, p.head];
      if (frontier === null || compare(k, frontier, false) < 0) frontier = k;
    }
  }
  all.sort((a, b) => compare(a.key, b.key, false));
  const taken = all
    .filter((x) => frontier === null || compare(x.key, frontier, false) <= 0)
    .slice(0, limit);
  const positions = new Map<number, Position>(before);
  for (const p of pages) {
    const mine = taken.filter((x) => x.event.tenantId === p.tenantId);
    const last = mine.at(-1);
    if (mine.length === p.items.length)
      positions.set(p.tenantId, String(p.head));
    else if (last !== undefined)
      positions.set(p.tenantId, String(last.event.seq));
  }
  return { items: taken.map((x) => x.event), positions };
}

/** A tail position's seq. */
function tailSeq(position: Position | undefined): number {
  const n = Number(position);
  return position !== undefined &&
    position !== null &&
    Number.isSafeInteger(n) &&
    n >= 0
    ? n
    : gone();
}

/** The items a source's pull answered for `kind`. */
function itemsOf<T>(
  page: Feed.PullAnswer,
  pick: (p: Feed.PullAnswer) => readonly T[] | undefined,
): readonly T[] {
  return pick(page) ?? [];
}

export type { Order, Position, Positions, SourcePage };
export {
  END,
  RECENT,
  WAITING,
  REPOS,
  PUSHED,
  REVIEWS,
  searchOrder,
  decodeCursor,
  encodeCursor,
  eventsCursor,
  itemsOf,
  mergeEvents,
  mergePages,
  mergeTail,
  tailSeq,
};
