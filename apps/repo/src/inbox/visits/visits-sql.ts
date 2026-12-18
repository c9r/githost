// The visits aspect's table: when a person was last on githost, so Home can say what's new since the
// visit before this one. It holds still while they look around, on every device, because only a visit's
// start moves it. A page they open calls it (POST /visit) in place of the unread count alone, so no page
// makes a call more.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/visits/0001-visits.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Inbox from "../inbox.ts";

const visitsMigrations: readonly Migration[] = [
  { aspect: "visits", version: 1, name: "visits", sql: migration0001 },
];

/** "Last here" is written at most this often, so most pages write nothing. */
const SAVE_MS = 10 * 60_000;
/**
 * This long after the last page as it was saved, a page starts a visit. The saved time can be SAVE_MS
 * old, so that's 30 to 40 minutes away: never less than 30, which would split one long read in two.
 */
const AWAY_MS = 30 * 60_000 + SAVE_MS;

type VisitRow = {
  readonly started: number;
  readonly previous: number | null;
  readonly last: number;
};

/**
 * A person opened a page at `now`. `first` is what comes before someone's first visit here. At most one
 * row written, and none within SAVE_MS of the last write.
 */
function openPage(
  sql: SqlStorage,
  now: number,
  first: () => number | null,
): Inbox.Visit {
  const row = sql
    .exec<VisitRow>("SELECT started, previous, last FROM visits WHERE id = 1")
    .toArray()[0];
  if (row !== undefined && now - row.last < SAVE_MS)
    return { started: row.started, previous: row.previous };
  const next: VisitRow =
    row === undefined
      ? { started: now, previous: first(), last: now }
      : now - row.last < AWAY_MS
        ? { ...row, last: now }
        : { started: now, previous: row.started, last: now };
  sql
    .exec(
      "INSERT INTO visits (id, started, previous, last) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET " +
        "started = excluded.started, previous = excluded.previous, last = excluded.last RETURNING id",
      next.started,
      next.previous,
      next.last,
    )
    .toArray();
  return { started: next.started, previous: next.previous };
}

export { AWAY_MS, SAVE_MS, openPage, visitsMigrations as migrations };
