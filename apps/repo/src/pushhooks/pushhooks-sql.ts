// The push hooks' tables (migrations/pushhooks): the registration a push judges by, its runs, and
// the day's registrations. Synchronous, called inside RepoDomain's transactions. Main's gateway
// pushhooks/store.ts, for the tables that judging uses; the reactions' are this one's own.
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type {
  ModsPermissions,
  RegisteredHook,
  Registration,
  Run,
  RunCause,
} from "@githost/hooks/types";
import migration0001 from "../../migrations/pushhooks/0001-pushhooks.sql";
import migration0002 from "../../migrations/pushhooks/0002-pushed.sql";
import migration0003 from "../../migrations/pushhooks/0003-landings.sql";
import migration0004 from "../../migrations/pushhooks/0004-spent.sql";
import migration0005 from "../../migrations/pushhooks/0005-starts.sql";
import migration0006 from "../../migrations/pushhooks/0006-schedules.sql";
import migration0007 from "../../migrations/pushhooks/0007-builtins-gone.sql";
import migration0008 from "../../migrations/pushhooks/0008-mods-bot.sql";
import migration0009 from "../../migrations/pushhooks/0009-wakes.sql";
import {
  REGISTERING_PER_DAY,
  RUNS_MAX,
  RUNS_PER_PUSH,
  type Landing,
  type Registering,
  type RegistrationWrite,
  type RunRow,
} from "./pushhooks.ts";

const pushhooksMigrations: readonly Migration[] = [
  { aspect: "pushhooks", version: 1, name: "pushhooks", sql: migration0001 },
  { aspect: "pushhooks", version: 2, name: "pushed", sql: migration0002 },
  { aspect: "pushhooks", version: 3, name: "landings", sql: migration0003 },
  { aspect: "pushhooks", version: 4, name: "spent", sql: migration0004 },
  { aspect: "pushhooks", version: 5, name: "starts", sql: migration0005 },
  { aspect: "pushhooks", version: 6, name: "schedules", sql: migration0006 },
  {
    aspect: "pushhooks",
    version: 7,
    name: "builtins-gone",
    sql: migration0007,
  },
  { aspect: "pushhooks", version: 8, name: "mods-bot", sql: migration0008 },
  { aspect: "pushhooks", version: 9, name: "wakes", sql: migration0009 },
];

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** A page of runs, at most (and one more says there are more). */
const RUNS_PAGE_MAX = 100;

type RegistrationRow = {
  readonly tree: string;
  readonly bundle: string | null;
  readonly code: string | null;
  readonly hooks: string;
  readonly permissions: string | null;
};

/** The stored registration and its code, or null. */
function selectRegistration(sql: SqlStorage): {
  readonly registration: Registration;
  readonly code: string | null;
} | null {
  const row = sql
    .exec<RegistrationRow>(
      "SELECT tree, bundle, code, hooks, permissions FROM push_hook_registration WHERE id = 1",
    )
    .toArray()[0];
  if (row === undefined) return null;
  return {
    registration: {
      tree: row.tree,
      bundle: row.bundle,
      // Written only by writeRegistration from a checked Registration; one written before hooks
      // could hear other work has no `work`, which is false.
      hooks: (
        JSON.parse(row.hooks) as (Omit<RegisteredHook, "work"> & {
          readonly work?: boolean;
        })[]
      ).map((h) => ({
        ...h,
        work: h.work === true,
      })),
      permissions:
        row.permissions === null
          ? null
          : (JSON.parse(row.permissions) as ModsPermissions),
    },
    code: row.code,
  };
}

/** How the registered register.ts landed, or null when nothing is registered. */
function selectLanding(
  sql: SqlStorage,
): (Landing & { readonly act: Acts.Val }) | null {
  const row = sql
    .exec<{ act: number; landing: string }>(
      "SELECT act, landing FROM push_hook_registration WHERE id = 1",
    )
    .toArray()[0];
  if (row === undefined) return null;
  return {
    // Written only by writeRegistration, from a typed value.
    ...(JSON.parse(row.landing) as Omit<Landing, "act">),
    act: ActsSql.select(sql, row.act),
  };
}

