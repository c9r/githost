// The repository's retention: a daily step while there's something to expire, and the warning as its
// database fills.
//
// Cloudflare holds an object's SQLite to 10 GB, and a repository that reaches it can't be written to.
// What the docs keep forever (docs/selfhost/retention.md) stays; the rest goes by age here, a page of a fixed size
// in each step, however much a day wrote. A step that deleted something is followed by the next at
// once, and one that found nothing looks again in a day, until nothing is left to expire.
//
// Site administrators hear the warning, in their notifications, at each WARN_EVERY the database
// passes. The repository's owner doesn't: what would shrink it is ours to build, not theirs to do.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as CiSql from "../ci/ci-sql.ts";
import * as EventsWindow from "../events/events-window.ts";
import * as Notify from "../notify/notify.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as RetentionSql from "./retention-sql.ts";

const DAY_MS = 24 * 3600_000;
/** The most rows of each table one step deletes. */
const PRUNE_PAGE = 1000;
/** Warn at each of these the database passes. */
const WARN_EVERY = 2 * 1024 ** 3;
/** What Cloudflare holds one object's SQLite to. */
const CAP = 10 * 1024 ** 3;

/** What a step may run on: the writes that arm it have no more than this. */
type Arming = Pick<Repo.Context, "sql">;

function arm(context: Arming, at: number): void {
  RetentionSql.setDue(context.sql, at);
  QueueSql.ensure(
    context.sql,
    { type: "retention/step" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/**
 * Something was written: a step within a day, unless one is queued. A mark a day overdue is taken as
 * lost (its step was dropped before it could clear it). In the write's transaction.
 */
function written(context: Arming, now: number): void {
  const due = RetentionSql.selectDue(context.sql);
  if (due === undefined || due < now - DAY_MS) arm(context, now + DAY_MS);
}

/**
 * `retention/step`: clear the mark, delete a page of each table and move a page of the event log past
 * its window to R2, and queue the next for the soonest any of them is due. Then the warning.
 */
async function step(context: Repo.Context, now: number): Promise<void> {
  const { sql } = context;
  let next: number | undefined;
  const soonest = (at: number | undefined): void => {
    if (at !== undefined) next = next === undefined ? at : Math.min(next, at);
  };
  context.storage.transactionSync(() => {
    RetentionSql.setDue(sql, undefined);
    const annotations = CiSql.pruneAnnotations(sql, now, PRUNE_PAGE);
    if (annotations > 0) soonest(now);
    else if (CiSql.anyAnnotations(sql)) soonest(now + DAY_MS);
  });
  // A failed segment write leaves the rows where they are, for tomorrow's step.
  soonest(
    await EventsWindow.moveExpired(context, now).catch((error: unknown) => {
      console.error(
        "retention: the event log's segment wasn't written:",
        error,
      );
      return now + DAY_MS;
    }),
  );
  // At most one step a day for what isn't due at once (rule 5): the next expiry, or a day.
  if (next !== undefined)
    arm(context, next <= now ? now : Math.max(next, now + 60_000));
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

export { DAY_MS, PRUNE_PAGE, WARN_EVERY, step, warn, written };
