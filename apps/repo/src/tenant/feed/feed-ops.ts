// The feed aspect's reads (event-path.md, piece C): the Tenant's events as a reader may see them, its
// head, its agents' activity, and the fed-views pull (org-views-design.md): one page of
// repositories, reviews or events for the merge, with the reader's role signature. Each is a bounded read: a page scans at most MAX_SCAN rows of the
// feed's own index, and each row's repository is ranked for the reader by the one rule, so an event
// shows only where its repository does.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { ZERO_OID } from "../../refs/refs.ts";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Directory from "../directory/directory.ts";
import * as MadeOps from "../reach/made-ops.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as ReviewsOps from "../reviews/reviews-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as ViewsSql from "../views/views-sql.ts";
import * as TimelineSql from "../timeline/timeline-sql.ts";
import * as EventPermissions from "../../events/event-permissions.ts";
import * as FeedSql from "./feed-sql.ts";
import type * as Status from "../status/status.ts";
import * as StatusSql from "../status/status-sql.ts";
import type * as Feed from "./feed.ts";
import { NO_SIG, SHARED_LISTED } from "./feed.ts";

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

/**
 * A push event without the ids its repository took back, for a reader who can't write there (`null`
 * in their place): of one at or before the ref's last deletion or forced update, what it moved from,
 * and unless it's that update itself, what it moved to. The feed can't ask whether a branch reaches
 * them still, so it says less than the ref log might. It goes by the reader's role, where the ref log
 * goes by can(): a writer's read-only token reads the ids here. At most two seeks.
 */
function withoutTakenBack(
  sql: SqlStorage,
  r: FeedSql.EventRow,
  payload: Feed.Item["payload"],
): Feed.Item["payload"] {
  const ref = payload["ref"];
  if (r.kind !== "refs.pushed" || typeof ref !== "string") return payload;
  if (r.rank >= ReachSql.rankOf("write")) return payload;
  const last = FeedSql.selectReplaced(sql, r.repoId, ref);
  const all = ref.startsWith(FeedSql.ALL_TAGS)
    ? FeedSql.selectReplaced(sql, r.repoId, FeedSql.ALL_TAGS)
    : 0;
  if (r.seq > last && r.seq > all) return payload;
  const hide = (oid: unknown): unknown => (oid === ZERO_OID ? oid : null);
  return {
    ...payload,
    old: hide(payload["old"]),
    new: r.seq < last || r.seq <= all ? hide(payload["new"]) : payload["new"],
  };
}

function itemOf(sql: SqlStorage, r: FeedSql.EventRow): Feed.Item {
  const payload: unknown = JSON.parse(r.payload);
  return {
    seq: r.seq,
    at: r.at,
    repoId: r.repoId,
    actorId: r.actorId,
    kind: r.kind,
    payload:
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? withoutTakenBack(sql, r, Object.fromEntries(Object.entries(payload)))
        : {},
    subject:
      r.subjectKind !== null && r.subjectId !== null
        ? { kind: r.subjectKind, id: r.subjectId }
        : null,
    title: r.title,
  };
}

/**
 * An event as the reader is shown it, or null: its repository is theirs to read, and its kind is
 * theirs too, by their token's and grant's permissions, unless any visitor reads it.
 */
function shown(
  sql: SqlStorage,
  r: FeedSql.EventRow,
  granted: readonly number[] | null,
  lacks: ReadonlySet<EventPermissions.ReadPermission>,
): Feed.Item | null {
  if (!DirectoryOps.readerSees(r, granted)) return null;
  const item = itemOf(sql, r);
  if (lacks.size === 0 || r.open === 1) return item;
  return EventPermissions.needed(item.kind, item.payload).some((p) =>
    lacks.has(p),
  )
    ? null
    : item;
}