/**
 * Write (or, for `.githost/` removed, delete) the registration, in the update's transaction. A
 * register.ts the update didn't change keeps how it landed: whoever changed only the config answers
 * for none of it.
 */
function writeRegistration(
  sql: SqlStorage,
  w: RegistrationWrite,
  landing: Landing,
  now: number,
): void {
  if (w.registration === null) {
    sql.exec("DELETE FROM push_hook_registration");
    return;
  }
  const r = w.registration;
  const { act, ...moved } = landing;
  sql.exec(
    `INSERT INTO push_hook_registration (id, tree, bundle, code, hooks, permissions, agent, at, act, landing)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET tree = excluded.tree, bundle = excluded.bundle,
       code = CASE WHEN excluded.code IS NULL AND excluded.bundle = push_hook_registration.bundle
         THEN push_hook_registration.code ELSE excluded.code END, hooks = excluded.hooks,
       permissions = excluded.permissions,
       agent = excluded.agent, at = excluded.at,
       act = CASE WHEN excluded.bundle = push_hook_registration.bundle
         THEN push_hook_registration.act ELSE excluded.act END,
       landing = CASE WHEN excluded.bundle = push_hook_registration.bundle
         THEN push_hook_registration.landing ELSE excluded.landing END`,
    r.tree,
    r.bundle,
    w.code,
    JSON.stringify(r.hooks),
    r.permissions === null ? null : JSON.stringify(r.permissions),
    act.login ?? "anonymous",
    now,
    ActsSql.put(sql, act),
    JSON.stringify(moved),
  );
}

/** Runs looked back over for a hook's last one (lastOutcome). */
const LOOK_BACK = 100;

/** The outcome of `hook`'s last run, among the newest LOOK_BACK of every hook's; null: none there. */
function lastOutcome(sql: SqlStorage, hook: string): string | null {
  return (
    sql
      .exec<{ outcome: string }>(
        `SELECT outcome FROM (SELECT seq, hook, outcome FROM push_hook_runs ORDER BY seq DESC LIMIT ?)
         WHERE hook = ? ORDER BY seq DESC LIMIT 1`,
        LOOK_BACK,
        hook,
      )
      .toArray()[0]?.outcome ?? null
  );
}

