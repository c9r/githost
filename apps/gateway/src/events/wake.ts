// Waking an agent whose session isn't taking (program project/notify notebooks/plugin.md, "With
// runner"; notebooks/core.md, round 6). An agent takes its deliveries by long-poll (Inbox.take)
// and acknowledges each one. The rule, judged by checkWake:
//
//   while a settled line is unacknowledged (ready, or leased to a take that never acked it), no
//   take is waiting and none began within WAKE_AFTER_MS, the agent is woken: one message on the
//   wake queue. If nothing takes after it, it's said again with backoff (REWAKE_MS doubling,
//   at most WAKE_TRIES times), and sooner (WAKE_AFTER_MS) when something waits that the last one
//   didn't name.
//
// It's judged on what waits, not on what just fired: a change that folds into an unread thread
// fires nothing, and a line leased to a take whose session died is not ready, yet both wait. The
// Inbox looks after each settle, in its "wake" alarm pass (scheduled for the next moment the
// answer can change), and when a runner reports the session asleep (Inbox.asleep). Only an Inbox
// that has been taken from says anything: a person's, or an agent's that never ran a session,
// has no session to wake.
//
// Whether a session is asleep, and whether these causes may wake it, is the wake consumer's to
// judge (the runner's): the Inbox knows only that something waits and who caused it.
//
// The message: { agent, authors, reasons, at }. `authors` are the logins that caused what waits,
// lowercased, deduplicated, at most WAKE_AUTHORS; `reasons` the waiting lines' reasons, so a
// reason can carry a rule of its own (a `message` wakes from anyone under the same root).
//
// The first take after a wake was said puts { agent, took: true, at } on the same queue, so the
// consumer can clear a running session's "unheard" mark as soon as the agent is listening again.

import type { SqlStorage } from "@cloudflare/workers-types";
import { HOOK_ACTOR } from "../pushhooks/types";

/** A take within this long means the agent's session is taking: about two long-polls. */
export const WAKE_AFTER_MS = 60_000;
/** The first re-wake waits this long; each next one twice the last. */
export const REWAKE_MS = 60_000;
/** The most wakes said for the same causes before a take: 1 + 2 + 4 + 8 + 16 minutes of tries. */
export const WAKE_TRIES = 6;
/**
 * The most authors a wake names: ≤ 4 KB of logins, and the consumer judges them all in local SQL
 * (Account wakeCheck) with at most one profile read. Past it, a wake judges the first 100
 * distinct authors of what waits; more than that many different people at once isn't the tree's
 * own work an agent wakes for.
 */
export const WAKE_AUTHORS = 100;
/** The most waiting lines one check reads for their causes (DO-local). */
const CAUSE_ROWS = 200;

export interface WakeMessage {
  agent: string;
  authors: string[];
  at: number;
  /**
   * Why it's waiting, by the reasons of what's waiting (e.g. ["message"]): each may carry its own
   * rule for who may wake it (runners/wake-consumer.ts). Absent: the tree rule.
   */
  reasons?: string[] | undefined;
  /**
   * Authors of what waits who can write to its repository where the agent can too (teammates,
   * program design.md "Who may reach whose agent"): any one wakes it. A "send" line's author is in
   * neither list. Absent when no line asked for now.
   *
   * Filled from what collab already judged: the authors of the "now" lines waiting in `repo` (a
   * commenter's "now" stands only where they can write, issues/reach.ts), never the agent. The
   * consumer checks the rest, that the agent can write in `repo` too, with one fixed call.
   */
  writers?: string[] | undefined;
  /**
   * The repository (`owner/name`) of the newest waiting "now" line, whose authors are `writers`.
   * Only one is named, so the consumer's check is one call whatever waits.
   */
  repo?: string | undefined;
}

/** The agent took after a wake was said: it's listening again. */
export interface TookMessage {
  agent: string;
  took: true;
  /** When the take began, by the Inbox's clock. */
  at: number;
}

type Row = {
  login: string | null;
  took_at: number | null;
  sent_at: number | null;
  tries: number;
  said: string | null;
};

const rowOf = (sql: SqlStorage): Row | undefined =>
  sql
    .exec<Row>(
      "SELECT login, took_at, sent_at, tries, said FROM wake WHERE k = 1",
    )
    .toArray()[0];