/** The permissions whose events a read leaves out for the reader, as an answer says them once. */
function withheldFrom(
  context: Tenant.Context,
  reader: Directory.Reader,
  repoId: number | null,
  now: number,
): { readonly withheld?: readonly string[] } {
  const lacks = EventPermissions.missing(
    DirectoryOps.readerOn(context, reader, repoId, now),
  );
  return lacks.size === 0 ||
    (repoId !== null &&
      DirectorySql.selectRepo(context.sql, repoId)?.visibility === "public")
    ? {}
    : { withheld: [...lacks] };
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
  const as = DirectoryOps.readerOn(context, reader, q.repoId, now);
  const rank = DirectoryOps.readerRank(as);
  const granted = DirectoryOps.readerGrants(as, now);
  const lacks = EventPermissions.missing(as);
  const out: Feed.Item[] = [];
  let scanned = 0;
  while (out.length < q.limit && scanned < MAX_SCAN) {
    const rows = FeedSql.eventsPage(context.sql, {
      before,
      actorId: q.actorId,
      repoId: q.repoId,
      rank,
      limit: STEP,
    });
    for (const r of rows) {
      scanned++;
      before = r.seq;
      const item = shown(context.sql, r, granted, lacks);
      if (item !== null) out.push(item);
      if (out.length === q.limit) break;
    }
    if (rows.length < STEP && out.length < q.limit)
      return { events: out, cursor: null };
  }
  return { events: out, cursor: before === null ? null : String(before) };
}

/**
 * The tail for the merge: the events after `after` the reader sees, oldest first, at most `limit`,
 * scanning at most MAX_SCAN rows. `head` is where the next tail resumes: the last row scanned, or
 * the feed's newest once none is left, so a filter that matches nothing doesn't hold a reader's
 * position back until the window passes it.
 * `cursor` is non-null only when it stopped with more to read. A position below the window is 410
 * `cursor-gone`: what was pruned in between is lost to this reader.
 */
function tail(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: {
    readonly after: number;
    readonly limit: number;
    readonly actorId: number | null;
    readonly repoId: number | null;
  },
  now: number,
): { events: Feed.Item[]; cursor: string | null; head: number } {
  if (q.after < FeedSql.selectLowSeq(context.sql) - 1)
    throw new HttpError({
      status: 410,
      type: "cursor-gone",
      message:
        "Events after that position were pruned from the feed; start again from the newest.",
    });
  const as = DirectoryOps.readerOn(context, reader, q.repoId, now);
  const rank = DirectoryOps.readerRank(as);
  const granted = DirectoryOps.readerGrants(as, now);
  const lacks = EventPermissions.missing(as);
  const out: Feed.Item[] = [];
  let head = q.after;
  let scanned = 0;
  while (scanned < MAX_SCAN) {
    const rows = FeedSql.eventsAfter(context.sql, {
      after: head,
      actorId: q.actorId,
      repoId: q.repoId,
      rank,
      limit: STEP,
    });
    for (const r of rows) {
      scanned++;
      head = r.seq;
      const item = shown(context.sql, r, granted, lacks);
      if (item !== null) out.push(item);
      if (out.length === q.limit)
        return { events: out, cursor: String(head), head };
    }
    if (rows.length < STEP)
      return {
        events: out,
        cursor: null,
        head: Math.max(head, FeedSql.selectHead(context.sql).seq),
      };
  }
  return { events: out, cursor: String(head), head };
}

/** `GET /feed/head`: the newest event, and the Tenant's epoch: what the merge's head cache holds. */
function head(context: Tenant.Context): Feed.Head {
  return { ...FeedSql.selectHead(context.sql), epoch: context.entity.epoch };
}

/**
 * `GET /feed/agents`: the owner's agents this Tenant holds (≤ MAX_AGENTS), or those among `ids`
 * (≤ MAX_AGENTS; any other account is left out), each with what it did at any Tenant (its home's
 * actor_feed: events counted to AGENT_EVENTS_CAP, its latest event's and latest push's times), and
 * the repositories it holds a grant on, here and at other Tenants (received_grants); and those here
 * the reader sees, named, at most SHARED_LISTED (main's /agents rows).
 */
