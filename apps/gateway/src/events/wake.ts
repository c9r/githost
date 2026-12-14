// Waking an agent whose session isn't taking (program project/notify notebooks/plugin.md, "With
// runner"). An agent takes its deliveries by long-poll (Inbox.take). When a slot settles and no one
// is taking (no take waiting in this Inbox, and none in the last WAKE_AFTER_MS), the Inbox puts one
// message on the wake queue, and says it once until the agent takes again. Whether the agent has a
// session to wake, and whether this delivery should wake it, is the wake consumer's to judge (the
// runner's): the Inbox knows only that something waits and who caused it.
//
// The message: { agent, authors, reasons, at }. `authors` are the logins that caused the settled
// lines, lowercased, deduplicated, at most WAKE_AUTHORS; a line with no known author adds none.
// `reasons` are the lines' reasons, deduplicated, so a reason can carry a rule of its own: a
// `message` wakes whenever its sender may message the agent at all (events/messages.ts: the same
// root), where other reasons wake only from inside the agent's tree. A person's Inbox sends one too, once, since a person doesn't take; the consumer ignores logins it has no
// session for.
//
// The first take after a wake was said puts { agent, took: true } on the same queue, so the
// consumer can clear a running session's "unheard" mark as soon as the agent is listening again,
// not only when the session next sleeps or stops.

import { HOOK_ACTOR } from "../pushhooks/types";

/** A take within this long means the agent's session is taking: about two long-polls. */
export const WAKE_AFTER_MS = 60_000;
/**
 * The most authors a wake names: ≤ 4 KB of logins, and the consumer judges them all in local SQL
 * (Account wakeCheck) with at most one profile read. Past it, a wake judges the first 100
 * distinct authors of what waits; more than that many different people at once isn't the tree's
 * own work an agent wakes for.
 */
export const WAKE_AUTHORS = 100;

export interface WakeMessage {
  agent: string;
  authors: string[];
  at: number;
  /**
   * Why it's waiting, by the reasons of what's waiting (e.g. ["message"]): each may carry its own
   * rule for who may wake it (runners/wake-consumer.ts). Absent: the tree rule.
   */
  reasons?: string[] | undefined;
}

/** The agent took after a wake was said: it's listening again. */
export interface TookMessage {
  agent: string;
  took: true;
}

/**
 * A take began: the agent is taking, and a later wake may be said again. Returns the message to
 * send when a wake was said since the last take, else undefined. DO-local; the caller sends it
 * (one subrequest).
 */
