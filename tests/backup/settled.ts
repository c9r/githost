// Whether a served state's CI has settled: no dispatch waiting for a runner and no run unfinished.
// The seed is cached and served again later, and CI's alarm acts on what's unsettled by its age (it
// re-sends a pending dispatch once its backoff has passed; the watchdog ends a run not heard from in
// STALL_MS). A seed cached unsettled so changed when served, by how old the cache was; a settled
// one gives the alarm nothing to do, at any age. The seed only waited for its own
// workflow_dispatch run, not the push runs, which a loaded machine can leave behind.
//
// Read from the state's Durable Object SQLite files (read-only, so while the host serves too):
// a pending dispatch has no run yet, so no API lists it.
import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// The host serves while this reads, so its temporary files (the engine's views) come and go: one
// gone between the listing and its stat, or its own listing, was never a Durable Object's file.
const files = (dir: string): string[] =>
  (readdirSync(dir, { withFileTypes: true }) as Dirent[]).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isFile()) return p.endsWith(".sqlite") ? [p] : [];
    if (!d.isDirectory()) return [];
    try {
      return files(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  });

/** What in `state` CI hasn't finished: one line each, none when settled. */
export function unsettledCi(state: string): string[] {
  const out: string[] = [];
  for (const f of files(state)) {
    const db = new DatabaseSync(f, { readOnly: true });
    try {
      const has = (t: string) =>
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
          )
          .get(t) !== undefined;
      if (has("ci_dispatches"))
        for (const r of db
          .prepare(
            "SELECT dispatch_id AS id, tries FROM ci_dispatches WHERE state = 'pending'",
          )
          .all())
          out.push(
            `dispatch ${String(r.id)} pending (${String(r.tries)} tries)`,
          );
      if (has("ci_runs"))
        for (const r of db
          .prepare(
            "SELECT run_id AS id, status FROM ci_runs WHERE status != 'completed'",
          )
          .all())
          out.push(`run ${String(r.id)} ${String(r.status)}`);
    } finally {
      db.close();
    }
  }
  return out;
}
