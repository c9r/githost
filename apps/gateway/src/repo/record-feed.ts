// The record's feed to people's Inboxes (docs/api/record.md "Decisions asked of you"; program
// projects/platform/notebooks/record.md, "decisions asked of you"; projects/collab/notebooks/decisions-feed.md).
// One pipe for what the record pass finds that concerns particular logins: each entry has a `kind`
// ("decision" today), so another kind adds an entry type and an Inbox case, not a queue or consumer.
//
// Decisions: the Overview's Open questions lists every open decision whose `for:` names the viewer,
// in every repository, in one read. Each login's Inbox DO keeps those decisions; this repository feeds them.
//
// - The record pass (repo/record.ts applyIssues) calls syncDecisionFeed inside its transaction with
//   the open decisions in scope: a diff's changed paths, or the whole index after a rebuild. It
//   compares each decision's `for:` logins and card with what it last told (decision_for) and
//   writes one pending change per login and path that differs (decision_for): an add or a new
//   card, or a removal (dropped from `for:`, decided, deleted), into record_feed. Local SQL: no
//   subrequest, and an unchanged push writes nothing. A rebuild's new times alone change nothing
//   (`updated` isn't compared).
// - The alarm's record_feed pass (repo.ts) sends one page: at most FEED_MESSAGES per-login
//   messages of at most FEED_ENTRIES entries, in one notify-deliver sendBatch under
//   MAX_BATCH_BYTES. 1 subrequest a turn, due again at once while rows remain.
// - The notify-deliver consumer makes one Inbox call per message, as for every delivery; the Inbox
//   keeps the newest `v` per (repository id, path), so a redelivery or a late page changes nothing.
// - Readability is checked when the list is read (api/user-decisions.ts), never here: access
//   changes after the write.
import type { SqlStorage } from "@cloudflare/workers-types";
import { byteSize, MAX_BATCH_BYTES, MAX_BATCH_MESSAGES } from "../events/emit";
import type { Asker, Decision } from "./record";

/** The notify-deliver message type (events/notify.ts notifyDeliverConsumer). */
export const RECORD_FEED = "githost.record_feed";
/**
 * Logins one decision's `for:` feeds at most. A pass holds at most 500 decisions (a diff's files),
 * so at most 50,000 local rows. A `for:` naming more than this asks a crowd, not deciders: the
 * rest aren't told, and docs/api/record.md says so.
 */
export const FOR_LOGINS = 100;
/** Entries one message carries at most: a card is at most ~6 KB, well under the 128 KB message limit. */
export const FEED_ENTRIES = 10;
/** Messages one send carries at most (one sendBatch). */
export const FEED_MESSAGES = MAX_BATCH_MESSAGES;
/** Pending rows one send reads at most. */
const FEED_READ = FEED_MESSAGES * FEED_ENTRIES;
/** Names a card shows of its `for:` (display: everyone named is asked, up to FOR_LOGINS). */
const CARD_FOR = 20;
/** Characters a card's text field keeps, and the options it lists. */
const TEXT = 300;
const OPTIONS = 10;

/** One decision as an Inbox keeps it: what the Overview shows, without the repository (that's read fresh). */
export type DecisionCard = {
  project: string;
  title: string;
  for: string[];
  asked_by: Asker | null;
  recommend: string | null;
  options: string[];
  updated: string;
};

/** A decision for one login: its card, or null when the decision no longer asks them. */
export type DecisionEntry = {
  kind: "decision";
  path: string;
  v: number;
  card: DecisionCard | null;
};

/** One entry for one login. A kind the Inbox doesn't know is skipped there. */
export type FeedEntry = DecisionEntry;
export type FeedKind = FeedEntry["kind"];

/** A notify-deliver message: one login's entries from one repository. */
export interface FeedMessage {
  type: typeof RECORD_FEED;
  login: string;
  repo_id: number;
  entries: FeedEntry[];
}

/**
 * A FeedMessage as it arrives: its entries are whatever the sender's version sent, so each is
 * checked by its kind at the Inbox (isDecisionEntry), and a kind this version doesn't know is skipped.
 */
export type FeedMessageIn = Omit<FeedMessage, "entries"> & {
  entries: unknown[];
};

