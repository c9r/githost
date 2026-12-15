// The refs aspect's tables. `applyCommands` is the compare-and-swap: call it inside the
// transactionSync that also lists the pack (or writes the merge), so a ref never names an object the
// repository doesn't hold. All-or-nothing, as git's atomic push: one stale `old` refuses every
// command, and nothing moves.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/refs/0001-refs.sql";
import migration0002 from "../../migrations/refs/0002-ref-log-provenance.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Repo from "../repo/repo.ts";
import type * as Refs from "./refs.ts";
import { ZERO_OID } from "./refs.ts";

const refsMigrations: readonly Migration[] = [
  { aspect: "refs", version: 1, name: "refs", sql: migration0001 },
  {
    aspect: "refs",
    version: 2,
    name: "ref-log-provenance",
    sql: migration0002,
  },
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

/** Whether the repository has any ref yet: an empty one answers default_branch null (GitHub's). */
function hasRefs(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM refs LIMIT 1").toArray().length > 0;
}

/** The highest code point: `prefix + TOP` bounds every name that starts with `prefix` (BINARY order). */
const TOP = "\u{10FFFF}";

/** Refs under `prefix`, by name, after `after`, at most `limit`: one range of the primary key. */
function selectRefs(sql: SqlStorage, q: Refs.ListQuery): Refs.Val[] {
  return sql
    .exec<RefRow>(
      "SELECT name, oid, peeled FROM refs WHERE name >= ? AND name > ? AND name < ? ORDER BY name LIMIT ?",
      q.prefix,
      q.after,
      q.prefix + TOP,
      q.limit,
    )
    .toArray();
}

type RefCountsRow = { readonly branches: number; readonly tags: number };

/** How many branches and tags: two ranges of the primary key. */
function countRefs(sql: SqlStorage): Refs.Counts {
  return sql
    .exec<RefCountsRow>(
      "SELECT (SELECT count(*) FROM refs WHERE name >= 'refs/heads/' AND name < ?) AS branches, " +
        "(SELECT count(*) FROM refs WHERE name >= 'refs/tags/' AND name < ?) AS tags",
      "refs/heads/" + TOP,
      "refs/tags/" + TOP,
    )
    .one();
}

/**
 * Check every command against the refs as they stand, then apply and log each with its agent.
 * Returns one result per command. `atomic` (git's atomic push, and every write but a push): if any
 * is refused, none applies. Otherwise each that passes applies and each refusal is reported alone,
 * as git's non-atomic receive-pack does; either way in the caller's one transaction.
 */
function applyRefCommands(
  sql: SqlStorage,
  commands: readonly Refs.Command[],
  write: Refs.Write,
  now: number,
  atomic: boolean,
): Refs.Result[] {
  const refusals = new Map<string, string>();
  for (const c of commands) {
    const current = selectRef(sql, c.name)?.oid ?? ZERO_OID;
    if (current !== c.old) refusals.set(c.name, "stale info");
    else if (c.old === ZERO_OID && c.new === ZERO_OID)
      refusals.set(c.name, "nothing to do");
  }
  if (atomic && refusals.size > 0)
    return commands.map((c) => {
      const reason = refusals.get(c.name);
      return reason === undefined
        ? { name: c.name, ok: false, reason: "atomic push failed" }
        : { name: c.name, ok: false, reason };
    });
  const by = Acts.actorOf(write.act);
  const act =
    refusals.size < commands.length ? ActsSql.put(sql, write.act) : Acts.NOBODY;
  for (const c of commands) {
    if (refusals.has(c.name)) continue;
    if (c.new === ZERO_OID) sql.exec("DELETE FROM refs WHERE name = ?", c.name);
    else
      sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid, peeled = excluded.peeled",
        c.name,
        c.new,
        c.peeled ?? null,
      );
    sql.exec(
      "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, kind, reason, session, chain, at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      c.name,
      c.old,
      c.new,
      write.by?.accountId ?? null,
      write.by?.ownerId ?? null,
      write.kind,
      c.reason ?? write.reason,
      write.session,
      write.chain.length === 0 ? null : JSON.stringify(write.chain),
      now,
    );
  }
  return commands.map((c) => {
    const reason = refusals.get(c.name);
    return reason === undefined
      ? { name: c.name, ok: true }
      : { name: c.name, ok: false, reason };
  });
}

type RefLogRow = {
  readonly seq: number;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  readonly agentId: number | null;
  readonly agentOwnerId: number | null;
  readonly act: number;
  /** Written only by applyRefCommands, from a typed Write. */
  readonly reason: Repo.RefReason;
  readonly session: string | null;
  readonly at: number;
};

const LOG_COLUMNS =
  "seq, ref, old, new, agent_id AS agentId, agent_owner_id AS agentOwnerId, kind, reason, session, chain, at";

function fromRefLogRow(
  r: RefLogRow,
  acts: ReadonlyMap<Acts.Id, Acts.Val>,
): Repo.RefUpdate {
  const act = acts.get(r.act) ?? Acts.nobody;
  return {
    seq: r.seq,
    ref: r.ref,
    old: r.old,
    new: r.new,
    by:
      r.agentId === null
        ? null
        : { accountId: r.agentId, ownerId: r.agentOwnerId },
    kind: Acts.kindOf(act),
    reason: r.reason,
    session: r.session,
    chain: act.chain,
    at: r.at,
  };
}

/** A page of the ref log: oldest first after `after`, or newest first before `before`. */
function selectRefLog(sql: SqlStorage, q: Refs.LogQuery): Repo.RefUpdate[] {
  const rows =
    "after" in q
      ? sql.exec<RefLogRow>(
          `SELECT ${LOG_COLUMNS} FROM ref_log WHERE seq > ? ORDER BY seq LIMIT ?`,
          q.after,
          q.limit,
        )
      : sql.exec<RefLogRow>(
          `SELECT ${LOG_COLUMNS} FROM ref_log WHERE seq < ? ORDER BY seq DESC LIMIT ?`,
          q.before ?? Number.MAX_SAFE_INTEGER,
          q.limit,
        );
  return rows.toArray().map(fromRefLogRow);
}

export type { RefRow as Row, RefLogRow as LogRow };
export {
  refsMigrations as migrations,
  selectRef as select,
  hasRefs,
  selectRefs as selectMany,
  countRefs as count,
  applyRefCommands as apply,
  selectRefLog as selectLog,
};