function agents(
  context: Tenant.Context,
  reader: Directory.Reader,
  ids: readonly number[] | null,
  now: number,
  readsStatus: (agentId: number) => boolean = () => false,
): Feed.AgentsAnswer {
  const owner = context.entity.tenantId;
  const rank = DirectoryOps.readerRank(reader);
  const granted = DirectoryOps.readerGrants(reader, now);
  const sharedOf = (
    agentId: number,
    made: MadeOps.Made | undefined,
  ): Pick<Feed.AgentStats, "shared" | "sharedMore"> => {
    const its = made?.repos ?? null;
    const rows = FeedSql.sharedRepos(
      context.sql,
      made?.anchorId ?? agentId,
      rank,
      its === null
        ? granted
        : granted === null
          ? its
          : its.filter((id) => granted.includes(id)),
      SHARED_LISTED + 1,
    );
    // An agent another agent made holds what's above it there, less where it's lowered or shut out.
    const levelOf = (r: FeedSql.SharedRepoRow): number => {
      if (made === undefined) return r.level;
      const held = MadeOps.rankOn(context, r.repoId, agentId, {
        public: false,
        direct: true,
      });
      return held >= ReachSql.rankOf("admin")
        ? 3
        : held >= ReachSql.rankOf("write")
          ? 2
          : held > 0
            ? 1
            : 0;
    };
    return {
      shared: rows.slice(0, SHARED_LISTED).flatMap((r) => {
        const level = levelOf(r);
        return level === 0
          ? []
          : [
              {
                repoId: r.repoId,
                name: r.owner + "/" + r.name,
                role: level === 3 ? "admin" : level === 2 ? "writer" : "reader",
              },
            ];
      }),
      sharedMore: rows.length > SHARED_LISTED,
    };
  };
  const rows =
    ids === null
      ? DirectorySql.selectAgentsOf(context.sql, owner, MAX_AGENTS)
      : DirectorySql.selectAccounts(context.sql, ids).filter(
          (a) => a.kind === "Bot" && a.ownerId === owner,
        );
  // Their newest statuses, one index seek each, for those whose statuses the reader reads.
  const said = statusesOf(
    rows.map((a) => a.accountId),
    readsStatus,
  );
  return {
    agents: rows.map((a) => {
      const made = MadeOps.of(context, a.accountId);
      const from = made?.anchorId ?? a.accountId;
      const only = made?.repos ?? null;
      return {
        agentId: a.accountId,
        ...ViewsSql.actedSummary(context.sql, a.accountId, AGENT_EVENTS_CAP),
        repos:
          FeedSql.grantedRepos(context.sql, from, only) +
          ViewsSql.countGrants(context.sql, from, only, AGENT_EVENTS_CAP),
        ...sharedOf(a.accountId, made),
        now: TimelineSql.selectAgentNow(context.sql, a.accountId),
        status: said.read.has(a.accountId)
          ? (said.latest.get(a.accountId) ?? null)
          : null,
        statusWithheld: !said.read.has(a.accountId),
      };
    }),
  };

  /** The newest status of each of `ids` the reader may read, and which those are. */
  function statusesOf(
    ids: readonly number[],
    reads: (agentId: number) => boolean,
  ): {
    readonly read: ReadonlySet<number>;
    readonly latest: ReadonlyMap<number, Status.Val>;
  } {
    const read = new Set(ids.filter(reads));
    const latest = new Map(
      [...StatusSql.selectLatest(context.sql, [...read])].filter(
        ([, s]) => s.removed === null,
      ),
    );
    return { read, latest };
  }
}

/** teamsOf reads at most this many; a reader with as many may have more, so isn't signed. */
const SIG_TEAMS = 100;

/**
 * The reader's role signature here: a hash of every input of the rule its pages depend on, so two
 * readers with one signature see the same pages (org-views-design.md, "Pages by role signature").
 * Per link of the chain, its member role and sorted teams; the org's base role; an agent grant's
 * repositories and a token's. A reader the inputs don't describe gets NO_SIG: an owner here (the
 * owner term reads the account itself), a direct grant, an expiring grant, or too many teams.
 */
