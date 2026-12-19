// A table githost doesn't know, put into every repository a served state holds, as another version
// could have left one: a backup copies its rows and a restore leaves them in the copy
// (docs/selfhost/backup.md). Written into the state's Durable Object SQLite files while the host
// serves: SQLite's own locks keep the two apart, and the host reads the new schema at its next query.
import { DatabaseSync } from "node:sqlite";
import { files } from "./settled.ts";

export const STRAY = "stray_notes";
/** Its rows in each repository, one at id 0. */
export const STRAY_ROWS = 3;

/** Put it in `state`'s repositories; how many took it. */
export function addStray(state: string): number {
  let n = 0;
  for (const f of files(state)) {
    const db = new DatabaseSync(f, { timeout: 10_000 });
    try {
      const repo =
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'commit_pushes'",
          )
          .get() !== undefined;
      if (!repo) continue;
      db.exec(
        `BEGIN IMMEDIATE; CREATE TABLE ${STRAY} (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO ${STRAY} VALUES (0, 'zero'), (1, 'one'), (2, 'two'); COMMIT`,
      );
      n++;
    } finally {
      db.close();
    }
  }
  return n;
}