/** Record `runs` (at most RUNS_PER_PUSH), and drop what falls past RUNS_MAX. */
function insertRuns(
  sql: SqlStorage,
  agent: string,
  runs: readonly Run[],
  now: number,
): number[] {
  if (runs.length === 0) return [];
  const seqs: number[] = [];
  for (const r of runs.slice(0, RUNS_PER_PUSH))
    seqs.push(
      sql
        .exec<{ seq: number }>(
          `INSERT INTO push_hook_runs (agent, ref, old, new, hook, event, outcome, message, ms, bundle, at, cause, draft)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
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
          r.cause === undefined ? null : JSON.stringify(r.cause),
          r.draft === true ? 1 : 0,
        )
        .one().seq,
    );
  sql.exec(
    "DELETE FROM push_hook_runs WHERE seq <= (SELECT max(seq) FROM push_hook_runs) - ?",
    RUNS_MAX,
  );
  return seqs;
}

/**
 * Something a hook asked for couldn't be done, found after its run was recorded (its effects are
 * their own messages): the run becomes `threw`, its message saying so after what it logged.
 */
function failRun(sql: SqlStorage, seq: number, why: string): void {
  sql.exec(
    `UPDATE push_hook_runs SET
       message = substr(CASE WHEN message IS NULL THEN ?1 ELSE message || '; ' || ?1 END, 1, 2000),
       outcome = CASE WHEN outcome = 'pass' THEN 'threw' ELSE outcome END
     WHERE seq = ?2`,
    why,
    seq,
  );
}

/** What a hook said, added to its run without changing how it came out. */
function noteRun(sql: SqlStorage, seq: number, said: string): void {
  sql.exec(
    `UPDATE push_hook_runs SET
       message = substr(CASE WHEN message IS NULL THEN ?1 ELSE message || '; ' || ?1 END, 1, 2000)
     WHERE seq = ?2`,
    said,
    seq,
  );
}

/**
 * Something a hook asked for that wasn't done, put first on its run without changing how it came out:
 * a run that passed is listed as one, so its message must show this before a long log that's cut.
 */
function headRun(sql: SqlStorage, seq: number, said: string): void {
  sql.exec(
    `UPDATE push_hook_runs SET
       message = substr(CASE WHEN message IS NULL THEN ?1 ELSE ?1 || '; ' || message END, 1, 2000)
     WHERE seq = ?2`,
    said,
    seq,
  );
}

/** How many agents `hook` asked to start since `since`. */
function startsSince(sql: SqlStorage, hook: string, since: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM push_hook_starts WHERE hook = ? AND at >= ?",
      hook,
      since,
    )
    .one().n;
}

/** How many times `hook` asked an agent to look now in the hour before `now`. */
function wakesLately(sql: SqlStorage, hook: string, now: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM push_hook_wakes WHERE hook = ? AND at > ?",
      hook,
      now - HOUR_MS,
    )
    .one().n;
}

/** `hook` asks `agents` to look now, in the transaction that tells them. Drops what's past an hour. */
function insertWakes(
  sql: SqlStorage,
  hook: string,
  agents: readonly number[],
  now: number,
): void {
  sql.exec("DELETE FROM push_hook_wakes WHERE at <= ?", now - HOUR_MS);
  if (agents.length === 0) return;
  sql.exec(
    "INSERT INTO push_hook_wakes (hook, agent, at) SELECT ?, value, ? FROM json_each(?)",
    hook,
    now,
    JSON.stringify(agents),
  );
}

/** A start asked for, in the transaction that records its run. Drops what's past a day. */
function insertStart(
  sql: SqlStorage,
  start: {
    readonly key: string;
    readonly run: number;
    readonly hook: string;
    readonly agent: string;
  },
  now: number,
): void {
  sql.exec("DELETE FROM push_hook_starts WHERE at < ?", now - DAY_MS);
  sql.exec(
    "INSERT OR IGNORE INTO push_hook_starts (key, run, hook, agent, at) VALUES (?, ?, ?, ?, ?)",
    start.key,
    start.run,
    start.hook,
    start.agent,
    now,
  );
}

/** The agent a start picked from its event (a StartPick), once it's known: what its answer names. */
function setStartAgent(sql: SqlStorage, key: string, agent: string): void {
  sql.exec("UPDATE push_hook_starts SET agent = ? WHERE key = ?", agent, key);
}

/** auth's answer to a start, taken once: the start, the first time; undefined after, or for none. */
function answerStart(
  sql: SqlStorage,
  key: string,
  now: number,
): { readonly run: number; readonly agent: string } | undefined {
  return sql
    .exec<{ run: number; agent: string }>(
      "UPDATE push_hook_starts SET answered = ? WHERE key = ? AND answered IS NULL RETURNING run, agent",
      now,
      key,
    )
    .toArray()[0];
}

type RunDbRow = {
  readonly seq: number;
  readonly agent: string;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  readonly hook: string;
  readonly event: string;
  readonly outcome: string;
  readonly message: string | null;
  readonly ms: number;
  readonly bundle: string | null;
  readonly at: number;
  readonly cause: string | null;
};

/**
 * The newest runs, newest first: at most `limit` + 1 (the one more says there are more), older
 * than run `before` when given.
 */
function selectRuns(
  sql: SqlStorage,
  limit: number,
  before: number | null,
  drafts: boolean,
): RunRow[] {
  return sql
    .exec<RunDbRow>(
      `SELECT seq, agent, ref, old, new, hook, event, outcome, message, ms, bundle, at, cause
       FROM push_hook_runs WHERE seq < ? AND draft <= ? ORDER BY seq DESC LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER,
      drafts ? 1 : 0,
      Math.max(1, Math.min(RUNS_PAGE_MAX, limit)) + 1,
    )
    .toArray()
    .map(({ cause, ...r }) => ({
      ...r,
      ...(cause === null ? {} : { cause: JSON.parse(cause) as RunCause }),
      // Written only by insertRuns from typed runs.
      event: r.event as Run["event"],
      outcome: r.outcome as Run["outcome"],
    }));
}

function dayOf(now: number): number {
  return Math.floor(now / DAY_MS);
}

/** Registrations today, the limit, and when the count starts again. */
function selectRegistering(sql: SqlStorage, now: number): Registering {
  const day = dayOf(now);
  const count =
    sql
      .exec<{
        count: number;
      }>("SELECT count FROM push_hook_registering WHERE day = ?", day)
      .toArray()[0]?.count ?? 0;
  return { count, limit: REGISTERING_PER_DAY, resets: (day + 1) * DAY_MS };
}

/** Count one registration today, in the caller's transaction; keeps a week. */
function countRegistering(sql: SqlStorage, now: number): void {
  const day = dayOf(now);
  sql.exec(
    `INSERT INTO push_hook_registering (day, count) VALUES (?, 1)
     ON CONFLICT (day) DO UPDATE SET count = count + 1`,
    day,
  );
  sql.exec("DELETE FROM push_hook_registering WHERE day < ?", day - 7);
}

const PUSHED_KEPT_MS = 7 * DAY_MS;

/** The hooks whose reaction to `event` was already taken. */
function selectPushedApplied(sql: SqlStorage, event: string): Set<string> {
  return new Set(
    sql
      .exec<{ hook: string }>(
        "SELECT hook FROM push_hook_pushed WHERE event = ?",
        event,
      )
      .toArray()
      .map((r) => r.hook),
  );
}

/**
 * Take `hook`'s reaction to `event` for applying, in the caller's transaction: true the first time,
 * false for a retry that comes after it. Drops what's past a week.
 */
function takePushed(
  sql: SqlStorage,
  event: string,
  hook: string,
  now: number,
): boolean {
  const taken = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM push_hook_pushed WHERE event = ? AND hook = ?",
      event,
      hook,
    )
    .one().n;
  if (taken > 0) return false;
  sql.exec(
    "INSERT INTO push_hook_pushed (event, hook, at) VALUES (?, ?, ?)",
    event,
    hook,
    now,
  );
  sql.exec("DELETE FROM push_hook_pushed WHERE at < ?", now - PUSHED_KEPT_MS);
  return true;
}