export function tookNow(
  sql: SqlStorage,
  login: string,
  at: number,
): TookMessage | undefined {
  const said =
    sql
      .exec<{ sent_at: number | null }>("SELECT sent_at FROM wake WHERE k = 1")
      .toArray()[0]?.sent_at ?? undefined;
  sql.exec(
    "INSERT INTO wake (k, took_at, sent_at) VALUES (1, ?, NULL) ON CONFLICT (k) DO UPDATE SET took_at = excluded.took_at, sent_at = NULL",
    at,
  );
  return said === undefined
    ? undefined
    : { agent: login.toLowerCase(), took: true };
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

/**
 * The wake to send now, or undefined: something settled (`authors` and `reasons` from its lines), no take is
 * waiting, none began within WAKE_AFTER_MS, and no wake was said since the last take. Marks it
 * said. DO-local; the caller sends it (one subrequest). Declined only because a take was recent,
 * it holds the causes for recheckWake at took_at + WAKE_AFTER_MS (heldUntil): the session may have
 * gone quiet just after that take, and nothing else would look again.
 */
export function wakeDue(
  sql: SqlStorage,
  login: string,
  waiting: boolean,
  causedBy: (string | undefined)[],
  at: number,
  reasons: string[],
): WakeMessage | undefined {
  if (waiting) return undefined;
  const row = sql
    .exec<{ took_at: number | null; sent_at: number | null }>(
      "SELECT took_at, sent_at FROM wake WHERE k = 1",
    )
    .toArray()[0];
  if (row !== undefined && row.sent_at !== null) return undefined;
  if (
    row !== undefined &&
    row.took_at !== null &&
    at - row.took_at < WAKE_AFTER_MS
  ) {
    const held = heldOf(sql);
    const merged: Held = {
      login,
      causedBy: [...(held?.causedBy ?? []), ...authorsOf(causedBy)],
      reasons: [...(held?.reasons ?? []), ...reasons],
    };
    sql.exec(
      "UPDATE wake SET held = ? WHERE k = 1",
      JSON.stringify({
        login: merged.login,
        causedBy: authorsOf(merged.causedBy),
        reasons: [...new Set(merged.reasons)].sort(),
      }),
    );
    return undefined;
  }
  return said(sql, login, causedBy, reasons, at);
}

/** What settled while a take was recent (wakeDue), waiting for recheckWake. */
interface Held {
  login: string;
  causedBy: string[];
  reasons: string[];
}

function heldOf(sql: SqlStorage): Held | undefined {
  const h = sql
    .exec<{ held: string | null }>("SELECT held FROM wake WHERE k = 1")
    .toArray()[0]?.held;
  return h === undefined || h === null ? undefined : (JSON.parse(h) as Held);
}

function authorsOf(causedBy: (string | undefined)[]): string[] {
  return [
    ...new Set(
      causedBy
        .filter((a): a is string => a !== undefined && a !== "")
        .map((a) => a.toLowerCase()),
    ),
  ];
}

/** Marks the wake said (and nothing held) and returns it. */
function said(
  sql: SqlStorage,
  login: string,
  causedBy: (string | undefined)[],
  reasons: string[],
  at: number,
): WakeMessage {
  sql.exec(
    "INSERT INTO wake (k, took_at, sent_at, held) VALUES (1, NULL, ?, NULL) ON CONFLICT (k) DO UPDATE SET sent_at = excluded.sent_at, held = NULL",
    at,
  );
  return {
    agent: login.toLowerCase(),
    authors: authorsOf(causedBy).slice(0, WAKE_AUTHORS),
    reasons: [...new Set(reasons)].sort(),
    at,
  };
}

/** When held causes are due to be looked at again, or undefined when nothing is held. */
export function heldUntil(sql: SqlStorage): number | undefined {
  const row = sql
    .exec<{ took_at: number | null; held: string | null }>(
      "SELECT took_at, held FROM wake WHERE k = 1",
    )
    .toArray()[0];
  if (row === undefined || row.held === null) return undefined;
  return (row.took_at ?? 0) + WAKE_AFTER_MS;
}

/**
 * The held causes looked at again (the Inbox's "wake" alarm pass): the wake to send when a line
 * is still ready (settled, not taken) with no take waiting and none within WAKE_AFTER_MS, and when
 * to look again (null: nothing held). A line already taken, or a wake already said, lets go of
 * what was held. DO-local; the caller sends the wake (one subrequest).
 */
export function recheckWake(
  sql: SqlStorage,
  waiting: boolean,
  ready: boolean,
  at: number,
): { wake?: WakeMessage; next: number | undefined } {
  const held = heldOf(sql);
  if (held === undefined) return { next: undefined };
  const row = sql
    .exec<{ took_at: number | null; sent_at: number | null }>(
      "SELECT took_at, sent_at FROM wake WHERE k = 1",
    )
    .one();
  if (!ready || row.sent_at !== null) {
    sql.exec("UPDATE wake SET held = NULL WHERE k = 1");
    return { next: undefined };
  }
  if (waiting) return { next: at + WAKE_AFTER_MS };
  if (row.took_at !== null && at - row.took_at < WAKE_AFTER_MS)
    return { next: row.took_at + WAKE_AFTER_MS };
  return {
    wake: said(sql, held.login, held.causedBy, held.reasons, at),
    next: undefined,
  };
}
