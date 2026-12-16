// The repository's retention: a daily step while there's something to expire, and the warning as its
// database fills.
//
// Cloudflare holds an object's SQLite to 10 GB, and a repository that reaches it can't be written to.
// What the docs keep forever (docs/selfhost/retention.md) stays; the rest goes by age here, a page of a fixed size
// in each step, however much a day wrote. A step that got through some is followed by the next at
// once, and one that found nothing looks again in a day, until nothing is left to expire.
//
// Site administrators hear the warning, in their notifications, at each WARN_EVERY the database
// passes. The repository's owner doesn't: what would shrink it is ours to build, not theirs to do.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as CiSql from "../ci/ci-sql.ts";
import * as EventsSql from "../events/events-sql.ts";
import * as Notify from "../notify/notify.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as RetentionSql from "./retention-sql.ts";

const DAY_MS = 24 * 3600_000;
/**
 * The event log keeps what's recorded elsewhere this long: as long as a webhook's deliveries, which
 * can be sent again from it (WebhooksSql.DELIVERY_KEEP_MS). What only it records, it keeps for good
 * (EventsSql.RECORDED_ELSEWHERE).
 */
const EVENTS_KEEP_MS = 30 * DAY_MS;
/** The most rows of each table one step reads or deletes. */
const PRUNE_PAGE = 1000;
/** Warn at each of these the database passes. */
const WARN_EVERY = 2 * 1024 ** 3;
/** What Cloudflare holds one object's SQLite to. */
const CAP = 10 * 1024 ** 3;

/** What a step may run on: the writes that arm it have no more than this. */
type Arming = Pick<Repo.Context, "sql">;

function arm(context: Arming, at: number): void {
  RetentionSql.setDue(context.sql, at);
  QueueSql.enqueue(
    context.sql,
    { type: "retention/step" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** Something was written that expires: a step within a day, unless one is queued. In the write's transaction. */
function written(context: Arming, now: number): void {
  if (RetentionSql.selectDue(context.sql) === null) arm(context, now + DAY_MS);
}

/** `retention/step`: clear the mark, delete a page of each table, and queue the next. Then the warning. */
async function step(context: Repo.Context, now: number): Promise<void> {
  const { sql } = context;
  context.storage.transactionSync(() => {
    RetentionSql.setDue(sql, null);
    const from = RetentionSql.selectEventsRead(sql);
    const read = EventsSql.prune(sql, from, now - EVENTS_KEEP_MS, PRUNE_PAGE);
    if (read !== null) RetentionSql.setEventsRead(sql, read);
    const annotations = CiSql.pruneAnnotations(sql, now, PRUNE_PAGE);
    if (read !== null || annotations > 0) arm(context, now);
    else if (EventsSql.anyToPrune(sql, from) || CiSql.anyAnnotations(sql))
      arm(context, now + DAY_MS);
  });
  await warn(context, now, WARN_EVERY);
}

const gb = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);

/**
 * Tell the site administrators the database passed another `every`, once for each, in their
 * notifications and the log. One that shrank well below what was warned of is warned of again.
 * A failed read of who they are is logged and left to tomorrow's step. At most one subrequest.
 */
async function warn(
  context: Repo.Context,
  now: number,
  every: number,
): Promise<void> {
  const { sql } = context;
  const bytes = sql.databaseSize;
  const level = Math.floor(bytes / every) * every;
  const warned = RetentionSql.selectWarned(sql);
  if (level <= warned) {
    if (bytes < warned * 0.9) RetentionSql.setWarned(sql, level);
    return;
  }
  const repo = context.entity;
  const largest = RetentionSql.selectLargest(sql)
    .map((t) => `${t.table} ${t.rows.toLocaleString("en-US")}`)
    .join(", ");
  console.warn(
    `retention: r${String(repo.repoId)}'s database holds ${gb(bytes)} GB of the ${gb(CAP)} GB an object can; rows at most: ${largest}`,
  );
  let who: Awaited<ReturnType<Repo.Ports["directory"]["siteAdmins"]>>;
  try {
    who = await context.ports.directory.siteAdmins(repo.ownerId);
  } catch (error) {
    console.error("retention: site administrators unread:", error);
    return;
  }
  context.storage.transactionSync(() => {
    RetentionSql.setWarned(sql, level);
    const name = `${who.owner ?? "r" + String(repo.repoId)}/${repo.name}`;
    const outbox = ReplicationOps.inboxOutbox(context, repo, now);
    for (const id of who.ids)
      outbox.put(Notify.inboxDest(id), {
        type: "inbox/delivery",
        at: now,
        delivery: {
          event: `database-size:${String(repo.repoId)}:${String(level)}:${String(now)}`,
          repo: null,
          subject: {
            type: "AccountNotice",
            title: `${name}'s database holds ${gb(bytes)} GB. At ${gb(CAP)} GB nothing more can be written to the repository.`,
            url:
              who.owner === null
                ? "/"
                : "/" +
                  encodeURIComponent(who.owner) +
                  "/" +
                  encodeURIComponent(repo.name),
          },
          reason: "account",
          involved: null,
          actor: null,
          retiredMentionId: null,
          watch: null,
          state: null,
          look: false,
          admin: false,
          at: now,
        },
      });
  });
}

export { DAY_MS, EVENTS_KEEP_MS, PRUNE_PAGE, WARN_EVERY, step, warn, written };
