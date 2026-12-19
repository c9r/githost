// A wiki's branch moved: its index follows (wiki-index-ops.ts). Apart from the index itself, so the
// refs that say so don't reach the code that reads them.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";

/** wiki/index: a step of the wiki's index toward its default branch. */
interface IndexMessage {
  readonly type: "wiki/index";
}

/** A change's step waits this long, so a burst of changes takes one. */
const INDEX_DELAY_MS = 10_000;

/** In a wiki, its default branch moved. In the transaction that moved it. */
function noteTip(sql: SqlStorage, now: number): void {
  QueueSql.ensure<IndexMessage>(
    sql,
    { type: "wiki/index" },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + INDEX_DELAY_MS,
    },
  );
}

/** wiki/share: hand the repository the pages it hasn't had (wiki-index-ops.ts share). */
interface ShareMessage {
  readonly type: "wiki/share";
}

/** Have a share run at `at`, or sooner if one waits for sooner. */
function noteShare(sql: SqlStorage, at: number): void {
  QueueSql.ensure<ShareMessage>(
    sql,
    { type: "wiki/share" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

export type { IndexMessage, ShareMessage };
export { INDEX_DELAY_MS, noteShare, noteTip };