/** A notify-deliver body is a feed message: its own fields, checked as it's consumed. */
export function isFeedMessage(b: unknown): b is FeedMessageIn {
  return (
    typeof b === "object" &&
    b !== null &&
    "type" in b &&
    b.type === RECORD_FEED &&
    "login" in b &&
    typeof b.login === "string" &&
    "repo_id" in b &&
    typeof b.repo_id === "number" &&
    "entries" in b &&
    Array.isArray(b.entries)
  );
}

/** A decision entry, as the Inbox checks one that arrived. */
export function isDecisionEntry(e: unknown): e is DecisionEntry {
  return (
    typeof e === "object" &&
    e !== null &&
    "kind" in e &&
    e.kind === "decision" &&
    "path" in e &&
    typeof e.path === "string" &&
    "v" in e &&
    typeof e.v === "number" &&
    "card" in e &&
    (e.card === null || typeof e.card === "object")
  );
}

const clip = (s: string): string => (s.length > TEXT ? s.slice(0, TEXT) : s);

/** The logins a `for:` list names: `@` dropped, lowercased, once each, at most FOR_LOGINS. Teams and junk aren't logins. */
export function loginsOf(names: readonly string[]): string[] {
  const out = new Set<string>();
  for (const n of names) {
    const l = n.trim().replace(/^@/, "").toLowerCase();
    if (l !== "" && l.length <= 100 && !/[\s/]/.test(l)) out.add(l);
    if (out.size >= FOR_LOGINS) break;
  }
  return [...out];
}

/** A decision's card, its text fields bounded. */
export function cardOf(d: Decision): DecisionCard {
  return {
    project: d.project,
    title: clip(d.title),
    for: d.for.slice(0, CARD_FOR).map(clip),
    asked_by:
      d.asked_by === null
        ? null
        : { ...d.asked_by, name: clip(d.asked_by.name) },
    recommend: d.recommend === null ? null : clip(d.recommend),
    options: d.options.slice(0, OPTIONS).map(clip),
    updated: d.updated,
  };
}

/** What a change compares: the card without `updated`, which a rebuild moves for every file. */
const keyOf = (card: string): string => {
  const { updated: _, ...rest } = JSON.parse(card) as DecisionCard;
  return JSON.stringify(rest);
};

/**
 * Compare the open decisions in scope with what this repository last told each login, and write
 * the differences as pending changes. `decisions`: every open decision in scope (those without a
 * `for:` login are left out here); `paths`: the scope, or "all" for the whole index. Inside the
 * record pass's transaction; local SQL only. Returns how many changes it wrote.
 */
export function syncDecisionFeed(
  sql: SqlStorage,
  decisions: readonly Decision[],
  paths: readonly string[] | "all",
  now: number,
): number {
  const want = new Map<string, Map<string, string>>();
  for (const d of decisions) {
    const logins = loginsOf(d.for);
    if (logins.length === 0) continue;
    const card = JSON.stringify(cardOf(d));
    want.set(d.path, new Map(logins.map((l) => [l, card])));
  }
  const had = (
    paths === "all"
      ? sql.exec<{ path: string; login: string; card: string }>(
          "SELECT path, login, card FROM decision_for",
        )
      : sql.exec<{ path: string; login: string; card: string }>(
          "SELECT path, login, card FROM decision_for WHERE path IN (SELECT value FROM json_each(?))",
          JSON.stringify(paths),
        )
  ).toArray();
  const v = nextV(sql, now);
  let n = 0;
  const pend = (login: string, path: string, card: string | null) => {
    feedPut(sql, "decision", login, path, card, v);
    n++;
  };
  for (const h of had) {
    const card = want.get(h.path)?.get(h.login);
    if (card === undefined) {
      sql.exec(
        "DELETE FROM decision_for WHERE path = ? AND login = ?",
        h.path,
        h.login,
      );
      pend(h.login, h.path, null);
    } else if (keyOf(card) === keyOf(h.card)) {
      want.get(h.path)?.delete(h.login);
    }
  }
  for (const [path, logins] of want)
    for (const [login, card] of logins) {
      sql.exec(
        `INSERT INTO decision_for (path, login, card) VALUES (?, ?, ?)
         ON CONFLICT (path, login) DO UPDATE SET card = excluded.card`,
        path,
        login,
        card,
      );
      pend(login, path, card);
    }
  if (n > 0) feedDue(sql, v, now);
  return n;
}