/** What has been done about one cause: by a hook, and the commits among it by every hook. */
interface Spent {
  readonly effects: number;
  readonly commits: number;
  readonly everyCommit: number;
}

function selectSpent(sql: SqlStorage, cause: string, hook: string): Spent {
  return sql
    .exec<{ effects: number; commits: number; everyCommit: number }>(
      `SELECT coalesce(sum(CASE WHEN hook = ?2 THEN effects END), 0) AS effects,
              coalesce(sum(CASE WHEN hook = ?2 THEN commits END), 0) AS commits,
              coalesce(sum(commits), 0) AS everyCommit
       FROM push_hook_spent WHERE cause = ?1`,
      cause,
      hook,
    )
    .one();
}

/** Keep it, in the transaction that does it. Drops what's past a week. */
function putSpent(
  sql: SqlStorage,
  cause: string,
  hook: string,
  spent: Pick<Spent, "effects" | "commits">,
  now: number,
): void {
  sql.exec(
    `INSERT INTO push_hook_spent (cause, hook, effects, commits, at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (cause, hook) DO UPDATE SET effects = excluded.effects, commits = excluded.commits,
       at = excluded.at`,
    cause,
    hook,
    spent.effects,
    spent.commits,
    now,
  );
  sql.exec("DELETE FROM push_hook_spent WHERE at < ?", now - PUSHED_KEPT_MS);
}

export {
  answerStart,
  insertStart,
  insertWakes,
  wakesLately,
  setStartAgent,
  noteRun,
  headRun,
  startsSince,
  countRegistering,
  putSpent,
  selectPushedApplied,
  selectSpent,
  takePushed,
  failRun,
  insertRuns,
  lastOutcome,
  pushhooksMigrations as migrations,
  RUNS_PAGE_MAX,
  selectLanding,
  selectRegistering,
  selectRegistration,
  selectRuns,
  writeRegistration,
};
