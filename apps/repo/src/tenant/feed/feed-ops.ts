// The feed aspect's reads (event-path.md, piece C): the Tenant's events as a reader may see them, its
// head, and its agents' activity. Each is a bounded read: a page scans at most MAX_SCAN rows of the
// feed's own index, and each row's repository is ranked for the reader by the one rule, so an event
// shows only where its repository does.
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Directory from "../directory/directory.ts";
import type * as Tenant from "../tenant.ts";
import * as FeedSql from "./feed-sql.ts";
import type * as Feed from "./feed.ts";

/** Most rows one page scans for a reader who sees few: a short page and a cursor, never more work. */
const MAX_SCAN = 2000;
/** Rows read per scan step. */
const STEP = 100;
/** The most agents the agents page counts, and the count at which an agent's reads "at least". */
const MAX_AGENTS = 100;
const AGENT_EVENTS_CAP = 1000;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** A feed cursor: the seq the next page starts below. */
function seqOf(cursor: string): number {
  const seq = Number(cursor);
  return Number.isSafeInteger(seq) && seq > 0
    ? seq
    : contract("cursor is not one this feed gave");
}

function itemOf(r: FeedSql.EventRow): Feed.Item {
  const payload: unknown = JSON.parse(r.payload);
  return {
    seq: r.seq,
    at: r.at,
    repoId: r.repoId,
    actorId: r.actorId,
    kind: r.kind,
    payload:
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? Object.fromEntries(Object.entries(payload))
        : {},
  };
}

/**
 * `GET /feed/events`: the events the reader sees, newest first, a page of at most `limit`. The
 * cursor resumes below the last row scanned (null once the feed is done); one from before the
 * window is 410 `cursor-gone`, so a reader knows it missed what was pruned.
 */
function events(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: Feed.EventsQuery,
  now: number,
): Feed.EventsAnswer {
  let before = q.cursor === null ? null : seqOf(q.cursor);
  if (before !== null && before <= FeedSql.selectLowSeq(context.sql))
    throw new HttpError({
      status: 410,
      type: "cursor-gone",
      message:
        "That page of the feed is older than its window; start again from the newest.",
    });
  const rank = DirectoryOps.readerRank(reader);
  const granted = DirectoryOps.readerGrants(reader, now);
  const out: Feed.Item[] = [];
  let scanned = 0;
  while (out.length < q.limit && scanned < MAX_SCAN) {
    const rows = FeedSql.eventsPage(context.sql, {
      before,
      actorId: q.actorId,
      rank,
      limit: STEP,
    });
    for (const r of rows) {
      scanned++;
      before = r.seq;
      if (DirectoryOps.readerSees(r, granted)) out.push(itemOf(r));
      if (out.length === q.limit) break;
    }
    if (rows.length < STEP && out.length < q.limit)
      return { events: out, cursor: null };
  }
  return { events: out, cursor: before === null ? null : String(before) };
}

/** `GET /feed/head`: the newest event, and the Tenant's epoch: what the merge's head cache holds. */
function head(context: Tenant.Context): Feed.Head {
  return { ...FeedSql.selectHead(context.sql), epoch: context.entity.epoch };
}

/**
 * `GET /feed/agents`: the owner's agents this Tenant holds (≤ MAX_AGENTS), each with its events
 * counted to AGENT_EVENTS_CAP and its latest event's time.
 */
function agents(context: Tenant.Context): Feed.AgentsAnswer {
  return {
    agents: DirectorySql.selectAgentsOf(
      context.sql,
      context.entity.tenantId,
      MAX_AGENTS,
    ).map((a) => ({
      agentId: a.accountId,
      ...FeedSql.agentActivity(context.sql, a.accountId, AGENT_EVENTS_CAP),
    })),
  };
}

export { agents, events, head };