/**
 * Pend one entry for `login`: replaces any unsent one of the same kind and path. `body`: the
 * entry's JSON payload (a decision's card), or null (a decision's removal).
 */
export function feedPut(
  sql: SqlStorage,
  kind: FeedKind,
  login: string,
  path: string,
  body: string | null,
  v: number,
): void {
  sql.exec(
    `INSERT INTO record_feed (kind, login, path, body, v) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (kind, login, path) DO UPDATE SET body = excluded.body, v = excluded.v`,
    kind,
    login,
    path,
    body,
    v,
  );
}

/** After pending entries at `v`: remember it, and have the alarm's next turn send them (repo.ts record_feed pass). */
export function feedDue(sql: SqlStorage, v: number, now: number): void {
  sql.exec(
    "INSERT INTO meta (k, v) VALUES ('record_feed_v', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
    String(v),
  );
  sql.exec(
    "INSERT INTO _retention (pass, due) VALUES ('record_feed', ?) ON CONFLICT (pass) DO UPDATE SET due = MIN(_retention.due, excluded.due)",
    now,
  );
}

/** This sync's version: now, or one past the last if the clock hasn't moved past it. */
export function nextV(sql: SqlStorage, now: number): number {
  const last = sql
    .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'record_feed_v'")
    .toArray()[0]?.v;
  return last === undefined ? now : Math.max(now, Number(last) + 1);
}

/** One send's messages, and the rows they carry (deleted once sent). */
export type FeedPage = {
  messages: FeedMessage[];
  sent: { kind: string; login: string; path: string; v: number }[];
  more: boolean;
};

type FeedRow = {
  kind: string;
  login: string;
  path: string;
  body: string | null;
  v: number;
};

/** A pending row as its entry; undefined for a kind this version doesn't send (dropped). */
function entryOf(r: FeedRow): FeedEntry | undefined {
  if (r.kind === "decision")
    return {
      kind: "decision",
      path: r.path,
      v: r.v,
      card: r.body === null ? null : (JSON.parse(r.body) as DecisionCard),
    };
  return undefined;
}

/** The next page of pending entries as per-login messages: ≤ FEED_MESSAGES, ≤ FEED_ENTRIES each, ≤ MAX_BATCH_BYTES together. */
export function feedPage(sql: SqlStorage, repoId: number): FeedPage {
  const rows = sql
    .exec<FeedRow>(
      "SELECT kind, login, path, body, v FROM record_feed ORDER BY login, kind, path LIMIT ?",
      FEED_READ + 1,
    )
    .toArray();
  const messages: FeedMessage[] = [];
  const sent: FeedPage["sent"] = [];
  // Room for a message's own fields beside its entries.
  const HEAD = 200;
  let bytes = 0;
  let open: FeedMessage | undefined;
  let more = rows.length > FEED_READ;
  for (const r of rows.slice(0, FEED_READ)) {
    const entry = entryOf(r);
    if (entry === undefined) {
      sent.push({ kind: r.kind, login: r.login, path: r.path, v: r.v });
      continue;
    }
    const size = byteSize(entry);
    const fresh =
      open === undefined ||
      open.login !== r.login ||
      open.entries.length >= FEED_ENTRIES;
    if (
      bytes + size + (fresh ? HEAD : 0) > MAX_BATCH_BYTES ||
      (fresh && messages.length >= FEED_MESSAGES)
    ) {
      more = true;
      break;
    }
    if (fresh || open === undefined) {
      open = {
        type: RECORD_FEED,
        login: r.login,
        repo_id: repoId,
        entries: [],
      };
      messages.push(open);
      bytes += HEAD;
    }
    open.entries.push(entry);
    sent.push({ kind: r.kind, login: r.login, path: r.path, v: r.v });
    bytes += size;
  }
  return { messages, sent, more };
}

/** Forget what a send carried, unless a newer entry replaced it meanwhile. */
export function feedSent(sql: SqlStorage, sent: FeedPage["sent"]): void {
  for (const s of sent)
    sql.exec(
      "DELETE FROM record_feed WHERE kind = ? AND login = ? AND path = ? AND v = ?",
      s.kind,
      s.login,
      s.path,
      s.v,
    );
}

/** Drop what's pending (a repository without an id has no key in any Inbox). */
export function feedDrop(sql: SqlStorage): void {
  sql.exec("DELETE FROM record_feed");
}
