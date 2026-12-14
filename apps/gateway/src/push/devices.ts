// A person's devices, in their Inbox DO (aspect "push", migrations/push/). DO-local SQL only:
// nothing here makes a subrequest.

import type { SqlStorage } from "@cloudflare/workers-types";
import type { Address, Device, Quiet } from "./channel";

/** Devices per principal: a phone, a tablet, a few browsers, with room. A push turn's fan-out is bounded by it. */
export const MAX_DEVICES = 10;
export const NAME_MAX = 60;

type Row = {
  id: string;
  name: string;
  address: string;
  quiet: string | null;
  created_at: number;
  last_used_at: number | null;
};

const deviceOf = (r: Row): Device => ({
  id: r.id,
  name: r.name,
  address: JSON.parse(r.address) as Address,
  quiet: r.quiet !== null ? (JSON.parse(r.quiet) as Quiet) : undefined,
  created_at: r.created_at,
  last_used_at: r.last_used_at ?? undefined,
});

const COLS = "id, name, address, quiet, created_at, last_used_at";

/** The address's identity: subscribing the same browser again is the same device. */
export const endpointOf = (a: Address): string => a.subscription.endpoint;

export function listDevices(sql: SqlStorage): Device[] {
  return sql
    .exec<Row>(`SELECT ${COLS} FROM devices ORDER BY created_at, id`)
    .toArray()
    .map(deviceOf);
}

export function getDevice(sql: SqlStorage, id: string): Device | undefined {
  const r = sql
    .exec<Row>(`SELECT ${COLS} FROM devices WHERE id = ?`, id)
    .toArray()[0];
  return r !== undefined ? deviceOf(r) : undefined;
}

/**
 * Add a device, or update the one with this address (a browser re-subscribing keeps its row,
 * and its quiet hours unless given). `renews`: the endpoint a renewed subscription replaces
 * (pushsubscriptionchange), whose row it takes over, name and all. "full" past MAX_DEVICES.
 */
export function putDevice(
  sql: SqlStorage,
  address: Address,
  name: string | undefined,
  quiet: Quiet | undefined,
  now: number,
  renews?: string,
): Device | "full" {
  const endpoint = endpointOf(address);
  const had =
    sql
      .exec<{ id: string }>(
        "SELECT id FROM devices WHERE endpoint = ?",
        endpoint,
      )
      .toArray()[0] ??
    (renews !== undefined
      ? sql
          .exec<{ id: string }>(
            "SELECT id FROM devices WHERE endpoint = ?",
            renews,
          )
          .toArray()[0]
      : undefined);
  if (had !== undefined) {
    sql.exec(
      "UPDATE devices SET endpoint = ?, address = ?, name = COALESCE(?, name), quiet = COALESCE(?, quiet) WHERE id = ?",
      endpoint,
      JSON.stringify(address),
      name ?? null,
      quiet !== undefined ? JSON.stringify(quiet) : null,
      had.id,
    );
    return getDevice(sql, had.id) ?? "full";
  }
  const n = sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM devices")
    .one().n;
  if (n >= MAX_DEVICES) return "full";
  const id = crypto.randomUUID();
  sql.exec(
    "INSERT INTO devices (id, endpoint, name, address, quiet, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id,
    endpoint,
    name ?? "This device",
    JSON.stringify(address),
    quiet !== undefined ? JSON.stringify(quiet) : null,
    now,
  );
  return getDevice(sql, id) ?? "full";
}

/** Rename, or set or clear quiet hours (`null` clears). */
export function updateDevice(
  sql: SqlStorage,
  id: string,
  change: { name?: string | undefined; quiet?: Quiet | null | undefined },
): Device | undefined {
  if (change.name !== undefined)
    sql.exec("UPDATE devices SET name = ? WHERE id = ?", change.name, id);
  if (change.quiet !== undefined) {
    sql.exec(
      "UPDATE devices SET quiet = ? WHERE id = ?",
      change.quiet !== null ? JSON.stringify(change.quiet) : null,
      id,
    );
    // What waited for the old quiet hours is judged again at the next turn.
    sql.exec(
      "UPDATE push_queue SET due = 0 WHERE device = ? AND attempts = 0",
      id,
    );
  }
  return getDevice(sql, id);
}

/** Remove a device and what was waiting for it. */
export function removeDevice(sql: SqlStorage, id: string): boolean {
  sql.exec("DELETE FROM push_queue WHERE device = ?", id);
  return sql.exec("DELETE FROM devices WHERE id = ?", id).rowsWritten > 0;
}

export function touchDevice(sql: SqlStorage, id: string, now: number): void {
  sql.exec("UPDATE devices SET last_used_at = ? WHERE id = ?", now, id);
}
