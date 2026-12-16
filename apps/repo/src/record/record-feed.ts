// The record's decision feed (docs/api/record.md "Decisions asked of you"; the gateway's
// repo/record-feed.ts, ported): every open decision file, as a card in the Inbox of each account it
// waits on, so Home lists the decisions asked of you across repositories in one read.
//
// - Who it waits on: the accounts its `for:` names (a bare name is the owner's agent first, then
//   the login, as @mentions resolve), as main's feed does. One that names nobody waits on the
//   repository's owner, as its project page says, when that's a person (or an agent). An
//   organization's isn't fed: it's no one's Home, and its admins aren't asked one by one; the
//   record page's own list still shows them to whoever administers it. The asker isn't fed when feedback comes back: that reaches them as a notification.
// - A record pass marks the decision paths its diff touched (a rebuild or a lost index marks every
//   one), in its transaction, and arms record/feed. Local SQL, no subrequest.
// - record/feed: one step reads at most FEED_PATHS marked paths, resolves their names in one
//   directory batch (≤ MAX_OWNER_NAMES names, 0–2 subrequests), and in one transaction compares
//   each with what each account was last told (record_feed_told): a new or changed card, or a
//   withdrawal (decided, deleted, no longer naming them), goes on that account's Inbox stream
//   (the replication outbox, one subrequest per delivery, in order, retried). It arms the next
//   step while marks remain. A card's time alone changes nothing, so a rebuild tells no one anew.
// - The Inbox applies an entry only past the `v` it holds for (repository, path).
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Inbox from "../inbox/inbox.ts";
import * as DirectoryPort from "../repo/directory-port.ts";
import type * as Repo from "../repo/repo.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as Notify from "../notify/notify.ts";
import * as RecordPeople from "./record-people.ts";
import * as RecordSql from "./record-sql.ts";
import type * as Record_ from "./record.ts";

/** Marked paths one step reads at most. */
const FEED_PATHS = 20;
/** Names one decision's `for:` resolves at most: past them, a crowd isn't asked one by one. */
const FOR_NAMES = DirectoryPort.MAX_OWNER_NAMES;
/** Characters a card's text field keeps, and the options it lists. */
const TEXT = 300;
const OPTIONS = 10;
/** A step queued longer ago than this may be lost: arming again looks for it. */
const ARM_STALE_MS = 60_000;

/** A decision file's card, as an Inbox keeps it (Inbox.DecisionEntry.card) and Home shows it. */
interface FileCard {
  readonly kind: "file";
  readonly title: string;
  readonly project: string;
  readonly options: readonly string[];
  readonly recommend: string | null;
  readonly askedBy: {
    readonly accountId: number | null;
    readonly name: string;
  } | null;
  /** When the file last changed (ms), else when it was added; null when the walk didn't reach it. */
  readonly updatedAt: number | null;
}

const clip = (s: string): string => (s.length > TEXT ? s.slice(0, TEXT) : s);

function listOf(v: unknown): string[] {
  if (typeof v === "string") return v.trim() === "" ? [] : [v];
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "");
}

/** A stored front matter (JSON the record wrote), narrowed: strings and lists of strings only. */
function frontOf(json: string): Record_.Front {
  const v: unknown = JSON.parse(json);
  const out: Record<string, string | string[]> = {};
  if (typeof v === "object" && v !== null && !Array.isArray(v))
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === "string") out[k] = x;
      else if (Array.isArray(x))
        out[k] = x.filter((i): i is string => typeof i === "string");
    }
  return out;
}

/** The names `for:` asks, `@` dropped, lowercased, once each, at most FOR_NAMES. */
function namesOf(front: Record_.Front): string[] {
  const out = new Set<string>();
  for (const n of listOf(front["for"])) {
    const name = n.trim().replace(/^@/, "").toLowerCase();
    if (name !== "" && name.length <= 100 && !/\s/.test(name)) out.add(name);
    if (out.size >= FOR_NAMES) break;
  }
  return [...out];
}

function askerOf(json: string | null): FileCard["askedBy"] {
  if (json === null) return null;
  const v: unknown = JSON.parse(json);
  if (typeof v !== "object" || v === null || !("name" in v)) return null;
  const name = v.name;
  const id = "accountId" in v ? v.accountId : null;
  if (typeof name !== "string") return null;
  return {
    accountId: typeof id === "number" ? id : null,
    name: clip(name),
  };
}

/** A decision's card, its text fields bounded. */
function cardOf(r: RecordSql.FeedRow, front: Record_.Front): FileCard {
  const recommend = listOf(front["recommend"])[0];
  return {
    kind: "file",
    title: clip(r.title),
    project: r.project,
    options: listOf(front["options"]).slice(0, OPTIONS).map(clip),
    recommend: recommend === undefined ? null : clip(recommend),
    askedBy: askerOf(r.added_by),
    updatedAt: r.changed_at ?? r.added_at,
  };
}

/** A card as stored (record_feed_told: JSON this module wrote), as the Inbox's opaque fields. */
function cardFields(json: string): Record<string, unknown> {
  const v: unknown = JSON.parse(json);
  const out: Record<string, unknown> = {};
  if (typeof v === "object" && v !== null && !Array.isArray(v))
    for (const [k, x] of Object.entries(v)) out[k] = x;
  return out;
}

/** What a change compares: the card without its time, which a rebuild moves for every file. */
function sameCard(a: string, b: string): boolean {
  const strip = (s: string) => {
    const { updatedAt: _, ...rest } = cardFields(s);
    return JSON.stringify(rest);
  };
  return strip(a) === strip(b);
}

