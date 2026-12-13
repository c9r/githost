// Push hooks in the Repo DO's SQL (migrations/pushhooks): the registration a push judges by, and
// every run githost witnessed. Synchronous, called inside the Repo DO's transactions.
import type { PushHooksWrite, Registration, Run } from "./types";

/** Runs kept per repository, newest first; older ones go in the transaction that adds new ones. */
export const PUSH_HOOK_RUNS_MAX = 10_000;
/** Runs one push may record (refs × hooks, each bounded: 21 refs, 64 hooks), at most. */
export const PUSH_HOOK_RUNS_PER_PUSH = 21 * 64;

export function readRegistration(sql: SqlStorage): Registration | null {
  const row = sql
    .exec<{
      tree: string;
      bundle: string | null;
      hooks: string;
      builtins: string;
    }>(
      "SELECT tree, bundle, hooks, builtins FROM push_hook_registration WHERE id = 1",
    )
    .toArray()[0];
  if (row === undefined) return null;
  return {
    tree: row.tree,
    bundle: row.bundle,
    hooks: JSON.parse(row.hooks) as Registration["hooks"],
    builtins: JSON.parse(row.builtins) as Registration["builtins"],
  };
}

/** register.ts's stripped JavaScript, for the Loader's code callback; null if `bundle` isn't the current one. */
export function readBundle(sql: SqlStorage, bundle: string): string | null {
  return (
    sql
      .exec<{
        code: string | null;
      }>(
        "SELECT code FROM push_hook_registration WHERE id = 1 AND bundle = ?",
        bundle,
      )
      .toArray()[0]?.code ?? null
  );
}

/** Record `w`'s runs, and its registration when `applied` says its default-branch update went ahead. */
export function writePushHooks(
  sql: SqlStorage,
  w: PushHooksWrite,
  applied: (ref: string) => boolean,
  now: number,
): void {
  recordRuns(sql, w.agent, w.runs, now);
  const reg = w.registration;
  if (reg === undefined || !applied(reg.ref)) return;
  if (reg.registration === null) {
    sql.exec("DELETE FROM push_hook_registration");
    return;
  }
  const r = reg.registration;
  sql.exec(
    `INSERT INTO push_hook_registration (id, tree, bundle, code, hooks, builtins, agent, at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET tree = excluded.tree, bundle = excluded.bundle,
       code = CASE WHEN excluded.code IS NULL AND excluded.bundle = push_hook_registration.bundle
         THEN push_hook_registration.code ELSE excluded.code END, hooks = excluded.hooks, builtins = excluded.builtins,
       agent = excluded.agent, at = excluded.at`,
    r.tree,
    r.bundle,
    reg.code,
    JSON.stringify(r.hooks),
    JSON.stringify(r.builtins),
    w.agent,
    now,
  );
}

export function recordRuns(
  sql: SqlStorage,
  agent: string,
  runs: Run[],
  now: number,
): void {
  if (runs.length === 0) return;
  for (const r of runs.slice(0, PUSH_HOOK_RUNS_PER_PUSH))
    sql.exec(
      `INSERT INTO push_hook_runs (agent, ref, old, new, hook, event, outcome, message, ms, bundle, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      agent,
      r.ref,
      r.old,
      r.new,
      r.hook,
      r.event,
      r.outcome,
      r.message,
      r.ms,
      r.bundle,
      now,
    );
  sql.exec(
    "DELETE FROM push_hook_runs WHERE seq <= (SELECT max(seq) FROM push_hook_runs) - ?",
    PUSH_HOOK_RUNS_MAX,
  );
}

export interface RunRow extends Run {
  seq: number;
  agent: string;
  at: number;
}

/** The newest runs, newest first: at most `limit` (≤ 100). */
export function listRuns(sql: SqlStorage, limit: number): RunRow[] {
  return sql
    .exec<{
      seq: number;
      agent: string;
      ref: string;
      old: string;
      new: string;
      hook: string;
      event: string;
      outcome: string;
      message: string | null;
      ms: number;
      bundle: string | null;
      at: number;
    }>(
      "SELECT * FROM push_hook_runs ORDER BY seq DESC LIMIT ?",
      Math.max(1, Math.min(100, limit)),
    )
    .toArray()
    .map((r) => ({
      ...r,
      event: "push" as const,
      outcome: r.outcome as Run["outcome"],
    }));
}
