// The people channels' side of a fired slot (program project/notify notebooks/seams.md, agreed
// with notify-core): the settle duty hands its settled slots to `queuePushes` inside its own
// transaction (DO-local writes, no subrequest), and the Inbox alarm runs `drainPushes` as the
// "push" pass (retention.ts), which sends in bounded turns.
//
// Subrequests in one alarm turn of this pass: at most PUSH_PER_TURN (8) fetches, one per push,
// whatever the number of devices, subjects or queued rows; nothing else. Past PER_DEVICE subjects
// due for one device in a turn, that device gets one summary push instead of them. The rest wait
// for the next turn, which the pass asks for at once (the alarm fires again), so a backlog drains
// at 8 pushes an alarm, each alarm its own invocation.

import { dropViewedPushes } from "../push/presence";
import type { Env } from "../env";
import {
  CHANNELS,
  type Device,
  type Outcome,
  type Push,
} from "../push/channel";
import { pushOf, summaryOf } from "../push/copy";
import { getDevice, listDevices, touchDevice } from "../push/devices";
import { quietUntil } from "../push/quiet";
import { dropMutedPushes } from "./mutes";
import { count } from "./stats";
import type { NotifySpec, RepoRef } from "./emit";

/**
 * One thing that changed for the recipient, in the reason's terms. notify-core's events/slots.ts
 * owns these; this copy matches it, and whichever lands second imports from there instead.
 */
export type Change =
  | { kind: "assigned"; on: boolean }
  | { kind: "review_requested"; on: boolean }
  | { kind: "comments"; count: number }
  | { kind: "mentioned" }
  | { kind: "edited"; field: "title" | "body" | "labels" | "milestone" }
  | { kind: "state"; to: "open" | "closed" }
  | { kind: "head"; from: string; to: string; commits?: number | undefined }
  | {
      kind: "range";
      from: string;
      to: string;
      paths: string[];
      total: number;
      globs?: string[] | undefined;
    }
  | { kind: "board"; from: string; to: string }
  | { kind: "event"; reason: string };

/** A slot's net change since the recipient last saw the subject. */
export interface NetChange {
  /** Who changed it since, newest first (≤ 5). */
  by: string[];
  items: Change[];
}

/** A slot that fired with a net change, as the channels receive it. */
export interface Settled {
  /** The Inbox thread the slot became or widened. */
  thread: number;
  /** The slot's subject key, stable per subject: the collapse key. */
  key: string;
  repo: RepoRef | undefined;
  subject: NotifySpec["subject"];
  reason: string;
  change: NetChange;
  actor: { login: string; type: string } | undefined;
  at: number;
}

/** Pushes one alarm turn sends at most (one subrequest each). */
export const PUSH_PER_TURN = 8;
/** Subjects due for one device in one turn before it gets one summary instead. */
export const PER_DEVICE = 3;
/** Rows a device's queue keeps; past it the oldest go (a summary would only count them). */
const QUEUE_PER_DEVICE = 50;
/** A push a push service keeps refusing with 429/5xx is dropped after this many tries. */
const MAX_ATTEMPTS = 5;

/**
 * Queue each settled slot for each device: one row per device and subject, replacing the one
 * waiting. Due now, or when the device's quiet hours end. DO-local writes only.
 */
export function queuePushes(
  sql: SqlStorage,
  settled: Settled[],
  now: number,
): void {
  if (settled.length === 0) return;
  const devices = listDevices(sql);
  for (const d of devices) {
    const due = quietUntil(d.quiet, now) ?? now;
    for (const s of settled) queueOne(sql, d.id, pushOf(s), due);
    sql.exec(
      `DELETE FROM push_queue WHERE device = ? AND rowid NOT IN (
         SELECT rowid FROM push_queue WHERE device = ? ORDER BY due DESC, rowid DESC LIMIT ?)`,
      d.id,
      d.id,
      QUEUE_PER_DEVICE,
    );
  }
}

function queueOne(sql: SqlStorage, device: string, p: Push, due: number): void {
  sql.exec(
    `INSERT INTO push_queue (device, key, thread, push, due, attempts) VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT (device, key) DO UPDATE SET thread = excluded.thread, push = excluded.push,
       due = excluded.due, attempts = 0`,
    device,
    p.key,
    p.thread,
    JSON.stringify(p),
    due,
  );
}

type QRow = { key: string; push: string; attempts: number };

/** The sender, swappable in tests (a counting fake); production uses the device's channel. */
export type Send = (
  env: Env,
  d: Device,
  p: Push,
  now: number,
) => Promise<Outcome>;
const channelSend: Send = (env, d, p, now) =>
  CHANNELS[d.address.kind].send(env, d.address, p, now);