/**
 * Queue the feed's step, unless one is queued. A mark past ARM_STALE_MS lost its message, or it waits
 * in a queue that's behind: ensure tells which. In the caller's transaction.
 */
function arm(sql: Repo.Context["sql"], now: number, due = now): void {
  const armed = RecordSql.metaGet(sql, "feed_armed");
  if (armed !== undefined && Number(armed) > now - ARM_STALE_MS) return;
  RecordSql.metaSet(sql, "feed_armed", String(now));
  QueueSql.ensure(
    sql,
    { type: "record/feed" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

/** A pass's marks: the paths of the decisions its diff touched. Arms the step when there are any. */
function marked(
  sql: Repo.Context["sql"],
  paths: readonly string[],
  now: number,
): void {
  for (const p of paths) RecordSql.markFeed(sql, p);
  if (paths.length > 0) arm(sql, now);
}

/** Every decision marked: after a rebuild (`files`), or when the index went (only what was told). */
function markedAll(
  sql: Repo.Context["sql"],
  files: boolean,
  now: number,
): void {
  RecordSql.markFeedAll(sql, files);
  if (RecordSql.anyFeedPending(sql)) arm(sql, now);
}

/** This step's version: now, or one past the last when the clock hasn't moved past it. */
function nextV(sql: Repo.Context["sql"], now: number): number {
  const last = Number(RecordSql.metaGet(sql, "feed_v") ?? 0);
  const v = Math.max(now, last + 1);
  RecordSql.metaSet(sql, "feed_v", String(v));
  return v;
}

/**
 * record/feed: one step. Reads ≤ FEED_PATHS marked paths whose names fit one directory batch (at
 * least one path), resolves them (0–2 subrequests), and tells each account what changed, in one
 * transaction. A path whose file changed during the lookup stays marked for the next step.
 */
async function step(access: Repo.ContextAccess, now: number): Promise<void> {
  const { context } = access;
  const { sql } = context;
  RecordSql.metaSet(sql, "feed_armed", undefined);
  const marks = RecordSql.selectFeedPending(sql, FEED_PATHS);
  if (marks.length === 0) return;
  const read = new Map(
    RecordSql.selectFeedRows(sql, marks).map((r) => [r.path, r]),
  );
  const page: string[] = [];
  const names = new Set<string>();
  // A decision that names nobody waits on the owner: whether that's an organization is read too.
  let unnamed = false;
  for (const path of marks) {
    const r = read.get(path);
    const asked = r === undefined ? [] : namesOf(frontOf(r.front));
    if (r !== undefined && asked.length === 0) unnamed = true;
    const more = asked.filter((n) => !names.has(n));
    if (page.length > 0 && names.size + more.length > FOR_NAMES) break;
    for (const n of more) names.add(n);
    page.push(path);
  }
  let people: RecordPeople.People;
  try {
    people = await RecordPeople.people(context, [], [...names], unnamed);
  } catch (e) {
    // The directory failed: the marks stay, and the step tries again in a minute rather than
    // waiting for a pass that marks another decision (a quiet repository may have none).
    console.error("record/feed: names unread, retrying", e);
    context.storage.transactionSync(() => arm(sql, now, now + ARM_STALE_MS));
    return;
  }
  context.storage.transactionSync(() => {
    const repo = RepoSql.select(sql);
    if (repo === undefined) return;
    const outbox = ReplicationOps.inboxOutbox(context, repo, now);
    const fresh = new Map(
      RecordSql.selectFeedRows(sql, page).map((r) => [r.path, r]),
    );
    let v: number | undefined;
    const tell = (
      path: string,
      accountId: number,
      open: boolean,
      askedAt: number,
      card: Readonly<Record<string, unknown>>,
    ) => {
      v ??= nextV(sql, now);
      const decision: Inbox.DecisionEntry = {
        repoId: repo.repoId,
        path,
        v,
        open,
        askedAt,
        card,
      };
      outbox.put(Notify.inboxDest(accountId), {
        type: "inbox/decision",
        at: now,
        decision,
      });
    };
    for (const path of page) {
      const before = read.get(path);
      const r = fresh.get(path);
      // Changed while the names were read: its names may not be in this batch.
      if (r !== undefined && r.front !== before?.front) continue;
      const want = new Map<number, string>();
      let card: FileCard | undefined;
      if (r !== undefined) {
        const front = frontOf(r.front);
        card = cardOf(r, front);
        const asked = namesOf(front);
        const ids =
          asked.length === 0
            ? people.owner !== null && !people.owner.organization
              ? [context.entity.ownerId]
              : []
            : asked.flatMap((n) => {
                const a = people.account(n);
                return a === null ? [] : [a];
              });
        const json = JSON.stringify(card);
        for (const id of ids) want.set(id, json);
      }
      const askedAt = r?.added_at ?? r?.changed_at ?? now;
      for (const h of RecordSql.selectTold(sql, path)) {
        const json = want.get(h.accountId);
        if (json === undefined) {
          RecordSql.deleteTold(sql, path, h.accountId);
          tell(path, h.accountId, false, askedAt, cardFields(h.card));
        } else if (sameCard(json, h.card)) want.delete(h.accountId);
      }
      for (const [id, json] of want) {
        RecordSql.putTold(sql, path, id, json);
        if (card !== undefined) tell(path, id, true, askedAt, { ...card });
      }
      RecordSql.deleteFeedPending(sql, path);
    }
    if (RecordSql.anyFeedPending(sql)) arm(sql, now);
  });
}

export type { FileCard };
export {
  FEED_PATHS,
  FOR_NAMES,
  marked,
  markedAll,
  step,
  cardOf,
  namesOf,
  frontOf,
};