async function signature(
  context: Tenant.Context,
  reader: Directory.Reader,
): Promise<string> {
  switch (reader.kind) {
    case "all":
      return NO_SIG;
    case "public":
      return "public";
    case "account":
      break;
  }
  const { sql } = context;
  if (reader.grant !== null && reader.grant.expiresAt !== null) return NO_SIG;
  const links: {
    readonly maker?: true | undefined;
    readonly m: string | null;
    readonly t: readonly number[];
  }[] = [];
  for (const [i, accountId] of reader.accounts.entries()) {
    if (ReachSql.ownsHere(sql, accountId) || ReachSql.hasAccess(sql, accountId))
      return NO_SIG;
    const teams = ReachSql.teamsOf(sql, accountId);
    if (teams.length >= SIG_TEAMS) return NO_SIG;
    const maker = ReachSql.inherits(reader.accounts, i);
    // Shut out of a repository here: a fact about that one, as a direct grant is.
    if (maker && ReachSql.isShutOutAnywhere(sql, accountId)) return NO_SIG;
    links.push({
      ...(maker ? { maker } : {}),
      m: ReachSql.selectMember(sql, accountId)?.role ?? null,
      t: teams,
    });
  }
  const sorted = (ids: readonly number[]): readonly number[] =>
    [...ids].sort((a, b) => a - b);
  const inputs = JSON.stringify({
    v: 1,
    base: ReachSql.selectBase(sql),
    links,
    grant:
      reader.grant === null
        ? null
        : reader.grant.repos === "all"
          ? "all"
          : sorted(reader.grant.repos),
    token: reader.tokenRepos === null ? null : sorted(reader.tokenRepos),
    // Which events a narrowed reader is shown; the same for two who lack the same.
    lacks: [...EventPermissions.missing(reader)],
  });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(inputs),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest).slice(0, 18)))
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

/**
 * `GET /feed/pull`: one page for the merge, ranked for the reader as its own read would rank it
 * (each scans at most 2,000 rows), with the reader's signature and the Tenant's epoch. Repositories
 * by name, reviews by last update, events newest first: the orders the merge merges by.
 */
async function pull(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: Feed.PullQuery,
  now: number,
): Promise<Feed.PullAnswer> {
  const ranked = {
    sig: await signature(context, reader),
    epoch: context.entity.epoch,
  };
  switch (q.kind) {
    case "repos": {
      const page = await DirectoryOps.listRepos(
        context,
        reader,
        {
          ownerId: null,
          sort: "name",
          direction: "asc",
          cursor: q.cursor,
          limit: q.limit,
        },
        now,
      );
      return { repos: page.repos, cursor: page.next, ...ranked };
    }
    case "recent":
    case "pushed": {
      const page = await DirectoryOps.listRepos(
        context,
        reader,
        {
          ownerId: null,
          sort: q.kind === "pushed" ? "pushed" : "updated",
          direction: "desc",
          cursor: q.cursor,
          limit: q.limit,
        },
        now,
      );
      return { repos: page.repos, cursor: page.next, ...ranked };
    }
    case "search": {
      // In directory-narrow.ts's order: every source keys a match the same way, so the merge
      // interleaves them exactly.
      const page = DirectoryOps.search(
        context,
        reader,
        q.q ?? "",
        q.search ?? {},
        q.cursor,
        q.limit,
        now,
      );
      return {
        repos: page.repos,
        cursor: page.cursor,
        ...(page.total === undefined ? {} : { total: page.total }),
        ...ranked,
      };
    }
    case "reviews":
    case "waiting": {
      const filter = q.filter ?? "all";
      const page = ReviewsOps.list(
        context,
        reader,
        {
          filter,
          state: q.state ?? "open",
          repoId: q.repoId,
          kind: q.reviewKind,
          q: q.q,
          sort: q.kind === "waiting" ? "waiting" : "updated",
          narrow: q.narrow ?? undefined,
          cursor: q.cursor,
          limit: q.limit,
        },
        now,
      );
      // The reader's own reviews are theirs alone.
      return {
        reviews: page.reviews,
        cursor: page.cursor,
        ...(page.total === undefined ? {} : { total: page.total }),
        ...(page.withheld === undefined ? {} : { withheld: page.withheld }),
        ...ranked,
        sig: filter === "all" ? ranked.sig : NO_SIG,
      };
    }
    case "events": {
      const withheld = withheldFrom(context, reader, q.repoId, now);
      if (q.after !== null) {
        const t = tail(
          context,
          reader,
          {
            after: q.after,
            limit: q.limit,
            actorId: q.actorId,
            repoId: q.repoId,
          },
          now,
        );
        return { ...t, ...withheld, ...ranked };
      }
      const page = events(
        context,
        reader,
        {
          cursor: q.cursor,
          limit: q.limit,
          actorId: q.actorId,
          repoId: q.repoId,
        },
        now,
      );
      return {
        events: page.events,
        cursor: page.cursor,
        head: FeedSql.selectHead(context.sql).seq,
        ...withheld,
        ...ranked,
      };
    }
  }
}

export { MAX_AGENTS, agents, events, head, pull, signature, tail };
