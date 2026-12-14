// Push hooks in the Repo DO's SQL (migrations/pushhooks): the registration a push judges by, and
// every run githost witnessed. Synchronous, called inside the Repo DO's transactions.
import type { SqlStorage } from "@cloudflare/workers-types";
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
export function readBundle(
  sql: SqlStorage,
  bundle: string,
): string | undefined {
  return (
    sql
      .exec<{
        code: string | null;
      }>(
        "SELECT code FROM push_hook_registration WHERE id = 1 AND bundle = ?",
        bundle,
      )
      .toArray()[0]?.code ?? undefined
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

/**
 * The newest runs, newest first: at most `limit` (≤ 101: a page of 100 and one more that says
 * there are more), and only those older than run `before` when it's given.
 */
export function listRuns(
  sql: SqlStorage,
  limit: number,
  before: number = Number.MAX_SAFE_INTEGER,
): RunRow[] {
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
      "SELECT * FROM push_hook_runs WHERE seq < ? ORDER BY seq DESC LIMIT ?",
      before,
      Math.max(1, Math.min(101, limit)),
    )
    .toArray()
    .map((r) => ({
      ...r,
      event: r.event as Run["event"],
      outcome: r.outcome as Run["outcome"],
    }));
}

/**
 * New register.ts files a repository may register a UTC day: each is run once in the Loader, a new
 * Dynamic Worker billed per unique Worker per day (docs/selfhost/deploy.md), so a stranger's
 * repository can't make them without end. Generous for a person or agent iterating on hooks; an
 * admin's ways out (removing register.ts, `-o githost.hooks=skip`) register nothing and stay open.
 */
export const REGISTERING_PER_DAY = 100;
const DAY_MS = 86_400_000;

/** One registering push's admission: counted when admitted. */
export interface Registering {
  ok: boolean;
  /** Registrations today, this one included when admitted. */
  count: number;
  limit: number;
  /** When the count starts again (ms since the epoch: the next 00:00 UTC). */
  resets: number;
}

/** Admit (and count) one registration today, or say it's past the day's limit. */
export function admitRegistering(sql: SqlStorage, now: number): Registering {
  const day = Math.floor(now / DAY_MS);
  const resets = (day + 1) * DAY_MS;
  const count = registeredOn(sql, day);
  if (count >= REGISTERING_PER_DAY)
    return { ok: false, count, limit: REGISTERING_PER_DAY, resets };
  sql.exec(
    `INSERT INTO push_hook_registering (day, count) VALUES (?, 1)
     ON CONFLICT (day) DO UPDATE SET count = count + 1`,
    day,
  );
  sql.exec("DELETE FROM push_hook_registering WHERE day < ?", day - 7);
  return { ok: true, count: count + 1, limit: REGISTERING_PER_DAY, resets };
}

/** Registrations today, and the day's limit (the push-hooks API). */
export function registeringToday(
  sql: SqlStorage,
  now: number,
): { count: number; limit: number; resets: number } {
  const day = Math.floor(now / DAY_MS);
  return {
    count: registeredOn(sql, day),
    limit: REGISTERING_PER_DAY,
    resets: (day + 1) * DAY_MS,
  };
}

function registeredOn(sql: SqlStorage, day: number): number {
  return (
    sql
      .exec<{
        count: number;
      }>("SELECT count FROM push_hook_registering WHERE day = ?", day)
      .toArray()[0]?.count ?? 0
  );
}

// ---- `pushed` reactions applied (migrations/pushhooks/0003-pushed.sql) ----

const PUSHED_KEPT_MS = 7 * 86_400_000;

/** The hooks whose reaction to event `seq` was already applied. */
export function pushedApplied(sql: SqlStorage, seq: number): Set<string> {
  return new Set(
    sql
      .exec<{ hook: string }>(
        "SELECT hook FROM push_hook_pushed WHERE seq = ?",
        seq,
      )
      .toArray()
      .map((r) => r.hook),
  );
}

/**
 * Take hook's reaction to event `seq` for applying, in the caller's transaction: true the first
 * time, false for a retry (or an overlapping attempt) that comes after it.
 */
export function takePushed(
  sql: SqlStorage,
  seq: number,
  hook: string,
  now: number,
): boolean {
  const before = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM push_hook_pushed WHERE seq = ? AND hook = ?",
      seq,
      hook,
    )
    .one().n;
  if (before > 0) return false;
  sql.exec(
    "INSERT INTO push_hook_pushed (seq, hook, at) VALUES (?, ?, ?)",
    seq,
    hook,
    now,
  );
  sql.exec("DELETE FROM push_hook_pushed WHERE at < ?", now - PUSHED_KEPT_MS);
  return true;
}

/** At most this many comments on issue files a push, over all its hooks: each branch's is a commit. */
export const PUSHED_FILE_COMMENTS = 3;

/** A `pushed` reaction's comment on an issue file, waiting for its commit (Repo.pushedFiles). */
export type PendingFile = {
  seq: number;
  hook: string;
  i: number;
  n: number;
  path: string;
  ref: string;
  body: string;
  pusher: string;
  push_ref: string;
  old: string;
  new: string;
  at: number;
};

/** Queue a comment on an issue file, in the transaction that applies the reaction. */
export function queueFile(sql: SqlStorage, f: PendingFile): void {
  sql.exec(
    `INSERT OR IGNORE INTO push_hook_files (seq, hook, i, n, path, ref, body, pusher, push_ref, old, new, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    f.seq,
    f.hook,
    f.i,
    f.n,
    f.path,
    f.ref,
    f.body,
    f.pusher,
    f.push_ref,
    f.old,
    f.new,
    f.at,
  );
}

/** The comments on issue files event `seq` still has to commit (≤ PUSHED_FILE_COMMENTS). */
export function pendingFiles(sql: SqlStorage, seq: number): PendingFile[] {
  return sql
    .exec<PendingFile>(
      "SELECT * FROM push_hook_files WHERE seq = ? ORDER BY hook, i LIMIT ?",
      seq,
      PUSHED_FILE_COMMENTS,
    )
    .toArray();
}

/** Done with event `seq`'s comments on `ref`'s issue files: written, or failed and recorded. */
export function dropFiles(sql: SqlStorage, seq: number, ref: string): void {
  sql.exec("DELETE FROM push_hook_files WHERE seq = ? AND ref = ?", seq, ref);
}
