// The refs aspect's tables. `applyCommands` is the compare-and-swap: call it inside the
// transactionSync that also lists the pack (or writes the merge), so a ref never names an object the
// repository doesn't hold. All-or-nothing, as git's atomic push: one stale `old` refuses every
// command, and nothing moves.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/refs/0001-refs.sql";
import type { Migration } from "../lib/migrate.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Refs from "./refs.ts";
import { ZERO_OID } from "./refs.ts";

const refsMigrations: readonly Migration[] = [
  { aspect: "refs", version: 1, name: "refs", sql: migration0001 },
];

type RefRow = {
  readonly name: string;
  readonly oid: string;
  readonly peeled: string | null;
};

function selectRef(sql: SqlStorage, name: string): Refs.Val | undefined {
  return sql
    .exec<RefRow>("SELECT name, oid, peeled FROM refs WHERE name = ?", name)
    .toArray()[0];
}

/** Refs by name, after `after`, at most `limit`. */
function selectRefs(sql: SqlStorage, after: string, limit: number): Refs.Val[] {
  return sql
    .exec<RefRow>(
      "SELECT name, oid, peeled FROM refs WHERE name > ? ORDER BY name LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/**
 * Check every command against the refs as they stand, then apply them all and log each with its
 * agent. Returns one result per command; if any refused, none applied.
 */
function applyRefCommands(
  sql: SqlStorage,
  commands: readonly Refs.Command[],
  by: Repo.Actor | null,
  now: number,
): Refs.Result[] {
  const refusals = new Map<string, string>();
  for (const c of commands) {
    const current = selectRef(sql, c.name)?.oid ?? ZERO_OID;
    if (current !== c.old) refusals.set(c.name, "stale info");
    else if (c.old === ZERO_OID && c.new === ZERO_OID)
      refusals.set(c.name, "nothing to do");
  }
  if (refusals.size > 0)
    return commands.map((c) => {
      const reason = refusals.get(c.name);
      return reason === undefined
        ? { name: c.name, ok: false, reason: "atomic push failed" }
        : { name: c.name, ok: false, reason };
    });
  for (const c of commands) {
    if (c.new === ZERO_OID) sql.exec("DELETE FROM refs WHERE name = ?", c.name);
    else
      sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid, peeled = excluded.peeled",
        c.name,
        c.new,
        c.peeled ?? null,
      );
    sql.exec(
      "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, at) VALUES (?, ?, ?, ?, ?, ?)",
      c.name,
      c.old,
      c.new,
      by?.accountId ?? null,
      by?.ownerId ?? null,
      now,
    );
  }
  return commands.map((c) => ({ name: c.name, ok: true }));
}

type RefLogRow = {
  readonly seq: number;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  readonly agentId: number | null;
  readonly agentOwnerId: number | null;
  readonly at: number;
};

/** The ref log after `after`, oldest first. */
function selectRefLog(
  sql: SqlStorage,
  after: number,
  limit: number,
): Repo.RefUpdate[] {
  return sql
    .exec<RefLogRow>(
      "SELECT seq, ref, old, new, agent_id AS agentId, agent_owner_id AS agentOwnerId, at FROM ref_log " +
        "WHERE seq > ? ORDER BY seq LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => ({
      seq: r.seq,
      ref: r.ref,
      old: r.old,
      new: r.new,
      by:
        r.agentId === null
          ? null
          : { accountId: r.agentId, ownerId: r.agentOwnerId },
      at: r.at,
    }));
}

export type { RefRow as Row, RefLogRow as LogRow };
export {
  refsMigrations as migrations,
  selectRef as select,
  selectRefs as selectMany,
  applyRefCommands as apply,
  selectRefLog as selectLog,
};
