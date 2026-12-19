// Refused events taken again once the code has changed. Ingest keeps an event it couldn't read or
// apply (`rejected`); a deploy may have fixed why, as when a Repo's new kind of event reaches its
// Tenant before the Tenant's code knows it. So the first wake on new code queues a replay of every
// kept event, oldest first, STEP a message: each is applied and forgotten, kept with why, or left
// where a newer event of its kind has applied since (superseded). Each outcome is logged.
//
// Only AUTOMATIC types are applied unattended. A type that can grant, revoke, create, rename, show
// or hide anything (every account/* event, a repository's creation, name or visibility) stays kept
// for an administrator's POST /ingest/replay: "superseded" here is judged only by a newer event of
// the same type, and an older grant, visibility or creation can be outdated by a different one (a
// deletion, a revocation) that this doesn't weigh.
import { codeVersionOf } from "@githost/lib/code-version";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Tenant from "../tenant.ts";
import type * as Ingest from "./ingest.ts";
import * as IngestOps from "./ingest-ops.ts";
import * as IngestSql from "./ingest-sql.ts";
import * as ReplaySql from "./refused-replay-sql.ts";

/**
 * The types the replay on wake applies: none can widen anyone's reach whenever it applies. Each sets
 * what a repository shows (its facts, checks, labels, tags) or adds to what readers of it already
 * see (its feed, its reviews), and its stream's visibility and grants decide who that is; or it's an
 * agent's state that pages show (its run, its spend, a session's moment), which gives nobody access
 * (access-set, 2026-12-19). Grants never: they're authority, and an outdated one is superseded anyway.
 */
const AUTOMATIC: ReadonlySet<Ingest.StreamEvent["type"]> = new Set<
  Ingest.StreamEvent["type"]
>([
  "account/run",
  "account/spend",
  "account/session",
  "repo/facts",
  "repo/checks",
  "repo/label",
  "repo/tags-replaced",
  "feed/event",
  "feed/reworded",
  "review/upsert",
  "review/removed",
]);

/** Kept events one message replays: each is at most what one event of a delivery costs. */
const STEP = 20;

/** A kept event's type, for the log ("?" when it can't be read as one). */
function typeOf(raw: string): string {
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" &&
      v !== null &&
      "type" in v &&
      typeof v.type === "string"
      ? v.type
      : "?";
  } catch {
    return "?";
  }
}

/** ingest/replay: the next STEP kept events. */
interface ReplayMessage {
  readonly type: "ingest/replay";
}

/** The deployed code's id: its version's, else its commit; null where neither is known (tests, dev). */
function codeOf(context: Tenant.Context): string | null {
  const v = codeVersionOf(context.env.VERSION, context.env.GITHOST_COMMIT);
  return v.id ?? v.tag;
}

/**
 * At a wake (1 row read): on code it hasn't woken with, queue a replay if anything is kept. That
 * includes the first wake with this aspect, so what was refused before it is taken again too.
 */
function woke(context: Tenant.Context, code: string | null): void {
  if (code === null) return;
  const { sql } = context;
  const marker = ReplaySql.select(sql);
  if (marker?.code === code) return;
  context.storage.transactionSync(() => {
    ReplaySql.setCode(sql, code);
    if (IngestSql.anyRejected(sql))
      QueueSql.ensure(
        sql,
        { type: "ingest/replay" },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

/** ingest/replay: the next STEP kept events after the marker, and the next message while there are more. */
function step(context: Tenant.Context, now: number): void {
  const { sql, entity } = context;
  context.storage.transactionSync(() => {
    const marker = ReplaySql.select(sql);
    if (marker === undefined) return;
    const rows = IngestSql.selectRejected(sql, marker.after, STEP);
    for (const row of rows) {
      const stream = { kind: row.kind, id: row.id };
      const out = IngestOps.replayKept(
        context,
        stream,
        row.seq,
        row.event,
        now,
        AUTOMATIC,
      );
      console.log(
        "tenant t" +
          String(entity.tenantId) +
          ": replayed " +
          row.kind +
          " " +
          String(row.id) +
          " " +
          typeOf(row.event) +
          " seq " +
          String(row.seq) +
          ": " +
          (out.kind === "applied"
            ? "applied"
            : out.kind === "kept"
              ? "kept (" + out.why + ")"
              : "superseded by " + out.by + " " + String(out.newer)),
      );
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < STEP) {
      ReplaySql.setAfter(sql, null);
      return;
    }
    ReplaySql.setAfter(sql, {
      at: last.at,
      kind: last.kind,
      id: last.id,
      seq: last.seq,
    });
    QueueSql.enqueue(
      sql,
      { type: "ingest/replay" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  });
}

export { AUTOMATIC, codeOf, STEP, step, woke };
export type { ReplayMessage };