/** A push a device was sent: one delivery, of `lines` subjects (events/stats.ts). */
function counted(sql: SqlStorage, lines: number, now: number): void {
  count(sql, "delivery:push", 1, now);
  count(sql, "lines:push", lines, now);
}

/**
 * One turn of the "push" pass: drop what was read meanwhile, then send what's due, at most
 * PUSH_PER_TURN pushes. Returns when it's next due (`now` while due rows remain), or null when
 * the queue is empty.
 */
export async function drainPushes(
  sql: SqlStorage,
  env: Env,
  now: number,
  send: Send = channelSend,
): Promise<number | null> {
  // Muted since it was queued: never sent.
  dropMutedPushes(sql);
  // Its owner is looking at the subject: the page shows it.
  dropViewedPushes(sql, now);
  // Read (or done) since it settled: the Inbox thread says so, and the push would only nag.
  sql.exec(
    "DELETE FROM push_queue WHERE thread > 0 AND thread IN (SELECT id FROM threads WHERE unread = 0 OR done = 1)",
  );
  const ready = sql
    .exec<{ device: string; n: number }>(
      `SELECT device, COUNT(*) AS n FROM push_queue WHERE due <= ?
       GROUP BY device ORDER BY MIN(due), device LIMIT ?`,
      now,
      PUSH_PER_TURN,
    )
    .toArray();
  let sends = 0;
  for (const { device, n } of ready) {
    if (sends >= PUSH_PER_TURN) break;
    const d = getDevice(sql, device);
    if (d === undefined) {
      sql.exec("DELETE FROM push_queue WHERE device = ?", device);
      continue;
    }
    const quiet = quietUntil(d.quiet, now);
    if (quiet !== undefined) {
      sql.exec(
        "UPDATE push_queue SET due = ? WHERE device = ? AND due <= ?",
        quiet,
        device,
        now,
      );
      continue;
    }
    if (n > PER_DEVICE) {
      const top = sql
        .exec<QRow>(
          "SELECT key, push, attempts FROM push_queue WHERE device = ? AND due <= ? ORDER BY due DESC, rowid DESC LIMIT 2",
          device,
          now,
        )
        .toArray()
        .map((r) => (JSON.parse(r.push) as Push).title);
      sends++;
      const out = await send(env, d, summaryOf(n, top), now);
      if (out.kind === "sent") counted(sql, n, now);
      if (outcome(sql, d, out, now, "due <= ?", now) === "gone") continue;
      if (out.kind !== "retry")
        sql.exec(
          "DELETE FROM push_queue WHERE device = ? AND due <= ?",
          device,
          now,
        );
      continue;
    }
    const rows = sql
      .exec<QRow>(
        "SELECT key, push, attempts FROM push_queue WHERE device = ? AND due <= ? ORDER BY due, key LIMIT ?",
        device,
        now,
        PER_DEVICE,
      )
      .toArray();
    for (const r of rows) {
      if (sends >= PUSH_PER_TURN) break;
      sends++;
      const out = await send(env, d, JSON.parse(r.push) as Push, now);
      if (out.kind === "sent") counted(sql, 1, now);
      if (outcome(sql, d, out, now, "key = ?", r.key) === "gone") break;
      if (out.kind !== "retry")
        sql.exec(
          "DELETE FROM push_queue WHERE device = ? AND key = ?",
          device,
          r.key,
        );
    }
  }
  const next = sql
    .exec<{ due: number | null }>("SELECT MIN(due) AS due FROM push_queue")
    .one().due;
  return next === null ? null : Math.max(next, now);
}

/**
 * Apply a send's outcome to the device and the rows `where` names (bound to `arg`). A device
 * that's gone (404/410) is removed with its queue; a retry waits, up to MAX_ATTEMPTS.
 */
function outcome(
  sql: SqlStorage,
  d: Device,
  out: Outcome,
  now: number,
  where: string,
  arg: string | number,
): Outcome["kind"] {
  switch (out.kind) {
    case "sent":
      touchDevice(sql, d.id, now);
      break;
    case "gone":
      sql.exec("DELETE FROM push_queue WHERE device = ?", d.id);
      sql.exec("DELETE FROM devices WHERE id = ?", d.id);
      break;
    case "retry":
      sql.exec(
        `DELETE FROM push_queue WHERE device = ? AND ${where} AND attempts + 1 >= ?`,
        d.id,
        arg,
        MAX_ATTEMPTS,
      );
      sql.exec(
        `UPDATE push_queue SET attempts = attempts + 1, due = ? WHERE device = ? AND ${where}`,
        Math.max(out.after, now + 1000),
        d.id,
        arg,
      );
      break;
    case "refused":
      console.warn(`push to device ${d.id} refused (${out.status})`);
      break;
  }
  return out.kind;
}