/**
 * A take began: the agent is taking, and what waits now is judged afresh. Returns the message to
 * send when a wake was said since the last take, else undefined. DO-local; the caller sends it
 * (one subrequest).
 */
export function tookNow(
  sql: SqlStorage,
  login: string,
  at: number,
): TookMessage | undefined {
  const said = rowOf(sql)?.sent_at ?? null;
  sql.exec(
    `INSERT INTO wake (k, login, took_at, sent_at, tries, said) VALUES (1, ?, ?, NULL, 0, NULL)
     ON CONFLICT (k) DO UPDATE SET login = excluded.login, took_at = excluded.took_at, sent_at = NULL, tries = 0, said = NULL`,
    login,
    at,
  );
  return said === null
    ? undefined
    : { agent: login.toLowerCase(), took: true, at };
}

/**
 * The runner says the session went to sleep: whatever take was open belonged to it, so the last
 * take counts as a minute old, and a wake already said counts for nothing (it was said to a
 * session that has only now gone). DO-local.
 */
export function sleptNow(sql: SqlStorage, at: number): void {
  sql.exec(
    "UPDATE wake SET took_at = MIN(COALESCE(took_at, ?), ?), sent_at = NULL, tries = 0, said = NULL WHERE k = 1",
    at - WAKE_AFTER_MS,
    at - WAKE_AFTER_MS,
  );
}

/**
 * Who caused a fired line, for its wake: its actor and the people in its change. A hook's notice
 * speaks for a push, so its wake looks through the hook to the pusher (the actor's owner,
 * events/notify.ts) and wakes whom the pusher's own word would; the copy still names the hook.
 * Another agent's owner is its maker, not who spoke: only the hook is looked through.
 */
export function wakeAuthors(f: {
  actor?: { login: string; owner?: string | undefined } | undefined;
  change: { by: string[] };
}): (string | undefined)[] {
  const pusher = f.actor?.login === HOOK_ACTOR ? f.actor.owner : undefined;
  return [
    pusher ?? f.actor?.login,
    ...f.change.by.map((b) => (b === HOOK_ACTOR ? pusher : b)),
  ];
}

const lower = (causedBy: (string | undefined)[]): string[] => [
  ...new Set(
    causedBy
      .filter((a): a is string => a !== undefined && a !== "")
      .map((a) => a.toLowerCase()),
  ),
];

/**
 * What waits unacknowledged in the agent's channel (events/slots.ts: fired, not delivered at that
 * token, its thread unread), leased or not: its authors and reasons. A line its commenter only
 * sent (reach `send`) isn't among them: it waits for the agent's next pause and never wakes it,
 * so it never spends the owner's budget by itself. DO-local.
 */
export function waiting(sql: SqlStorage): {
  authors: string[];
  reasons: string[];
  /** The newest waiting "now" line's repository and the authors of its "now" lines. */
  asked?: { repo: string; writers: string[] } | undefined;
} {
  const rows = sql
    .exec<{ actor: string | null; by: string; reason: string }>(
      `SELECT th.actor, s.by, th.reason FROM slots s JOIN threads th ON th.key = s.key
       WHERE s.fired IS NOT NULL AND (s.delivered IS NULL OR s.delivered != s.fired)
         AND th.unread = 1 AND th.done = 0 AND (s.reach IS NULL OR s.reach != 'send')
       ORDER BY th.updated_at LIMIT ?`,
      CAUSE_ROWS,
    )
    .toArray();
  const causes = rows.flatMap((r) =>
    wakeAuthors({
      actor:
        r.actor !== null
          ? (JSON.parse(r.actor) as { login: string; owner?: string })
          : undefined,
      change: { by: JSON.parse(r.by) as string[] },
    }),
  );
  const now = sql
    .exec<{ repo_name: string; actor: string | null }>(
      `SELECT th.repo_name, th.actor FROM slots s JOIN threads th ON th.key = s.key
       WHERE s.fired IS NOT NULL AND (s.delivered IS NULL OR s.delivered != s.fired)
         AND th.unread = 1 AND th.done = 0 AND s.reach = 'now' AND th.repo_name != ''
       ORDER BY th.updated_at DESC LIMIT ?`,
      CAUSE_ROWS,
    )
    .toArray();
  const repo = now[0]?.repo_name;
  const writers =
    repo === undefined
      ? []
      : lower(
          now
            .filter((r) => r.repo_name === repo && r.actor !== null)
            .map(
              (r) => (JSON.parse(r.actor ?? "{}") as { login?: string }).login,
            ),
        );
  return {
    authors: lower(causes),
    reasons: [...new Set(rows.map((r) => r.reason))].sort(),
    ...(repo !== undefined && writers.length > 0
      ? { asked: { repo, writers } }
      : {}),
  };
}

/** One cause's key in `said`: what a later wake compares to find what's new. */
const keysOf = (w: { authors: string[]; reasons: string[] }): string[] => [
  ...w.authors.map((a) => `a:${a}`),
  ...w.reasons.map((r) => `r:${r}`),
];

/** A wake marked said (checkWake), and the mark as it was before: what unsay puts back. */
export interface WakeSaid {
  at: number;
  before: { sent_at: number | null; tries: number; said: string | null };
}

/**
 * The wake marked said wasn't sent (the queue refused it): the mark goes back to what it was, so
 * the next pass judges it again. Marking before the send is what keeps two passes from both
 * sending; only this one's mark is undone (a take or a newer wake since leaves theirs).
 */
export function unsayWake(sql: SqlStorage, s: WakeSaid): void {
  sql.exec(
    "UPDATE wake SET sent_at = ?, tries = ?, said = ? WHERE k = 1 AND sent_at = ?",
    s.before.sent_at,
    s.before.tries,
    s.before.said,
    s.at,
  );
}

/**
 * Judge a wake now (the rule above). `login` is the agent's, where the caller knows it (settle);
 * the alarm's pass uses the one its last take left. `listening` is whether a take is waiting in
 * this Inbox. Returns the wake to send (marked said; the caller sends it, one subrequest) and when
 * the answer may next change (undefined: only a new settle, take or sleep can change it).
 */
export function checkWake(
  sql: SqlStorage,
  login: string | undefined,
  listening: boolean,
  at: number,
): { wake?: WakeMessage; said?: WakeSaid; next: number | undefined } {
  const row = rowOf(sql);
  // Never taken from: no session to wake.
  if (row === undefined || row.took_at === null) return { next: undefined };
  const agent = login ?? row.login;
  if (agent === null) return { next: undefined };
  const w = waiting(sql);
  if (w.reasons.length === 0) return { next: undefined };
  // A take is open: if it belongs to a session that's gone, it ends within WAIT_MAX_S.
  if (listening) return { next: at + WAKE_AFTER_MS };
  const quiet = row.took_at + WAKE_AFTER_MS;
  if (at < quiet) return { next: quiet };
  let due = at;
  if (row.sent_at !== null) {
    const said = new Set(
      row.said !== null ? (JSON.parse(row.said) as string[]) : [],
    );
    const fresh = keysOf(w).some((k) => !said.has(k));
    const again =
      row.tries < WAKE_TRIES
        ? row.sent_at + REWAKE_MS * 2 ** Math.max(row.tries - 1, 0)
        : undefined;
    const soonest = fresh ? row.sent_at + WAKE_AFTER_MS : undefined;
    const next = Math.min(again ?? Infinity, soonest ?? Infinity);
    if (next === Infinity) return { next: undefined };
    due = next;
  }
  if (at < due) return { next: due };
  const said = [
    ...new Set([
      ...(row.said !== null ? (JSON.parse(row.said) as string[]) : []),
      ...keysOf(w),
    ]),
  ];
  const tries = row.tries + 1;
  const self = agent.toLowerCase();
  const writers = w.asked?.writers.filter((x) => x !== self) ?? [];
  sql.exec(
    "UPDATE wake SET login = ?, sent_at = ?, tries = ?, said = ? WHERE k = 1",
    agent,
    at,
    tries,
    JSON.stringify(said),
  );
  return {
    wake: {
      agent: agent.toLowerCase(),
      authors: w.authors.slice(0, WAKE_AUTHORS),
      reasons: w.reasons,
      ...(w.asked !== undefined && writers.length > 0
        ? { writers: writers.slice(0, WAKE_AUTHORS), repo: w.asked.repo }
        : {}),
      at,
    },
    said: {
      at,
      before: { sent_at: row.sent_at, tries: row.tries, said: row.said },
    },
    next: tries < WAKE_TRIES ? at + REWAKE_MS * 2 ** (tries - 1) : undefined,
  };
}
