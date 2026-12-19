// The refs aspect's tables. `applyCommands` is the compare-and-swap: call it inside the
// transactionSync that also lists the pack (or writes the merge), so a ref never names an object the
// repository doesn't hold. All-or-nothing, as git's atomic push: one stale `old` refuses every
// command, and nothing moves.
import { pastCounting } from "@githost/lib/page-skip";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/refs/0001-refs.sql";
import migration0002 from "../../migrations/refs/0002-ref-log-provenance.sql";
import migration0003 from "../../migrations/refs/0003-kept-tips.sql";
import migration0004 from "../../migrations/refs/0004-ref-targets.sql";
import migration0005 from "../../migrations/refs/0005-commit-provenance.sql";
import migration0006 from "../../migrations/refs/0006-pull-session-counts.sql";
import migration0007 from "../../migrations/refs/0007-ref-facts.sql";
import migration0008 from "../../migrations/refs/0008-commit-push-ref.sql";
import migration0009 from "../../migrations/refs/0009-kept-expiry-asked.sql";
import migration0010 from "../../migrations/refs/0010-kept-removals.sql";
import migration0011 from "../../migrations/refs/0011-ref-log-replaced.sql";
import migration0012 from "../../migrations/refs/0012-commit-written-as.sql";
import migration0013 from "../../migrations/refs/0013-commit-stands-for.sql";
import migration0014 from "../../migrations/refs/0014-squashed.sql";
import migration0015 from "../../migrations/refs/0015-ref-log-new.sql";
import migration0016 from "../../migrations/refs/0016-ref-oids.sql";
import migration0017 from "../../migrations/refs/0017-kept-oids.sql";
import migration0018 from "../../migrations/refs/0018-last-push-work.sql";
import migration0019 from "../../migrations/refs/0019-roots-log.sql";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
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
  { aspect: "refs", version: 3, name: "kept-tips", sql: migration0003 },
  { aspect: "refs", version: 4, name: "ref-targets", sql: migration0004 },
  { aspect: "refs", version: 5, name: "commit-provenance", sql: migration0005 },
  {
    aspect: "refs",
    version: 6,
    name: "pull-session-counts",
    sql: migration0006,
  },
  { aspect: "refs", version: 7, name: "ref-facts", sql: migration0007 },
  { aspect: "refs", version: 8, name: "commit-push-ref", sql: migration0008 },
  { aspect: "refs", version: 9, name: "kept-expiry-asked", sql: migration0009 },
  { aspect: "refs", version: 10, name: "kept-removals", sql: migration0010 },
  { aspect: "refs", version: 11, name: "ref-log-replaced", sql: migration0011 },
  {
    aspect: "refs",
    version: 12,
    name: "commit-written-as",
    sql: migration0012,
  },
  {
    aspect: "refs",
    version: 13,
    name: "commit-stands-for",
    sql: migration0013,
  },
  { aspect: "refs", version: 14, name: "squashed", sql: migration0014 },
  { aspect: "refs", version: 15, name: "ref-log-new", sql: migration0015 },
  { aspect: "refs", version: 16, name: "ref-oids", sql: migration0016 },
  { aspect: "refs", version: 17, name: "kept-oids", sql: migration0017 },
  { aspect: "refs", version: 18, name: "last-push-work", sql: migration0018 },
  { aspect: "refs", version: 19, name: "roots-log", sql: migration0019 },
];

/** The merge queue's own branches: rebuilt as the queue moves, never anyone's work to restore. */
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";

/** Whether an update keeps the tip it replaces: a deletion or a non-fast-forward, of a real tip. */
const keeps = (c: Refs.Command): boolean =>
  c.old !== ZERO_OID &&
  (c.new === ZERO_OID || c.forced !== false) &&
  !c.name.startsWith(QUEUE_REFS);

/**
 * Arm kept-tip expiry if it isn't armed: one refs/expire-kept, scheduled when the oldest kept tip
 * (this one, if none was kept) leaves the window. kept_expiry is the mark that it's queued.
 */
function armKeptExpiry(sql: SqlStorage, now: number): void {
  if (sql.exec("SELECT 1 FROM kept_expiry WHERE id = 1").toArray().length > 0)
    return;
  const due = now + RESTORE_WINDOW_MS;
  sql.exec("INSERT INTO kept_expiry (id, due) VALUES (1, ?)", due);
  QueueSql.enqueue(
    sql,
    { type: "refs/expire-kept" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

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

/** Whether it has any branch: a repository of tags alone has none. One seek of the primary key. */
function hasBranches(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM refs WHERE name >= 'refs/heads/' AND name < 'refs/heads0' LIMIT 1",
      )
      .toArray().length > 0
  );
}

/** The highest code point: `prefix + TOP` bounds every name that starts with `prefix` (BINARY order). */
const TOP = "\u{10FFFF}";

/**
 * Refs under `prefix`, by name, after `after`, at most `limit`: one range of the primary key. The
 * range starts at the later of the two, as one bound: given both, SQLite seeks to the first and reads
 * every earlier page again (`+name` keeps the other from being a bound). Descending, it starts at the
 * earlier of `after` and the prefix's end, so an `after` past the prefix lists nothing outside it.
 */
function selectRefs(sql: SqlStorage, q: Refs.ListQuery): Refs.Val[] {
  if (q.descending === true)
    return sql
      .exec<RefRow>(
        "SELECT name, oid, peeled FROM refs WHERE name >= ?1 AND name < min(?2, ?3) ORDER BY name DESC LIMIT ?4 OFFSET ?5",
        q.prefix,
        q.after === "" ? q.prefix + TOP : q.after,
        q.prefix + TOP,
        q.limit,
        q.skip ?? 0,
      )
      .toArray();
  return sql
    .exec<RefRow>(
      "SELECT name, oid, peeled FROM refs WHERE name >= max(?1, ?2) AND +name > ?2 AND name < ?3 ORDER BY name LIMIT ?4 OFFSET ?5",
      q.prefix,
      q.after,
      q.prefix + TOP,
      q.limit,
      q.skip ?? 0,
    )
    .toArray();
}

/** How far back in the ref log selectRecent looks: the rows one picker's list may read. */
const RECENT_MOVES = 1000;

/**
 * At most `limit` refs under `prefix` for a picker: `lead` (a full name) first, then those moved in
 * the last RECENT_MOVES log rows, latest first, then the rest by name. Reads the same few rows
 * however many refs there are. Refs one push moved together share a time and go by name, tags
 * highest first, so an imported repository's newest versions lead.
 */
function selectRecent(
  sql: SqlStorage,
  prefix: string,
  lead: string,
  limit: number,
): Refs.Val[] {
  const names = prefix === "refs/tags/" ? "DESC" : "ASC";
  const moved = sql
    .exec<RefRow>(
      `SELECT r.name, r.oid, r.peeled
       FROM (SELECT ref, max(at) AS at FROM (SELECT ref, at FROM ref_log ORDER BY seq DESC LIMIT ?1)
             WHERE ref >= ?2 AND ref < ?3 GROUP BY ref) m
       CROSS JOIN refs r ON r.name = m.ref
       ORDER BY m.at DESC, r.name ${names} LIMIT ?4`,
      RECENT_MOVES,
      prefix,
      prefix + TOP,
      limit,
    )
    .toArray();
  const first = lead.startsWith(prefix) ? selectRef(sql, lead) : undefined;
  const out = new Map<string, Refs.Val>();
  if (first !== undefined) out.set(first.name, first);
  for (const r of moved) if (out.size < limit) out.set(r.name, r);
  if (out.size < limit)
    for (const r of sql.exec<RefRow>(
      `SELECT name, oid, peeled FROM refs WHERE name >= ?1 AND name < ?2 ORDER BY name ${names} LIMIT ?3`,
      prefix,
      prefix + TOP,
      limit,
    ))
      if (out.size < limit) out.set(r.name, r);
  return [...out.values()];
}

/**
 * The refs under `prefix` whose name past it contains `needle`, ignoring ASCII case, by name: one
 * scan of the prefix's range, at most `limit`.
 */
function selectContaining(
  sql: SqlStorage,
  prefix: string,
  needle: string,
  limit: number,
): Refs.Val[] {
  return sql
    .exec<RefRow>(
      "SELECT name, oid, peeled FROM refs WHERE name >= ?1 AND name < ?2 AND instr(lower(substr(name, ?3)), lower(?4)) > 0 ORDER BY name LIMIT ?5",
      prefix,
      prefix + TOP,
      prefix.length + 1,
      needle,
      limit,
    )
    .toArray();
}

/** Which of `names` the repository has, by name: a seek each, however many refs there are. */
function selectNamed(sql: SqlStorage, names: readonly string[]): Refs.Val[] {
  return sql
    .exec<RefRow>(
      "SELECT name, oid, peeled FROM refs WHERE name IN (SELECT value FROM json_each(?)) ORDER BY name",
      JSON.stringify(names),
    )
    .toArray();
}

/** Every branch's full name and tip, by name: one range of the primary key, read as it's iterated. */
function iterateBranches(
  sql: SqlStorage,
): Iterable<{ readonly name: string; readonly oid: string }> {
  return sql.exec<{ name: string; oid: string }>(
    "SELECT name, oid FROM refs WHERE name >= ? AND name < ? ORDER BY name",
    "refs/heads/",
    "refs/heads/" + TOP,
  );
}

/** Every object a ref shows its readers: each one's target, and an annotated tag's own object. */
function selectTargets(sql: SqlStorage): Set<string> {
  const rows = sql
    .exec<{ oid: string; peeled: string | null }>(
      "SELECT oid, peeled FROM refs WHERE name NOT LIKE 'refs/reviews/%'",
    )
    .toArray();
  return new Set(
    rows.flatMap((r) => (r.peeled === null ? [r.oid] : [r.oid, r.peeled])),
  );
}

/** The branches whose tip is `oid`, by name, at most `limit`: a seek of refs_target. */
function branchesAt(sql: SqlStorage, oid: string, limit: number): string[] {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM refs WHERE COALESCE(peeled, oid) = ? AND name >= 'refs/heads/' " +
        "AND name < 'refs/heads0' ORDER BY name LIMIT ?",
      oid,
      limit,
    )
    .toArray()
    .map((r) => r.name);
}

/** What up to `limit` refs point at (tags peeled), each once: `first`'s, then by name. */
function selectTips(sql: SqlStorage, first: string, limit: number): Repo.Oid[] {
  const oids = sql
    .exec<{ oid: string }>(
      "SELECT COALESCE(peeled, oid) AS oid FROM refs ORDER BY name <> ?, name LIMIT ?",
      first,
      limit,
    )
    .toArray()
    .map((r) => r.oid);
  return [...new Set(oids)];
}

/** The newest kept tips' commits (tags peeled), at most `limit`. */
function selectKeptOids(sql: SqlStorage, limit: number): Repo.Oid[] {
  return sql
    .exec<{ oid: string }>(
      "SELECT COALESCE(peeled, oid) AS oid FROM kept_tips ORDER BY seq DESC LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.oid);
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

type RefFactsRow = {
  readonly refs: number;
  readonly lastPushRef: string | null;
  readonly lastPushAgent: number | null;
};

/**
 * What a listing shows of the refs: how many there are but review refs, and the latest push to one
 * that isn't a review ref. One row the triggers keep (migration 0007).
 */
function selectFacts(sql: SqlStorage): RefFactsRow {
  return sql
    .exec<RefFactsRow>(
      "SELECT refs, last_push_ref AS lastPushRef, last_push_agent AS lastPushAgent FROM ref_facts WHERE one = 1",
    )
    .one();
}

/**
 * Whether `oid` has been the tip of a branch or a tag here, so a writer limited to some paths may
 * start at it: what's in it was checked against whoever put it there. `why` not, in a sentence. Two
 * seeks (ref_log_new, refs_target).
 */
function wasTip(
  sql: SqlStorage,
  oid: string,
): { readonly ok: true } | { readonly ok: false; readonly why: string } {
  const found = sql
    .exec(
      "SELECT 1 FROM ref_log WHERE new = ?1 AND (ref GLOB 'refs/heads/*' OR ref GLOB 'refs/tags/*') " +
        "UNION ALL SELECT 1 FROM refs WHERE COALESCE(peeled, oid) = ?1 LIMIT 1",
      oid,
    )
    .toArray();
  return found.length > 0
    ? { ok: true }
    : {
        ok: false,
        why:
          "Commit " +
          oid.slice(0, 7) +
          " hasn't been the tip of a branch or a tag here, so nobody's access to what's in it was checked.",
      };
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
    const peeled = keeps(c) ? (selectRef(sql, c.name)?.peeled ?? null) : null;
    const held =
      write.addsToHead === true && c.old !== ZERO_OID
        ? ActsSql.put(
            sql,
            Acts.heldTo(
              write.act,
              selectPushAct(sql, c.name, c.old) ?? Acts.nobody,
            ),
          )
        : act;
    if (c.new === ZERO_OID) sql.exec("DELETE FROM refs WHERE name = ?", c.name);
    else
      sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid, peeled = excluded.peeled",
        c.name,
        c.new,
        c.peeled ?? null,
      );
    const { seq } = sql
      .exec<{ seq: number }>(
        "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, act, reason, session, at, replaced) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
        c.name,
        c.old,
        c.new,
        by?.accountId ?? null,
        by?.ownerId ?? null,
        held,
        c.reason ?? write.reason,
        write.session,
        now,
        keeps(c) ? 1 : 0,
      )
      .one();
    if (keeps(c)) {
      sql.exec(
        "INSERT INTO kept_tips (seq, ref, oid, peeled, at) VALUES (?, ?, ?, ?, ?)",
        seq,
        c.name,
        c.old,
        peeled,
        now,
      );
      armKeptExpiry(sql, now);
    }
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
  /** 1 when the tip this update replaced is still kept. */
  readonly kept: number;
  /** 1 when it replaced its old tip, kept still or not. */
  readonly replaced: number;
};

const LOG_COLUMNS =
  "l.seq AS seq, l.ref AS ref, l.old AS old, l.new AS new, l.agent_id AS agentId, " +
  "l.agent_owner_id AS agentOwnerId, l.act AS act, l.reason AS reason, l.session AS session, " +
  "l.at AS at, k.seq IS NOT NULL AS kept, l.replaced AS replaced";

/** The log joined to what it kept: one primary-key probe of kept_tips per row. */
const LOG_FROM = "ref_log l LEFT JOIN kept_tips k ON k.seq = l.seq";
/** Branches and tags, as ranges on ref_log_ref's leading column (`0` follows `/`). */
const WORK_REFS =
  "((l.ref >= 'refs/heads/' AND l.ref < 'refs/heads0') OR (l.ref >= 'refs/tags/' AND l.ref < 'refs/tags0'))";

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
    kept: r.kept !== 0,
    replaced: r.replaced !== 0,
  };
}

/** A page of the ref log: oldest first after `after`, or newest first before `before`. */
function selectRefLog(sql: SqlStorage, q: Refs.LogQuery): Repo.RefUpdate[] {
  const before = "after" in q ? 0 : (q.before ?? Number.MAX_SAFE_INTEGER);
  const rows =
    "after" in q
      ? sql.exec<RefLogRow>(
          `SELECT ${LOG_COLUMNS} FROM ${LOG_FROM} WHERE l.seq > ? ORDER BY l.seq LIMIT ? OFFSET ?`,
          q.after,
          q.limit,
          q.skip ?? 0,
        )
      : q.ref === undefined && q.work === true
        ? sql.exec<RefLogRow>(
            `SELECT ${LOG_COLUMNS} FROM ${LOG_FROM} WHERE ${WORK_REFS} AND l.seq < ? ORDER BY l.seq DESC LIMIT ? OFFSET ?`,
            before,
            q.limit,
            q.skip ?? 0,
          )
        : q.ref === undefined
          ? sql.exec<RefLogRow>(
              `SELECT ${LOG_COLUMNS} FROM ${LOG_FROM} WHERE l.seq < ? ORDER BY l.seq DESC LIMIT ? OFFSET ?`,
              before,
              q.limit,
              q.skip ?? 0,
            )
          : sql.exec<RefLogRow>(
              `SELECT ${LOG_COLUMNS} FROM ${LOG_FROM} WHERE l.ref = ? AND l.seq < ? ORDER BY l.seq DESC LIMIT ? OFFSET ?`,
              q.ref,
              before,
              q.limit,
              q.skip ?? 0,
            );
  const page = rows.toArray();
  const acts = ActsSql.selectMany(
    sql,
    page.map((r) => r.act),
  );
  return page.map((r) => fromRefLogRow(r, acts));
}

/**
 * Which of `oids` a cover asked for at log seq `seq`, whose heads were `heads`, holds: an oid some
 * ref was set to at or before `seq` and moved only forward from, through `seq`, to one of `heads`
 * (rev-eng: exact, not hopeful). Forward means no update of that ref in between replaced its tip
 * (`replaced`: a deletion, or an update the engine didn't check was a fast-forward), so the oid is
 * an ancestor of the ref's tip at `seq`, which the cover holds. A merge queue ref never counts: its
 * rewrites aren't marked replaced. A missing log only finds fewer. A cover's packs since bottom on
 * the tips their pushes built on, older tips of its branches, not its heads (planStream's haves).
 * One statement: ref_log_new, then ref_log_ref and ref_log_replaced for each match.
 */
function selectHeldTips(
  sql: SqlStorage,
  oids: readonly string[],
  seq: number,
  heads: readonly string[],
): string[] {
  if (oids.length === 0 || heads.length === 0) return [];
  return sql
    .exec<{ oid: string }>(
      "SELECT DISTINCT l.new AS oid FROM ref_log l " +
        "WHERE l.new IN (SELECT value FROM json_each(?1)) AND l.seq <= ?2 AND l.ref NOT LIKE ?3 " +
        "AND NOT EXISTS (SELECT 1 FROM ref_log r WHERE r.ref = l.ref AND r.replaced = 1 AND r.seq > l.seq AND r.seq <= ?2) " +
        "AND (SELECT t.new FROM ref_log t WHERE t.ref = l.ref AND t.seq <= ?2 ORDER BY t.seq DESC LIMIT 1) " +
        "IN (SELECT value FROM json_each(?4))",
      JSON.stringify(oids),
      seq,
      QUEUE_REFS + "%",
      JSON.stringify(heads),
    )
    .toArray()
    .map((r) => r.oid);
}

/** The seq of `ref`'s latest update that replaced its old tip, or 0 (ref_log_replaced). */
function selectLastReplaced(sql: SqlStorage, ref: string): number {
  return (
    sql
      .exec<{ seq: number }>(
        "SELECT seq FROM ref_log WHERE ref = ? AND replaced = 1 ORDER BY seq DESC LIMIT 1",
        ref,
      )
      .toArray()[0]?.seq ?? 0
  );
}

/** Whether a ref points at `oid` now: any ref's target (refs_target), or `ref`'s own tag object. */
function isTip(sql: SqlStorage, ref: string, oid: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM refs WHERE COALESCE(peeled, oid) = ? UNION ALL SELECT 1 FROM refs WHERE name = ? AND oid = ? LIMIT 1",
        oid,
        ref,
        oid,
      )
      .toArray().length > 0
  );
}

/** What `ref` points at, or last pointed at when it's gone; null when it never existed. */
function selectLastTip(sql: SqlStorage, ref: string): string | null {
  const now = selectRef(sql, ref)?.oid;
  if (now !== undefined) return now;
  return (
    sql
      .exec<{ old: string }>(
        "SELECT old FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT 1",
        ref,
      )
      .toArray()[0]?.old ?? null
  );
}

/** One row of the acceptance log: who by name, as recorded, and the update. */
type AcceptanceLogRow = {
  readonly seq: number;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  readonly login: string | null;
  readonly agentOwnerId: number | null;
};

/** Up to `limit` rows after `after` and at most `upTo`, oldest first: one page of the stream. */
function selectAcceptanceLog(
  sql: SqlStorage,
  after: number,
  upTo: number,
  limit: number,
): AcceptanceLogRow[] {
  return sql
    .exec<AcceptanceLogRow>(
      "SELECT l.seq AS seq, l.ref AS ref, l.old AS old, l.new AS new, a.login AS login, " +
        "l.agent_owner_id AS agentOwnerId FROM ref_log l LEFT JOIN acts a ON a.id = l.act " +
        "WHERE l.seq > ? AND l.seq <= ? ORDER BY l.seq LIMIT ?",
      after,
      upTo,
      limit,
    )
    .toArray();
}

/** The act that last put `oid` at the tip of `ref`, as its log says; undefined when none did. */
function selectPushAct(
  sql: SqlStorage,
  ref: string,
  oid: string,
): Acts.Val | undefined {
  const row = sql
    .exec<{ act: number }>(
      "SELECT act FROM ref_log WHERE new = ? AND ref = ? ORDER BY seq DESC LIMIT 1",
      oid,
      ref,
    )
    .toArray()[0];
  return row === undefined ? undefined : ActsSql.select(sql, row.act);
}

/** `ref`'s last move, as its log says: when, and by whom (null: no account). One seek of ref_log_ref; null: never logged. */
function lastMove(
  sql: SqlStorage,
  ref: string,
): {
  readonly at: number;
  readonly agentId: number | null;
  readonly ownerId: number | null;
} | null {
  return (
    sql
      .exec<{ at: number; agentId: number | null; ownerId: number | null }>(
        "SELECT at, agent_id AS agentId, agent_owner_id AS ownerId FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT 1",
        ref,
      )
      .toArray()[0] ?? null
  );
}

/** The act that last moved `ref`, as its log says; nobody's when no account did, or it never moved. */
function lastMover(sql: SqlStorage, ref: string): Acts.Val {
  const row = sql
    .exec<{ act: number }>(
      "SELECT act FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT 1",
      ref,
    )
    .toArray()[0];
  return ActsSql.select(sql, row?.act ?? Acts.NOBODY);
}

/**
 * When `ref` first moved on from `from`, as its log says; from null, or a tip it never had: when it
 * last moved. Null: it never did.
 */
function movedFromAt(
  sql: SqlStorage,
  ref: string,
  from: Repo.Oid | null,
): number | null {
  return sql
    .exec<{ at: number | null }>(
      "SELECT coalesce(" +
        "(SELECT at FROM ref_log WHERE ref = ?1 AND seq > (SELECT max(seq) FROM ref_log WHERE ref = ?1 AND new = ?2) ORDER BY seq LIMIT 1), " +
        "(SELECT at FROM ref_log WHERE ref = ?1 ORDER BY seq DESC LIMIT 1)) AS at",
      ref,
      from,
    )
    .one().at;
}

/** The log's last seq now, 0 for none. */
function lastLogSeq(sql: SqlStorage): number {
  return (
    sql
      .exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM ref_log")
      .one().seq ?? 0
  );
}

type KeptRow = {
  readonly seq: number;
  readonly ref: string;
  readonly oid: string;
  readonly peeled: string | null;
  readonly at: number;
  readonly new: string;
  readonly logReason: Repo.RefReason;
  readonly agentId: number | null;
  readonly agentOwnerId: number | null;
  readonly act: number;
};

const KEPT_COLUMNS =
  "k.seq AS seq, k.ref AS ref, k.oid AS oid, k.peeled AS peeled, k.at AS at, l.new AS new, " +
  "l.reason AS logReason, l.agent_id AS agentId, l.agent_owner_id AS agentOwnerId, l.act AS act";

/** Kept tips with the log row that replaced them (same seq: one primary-key probe each). */
const KEPT_FROM = "kept_tips k JOIN ref_log l ON l.seq = k.seq";

function fromKeptRow(sql: SqlStorage, r: KeptRow): Refs.KeptVal {
  return {
    seq: r.seq,
    ref: r.ref,
    oid: r.oid,
    peeled: r.peeled,
    at: r.at,
    expiresAt: r.at + RESTORE_WINDOW_MS,
    reason:
      r.new === ZERO_OID
        ? "deletion"
        : r.logReason === "restore"
          ? "restore"
          : "force_push",
    by:
      r.agentId === null
        ? null
        : { accountId: r.agentId, ownerId: r.agentOwnerId },
    kind: Acts.kindOf(ActsSql.select(sql, r.act)),
  };
}

/** One kept tip, by the seq of the update that replaced it. */
function selectKept(sql: SqlStorage, seq: number): Refs.KeptVal | undefined {
  const row = sql
    .exec<KeptRow>(
      `SELECT ${KEPT_COLUMNS} FROM ${KEPT_FROM} WHERE k.seq = ?`,
      seq,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromKeptRow(sql, row);
}

/** A page of kept tips, newest first: one ref's (kept_tips_ref), or every ref's (the primary key). */
function selectKeptMany(sql: SqlStorage, q: Refs.KeptQuery): Refs.KeptVal[] {
  const before = q.before ?? Number.MAX_SAFE_INTEGER;
  const rows =
    q.ref === null
      ? sql.exec<KeptRow>(
          `SELECT ${KEPT_COLUMNS} FROM ${KEPT_FROM} WHERE k.seq < ? ORDER BY k.seq DESC LIMIT ? OFFSET ?`,
          before,
          q.limit,
          q.skip ?? 0,
        )
      : sql.exec<KeptRow>(
          `SELECT ${KEPT_COLUMNS} FROM ${KEPT_FROM} WHERE k.ref = ? AND k.seq < ? ORDER BY k.seq DESC LIMIT ? OFFSET ?`,
          q.ref,
          before,
          q.limit,
          q.skip ?? 0,
        );
  return rows.toArray().map((r) => fromKeptRow(sql, r));
}

/** How many kept tips one deleted-refs page reads at most, whatever it finds. */
const DELETED_SCAN = 500;

/**
 * Deleted refs, newest deletion first: kept tips whose update was a deletion and whose ref doesn't
 * exist now. Reads at most DELETED_SCAN kept tips, so a page can come back short (or empty) with a
 * `next`: the bound is on work, not on what's found. A ref deleted twice shows once per page.
 */
function selectKeptDeleted(
  sql: SqlStorage,
  before: number | null,
  limit: number,
  skip = 0,
): Refs.KeptDeletedPage {
  const rows = sql
    .exec<KeptRow & { readonly live: number }>(
      `SELECT ${KEPT_COLUMNS}, EXISTS (SELECT 1 FROM refs r WHERE r.name = k.ref) AS live ` +
        `FROM ${KEPT_FROM} WHERE k.seq < ? ORDER BY k.seq DESC LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER,
      DELETED_SCAN,
    )
    .toArray();
  const items: Refs.KeptVal[] = [];
  const seen = new Set<string>();
  let passed = 0;
  let next: number | null = null;
  for (const r of rows) {
    if (items.length === limit) {
      next = items.at(-1)?.seq ?? null;
      break;
    }
    if (r.new === ZERO_OID && r.live === 0 && !seen.has(r.ref)) {
      seen.add(r.ref);
      if (passed++ < skip) continue;
      items.push(fromKeptRow(sql, r));
    }
    next = rows.length === DELETED_SCAN ? r.seq : null;
  }
  if (skip > 0 && items.length < limit && rows.length === DELETED_SCAN)
    throw pastCounting();
  return { items, next };
}

/** How many kept tips one expiry pass deletes at most. */
const EXPIRE_PAGE = 500;

/**
 * Forget kept tips past the window (kept_tips_at), or kept at or before an administrator's `asked`
 * (askExpireKept), a page at a time. `due` is when to look again: now when a full page went (more
 * may be due), the oldest left's expiry, or null when none are left, which also disarms (deletes the
 * kept_expiry mark), so the next kept tip arms it again. `expired`: how many went, whose objects
 * reclaim may now take; `asked`: whether an administrator asked for them now.
 */
function expireKept(
  sql: SqlStorage,
  now: number,
): { due: number | null; expired: number; asked: boolean } {
  const mark = sql
    .exec<{ asked: number | null }>(
      "SELECT asked FROM kept_expiry WHERE id = 1",
    )
    .toArray()[0];
  const asked = mark?.asked ?? null;
  const cutoff = Math.max(now - RESTORE_WINDOW_MS, asked ?? 0);
  // Counted by what it returns: rowsWritten has the rows its triggers write too (the roots log's).
  const expired = sql
    .exec(
      "DELETE FROM kept_tips WHERE seq IN (SELECT seq FROM kept_tips WHERE at <= ? ORDER BY at LIMIT ?) RETURNING seq",
      cutoff,
      EXPIRE_PAGE,
    )
    .toArray().length;
  const oldest = sql
    .exec<{ at: number }>("SELECT at FROM kept_tips ORDER BY at LIMIT 1")
    .toArray()[0];
  if (oldest === undefined) {
    sql.exec("DELETE FROM kept_expiry WHERE id = 1");
    return { due: null, expired, asked: asked !== null };
  }
  // A full page under an ask goes on at once; a short one has taken all it asked for.
  const more = expired === EXPIRE_PAGE;
  const due = more ? now : Math.max(now, oldest.at + RESTORE_WINDOW_MS);
  sql.exec(
    "UPDATE kept_expiry SET due = ?, asked = ? WHERE id = 1",
    due,
    more ? asked : null,
  );
  return { due, expired, asked: asked !== null };
}

/**
 * An administrator's expiry: every kept tip kept at or before `before` goes on the next pass, now,
 * not when the window ends. Brings the pass forward to now, ahead of background work: someone is
 * waiting. Recorded as `by`'s removal (null: a site administrator's) when there's any to take. → how
 * many kept tips there are now.
 */
function askExpireKept(
  sql: SqlStorage,
  before: number,
  by: Repo.Actor | null,
  now: number,
): number {
  const { n: tips } = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM kept_tips WHERE at <= ?",
      before,
    )
    .one();
  if (tips > 0)
    insertKeptRemoval(sql, { ref: null, replacedAt: null, tips, by, at: now });
  sql.exec(
    "INSERT INTO kept_expiry (id, due, asked) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET due = excluded.due, asked = excluded.asked",
    now,
    before,
  );
  QueueSql.ensure(
    sql,
    { type: "refs/expire-kept" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
  return sql.exec<{ n: number }>("SELECT count(*) AS n FROM kept_tips").one().n;
}

/** ref_log's last seq: 0 when nothing was ever logged. */
function selectLogSeq(sql: SqlStorage): number {
  return (
    sql
      .exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM ref_log")
      .one().seq ?? 0
  );
}

/**
 * The first ref to move away from a commit since ref_log's `seq`, and how: a deletion or a forced
 * update (`replaced`), or a merge queue ref moved or deleted, which never keeps its tip. What a clone's
 * cover holds (packs/cover-ops.ts) may be unreachable then. A range of the primary key. `kept`: whether
 * a move whose tip is kept counts (a deletion or forced update of any other ref). What a kept tip
 * reaches any reader may read by id (98, plan.ts holdsUnreadable), so a cover counted from the refs
 * needn't answer to it; a removal for good drops every cover itself (ReclaimOps.noteExpired).
 */
/** The ref_log condition of a move away: with kept tips' moves, or a merge queue ref's alone. */
const movedAway = (kept: boolean): string =>
  kept
    ? "(replaced = 1 OR (ref LIKE ?2 AND old != ?3))"
    : "(ref LIKE ?2 AND old != ?3)";

/** A ref_log row a ref moved away by: its seq, the ref, the tip it left, and how. */
interface MovedAway {
  readonly seq: number;
  readonly ref: string;
  readonly old: string;
  readonly how: string;
}

/**
 * The first `limit` ref_log rows after `seq` that moved a ref under `prefixes` away from its tip
 * (movedAwaySince's), oldest first.
 */
function movedAwayRows(
  sql: SqlStorage,
  seq: number,
  prefixes: readonly string[],
  limit: number,
  kept: boolean,
): MovedAway[] {
  const within = prefixes
    .map(
      (_, i) =>
        `(ref >= ?${String(5 + 2 * i)} AND ref < ?${String(6 + 2 * i)})`,
    )
    .join(" OR ");
  return sql
    .exec<{
      seq: number;
      ref: string;
      old: string;
      new: string;
      replaced: number;
    }>(
      `SELECT seq, ref, old, new, replaced FROM ref_log WHERE seq > ?1 AND ${movedAway(kept)} AND (${within}) ORDER BY seq LIMIT ?4`,
      seq,
      QUEUE_REFS + "%",
      ZERO_OID,
      limit,
      ...prefixes.flatMap((p) => [p, p + TOP]),
    )
    .toArray()
    .map((row) => ({
      seq: row.seq,
      ref: row.ref,
      old: row.old,
      how:
        row.new === ZERO_OID
          ? "deleted"
          : row.replaced === 1
            ? "forced"
            : "moved (a queue ref)",
    }));
}

function movedAwaySince(
  sql: SqlStorage,
  seq: number,
  prefixes: readonly string[],
  kept: boolean,
): { readonly ref: string; readonly how: string } | undefined {
  // Only refs under `prefixes` (a clone's cover: the branches and tags a clone is given), each a
  // range of names, so the ref_log rows of other refs (land.ts's queue refs, review refs) don't count.
  const within = prefixes
    .map(
      (_, i) =>
        `(ref >= ?${String(4 + 2 * i)} AND ref < ?${String(5 + 2 * i)})`,
    )
    .join(" OR ");
  const row = sql
    .exec<{ ref: string; new: string; replaced: number }>(
      `SELECT ref, new, replaced FROM ref_log WHERE seq > ?1 AND ${movedAway(kept)} AND (${within}) ORDER BY seq LIMIT 1`,
      seq,
      QUEUE_REFS + "%",
      ZERO_OID,
      ...prefixes.flatMap((p) => [p, p + TOP]),
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const how =
    row.new === ZERO_OID
      ? "deleted"
      : row.replaced === 1
        ? "forced"
        : "moved (a queue ref)";
  return { ref: row.ref, how };
}

/** The branches and tags at any of `oids` (a JSON array, at most a few hundred), or peeled to one: one scan. */
function selectRefsAt(
  sql: SqlStorage,
  oids: string,
): { readonly name: string; readonly oid: string }[] {
  return sql
    .exec<{ name: string; oid: string }>(
      "SELECT name, CASE WHEN oid IN (SELECT value FROM json_each(?1)) THEN oid ELSE peeled END AS oid FROM refs WHERE oid IN (SELECT value FROM json_each(?1)) OR peeled IN (SELECT value FROM json_each(?1)) ORDER BY name",
      oids,
    )
    .toArray();
}

/** The kept tips at any of `oids` (a JSON array, at most a few hundred), or peeled to one: one scan. */
function selectKeptAt(
  sql: SqlStorage,
  oids: string,
): {
  readonly seq: number;
  readonly ref: string;
  readonly oid: string;
  readonly at: number;
}[] {
  return sql
    .exec<{ seq: number; ref: string; oid: string; at: number }>(
      "SELECT seq, ref, at, CASE WHEN oid IN (SELECT value FROM json_each(?1)) THEN oid ELSE peeled END AS oid FROM kept_tips WHERE oid IN (SELECT value FROM json_each(?1)) OR peeled IN (SELECT value FROM json_each(?1)) ORDER BY seq",
      oids,
    )
    .toArray();
}

/** How many tips are kept. */
function countKept(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT count(*) AS n FROM kept_tips").one().n;
}

/** Remove kept tip `seq` for good; the expiry pass, if armed for it, finds it gone. → whether it was there. */
function deleteKept(sql: SqlStorage, seq: number): boolean {
  return (
    sql.exec("DELETE FROM kept_tips WHERE seq = ? RETURNING seq", seq).toArray()
      .length > 0
  );
}

/** Record a removal of kept tips before they expired: who, when and which ref, never the ids. */
function insertKeptRemoval(
  sql: SqlStorage,
  r: {
    readonly ref: string | null;
    readonly replacedAt: number | null;
    readonly tips: number;
    readonly by: Repo.Actor | null;
    readonly at: number;
  },
): void {
  sql.exec(
    "INSERT INTO kept_removals (ref, replaced_at, tips, account_id, owner_id, at) VALUES (?, ?, ?, ?, ?, ?)",
    r.ref,
    r.replacedAt,
    r.tips,
    r.by?.accountId ?? null,
    r.by?.ownerId ?? null,
    r.at,
  );
}

type KeptRemovalRow = {
  readonly id: number;
  readonly ref: string | null;
  readonly replacedAt: number | null;
  readonly tips: number;
  readonly accountId: number | null;
  readonly ownerId: number | null;
  readonly at: number;
};

/** A page of removals, newest first, below id `before`. */
function selectKeptRemovals(
  sql: SqlStorage,
  before: number | null,
  limit: number,
): Refs.KeptRemoval[] {
  return sql
    .exec<KeptRemovalRow>(
      "SELECT id, ref, replaced_at AS replacedAt, tips, account_id AS accountId, owner_id AS ownerId, at " +
        "FROM kept_removals WHERE id < ? ORDER BY id DESC LIMIT ?",
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map((r) => ({
      id: r.id,
      ref: r.ref,
      replacedAt: r.replacedAt,
      removed: r.tips,
      by:
        r.accountId === null
          ? null
          : { accountId: r.accountId, ownerId: r.ownerId },
      at: r.at,
    }));
}

/** When the expiry pass is next due, or undefined when it's disarmed. */
function selectKeptExpiryDue(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ due: number }>("SELECT due FROM kept_expiry WHERE id = 1")
    .toArray()[0]?.due;
}

/**
 * HEAD's branch: the default branch when it exists, else main, master, or the first branch by
 * name (the gateway's headRef). Undefined when there are no branches.
 */
function selectHead(
  sql: SqlStorage,
  defaultBranch: string,
): string | undefined {
  for (const n of [
    "refs/heads/" + defaultBranch,
    "refs/heads/main",
    "refs/heads/master",
  ])
    if (selectRef(sql, n) !== undefined) return n;
  return selectRefs(sql, { prefix: "refs/heads/", after: "", limit: 1 })[0]
    ?.name;
}

export type {
  RefFactsRow as FactsRow,
  RefRow as Row,
  RefLogRow as LogRow,
  KeptRow,
  AcceptanceLogRow,
  LastMove,
  MovedAway,
};
/**
 * What the refs keep reachable (reclaim's roots, packs/reclaim-ops.ts): every ref and kept tip, and
 * each one's peeled target. Kept tips count while they're kept, so a restore finds its objects.
 * Each a SELECT of `oid`, and its row's `rowid` as `k` (what the copy pages by), that reclaim runs inside its own SQL (into pack_job_roots, and to check a
 * moved root), so no list of them is ever held: one per column, as a DO's SQLite caps a compound
 * SELECT's terms.
 */
const REF_ROOTS: readonly string[] = [
  "SELECT rowid AS k, oid FROM refs",
  "SELECT rowid AS k, peeled AS oid FROM refs WHERE peeled IS NOT NULL",
];
const KEPT_ROOTS: readonly string[] = [
  "SELECT rowid AS k, oid FROM kept_tips",
  "SELECT rowid AS k, peeled AS oid FROM kept_tips WHERE peeled IS NOT NULL",
];
const ROOTS: readonly string[] = [...REF_ROOTS, ...KEPT_ROOTS];

/**
 * The login `agentId` last pushed `ref` as, or null when no push of theirs kept one: who to name
 * beside a ref's work (overlap-ops.ts pushLines). One indexed read (ref_log_ref).
 */
function selectPusherLogin(
  sql: SqlStorage,
  ref: string,
  agentId: number,
): string | null {
  return (
    sql
      .exec<{ login: string }>(
        "SELECT a.login FROM ref_log l JOIN acts a ON a.id = l.act WHERE l.ref = ? AND l.agent_id = ? AND a.login IS NOT NULL ORDER BY l.seq DESC LIMIT 1",
        ref,
        agentId,
      )
      .toArray()[0]?.login ?? null
  );
}

/** A ref's last move, when it moved to `oid`: when, its place in the log, and who (undefined for githost). */
interface LastMove {
  readonly at: number;
  readonly seq: number;
  readonly by: Repo.Actor | undefined;
  readonly act: Acts.Id;
}

/** `ref`'s last logged move, if it moved to `oid`; undefined when the log ends elsewhere or is empty. */
function selectLastMove(
  sql: SqlStorage,
  ref: string,
  oid: string,
): LastMove | undefined {
  const row = sql
    .exec<{
      seq: number;
      new: string;
      at: number;
      agentId: number | null;
      agentOwnerId: number | null;
      act: number;
    }>(
      "SELECT seq, new, at, agent_id AS agentId, agent_owner_id AS agentOwnerId, act FROM ref_log " +
        "WHERE ref = ? ORDER BY seq DESC LIMIT 1",
      ref,
    )
    .toArray()[0];
  if (row === undefined || row.new !== oid) return undefined;
  return {
    at: row.at,
    seq: row.seq,
    act: row.act,
    by:
      row.agentId === null
        ? undefined
        : { accountId: row.agentId, ownerId: row.agentOwnerId },
  };
}

export {
  selectHeldTips,
  selectLastMove,
  selectPusherLogin,
  iterateBranches,
  selectLogSeq,
  movedAwayRows,
  movedAwaySince,
  ROOTS,
  REF_ROOTS,
  KEPT_ROOTS,
  selectKeptAt,
  selectRefsAt,
  countKept,
  refsMigrations as migrations,
  selectRef as select,
  selectHead,
  hasRefs,
  hasBranches,
  selectRefs as selectMany,
  selectContaining,
  selectRecent,
  selectNamed,
  branchesAt,
  selectTargets,
  selectTips,
  selectKeptOids,
  countRefs as count,
  selectFacts,
  applyRefCommands as apply,
  wasTip,
  selectPushAct,
  deleteKept,
  keeps,
  insertKeptRemoval,
  selectKeptRemovals,
  selectLastReplaced,
  isTip,
  selectLastTip,
  selectRefLog as selectLog,
  selectAcceptanceLog,
  lastLogSeq,
  lastMover,
  lastMove,
  movedFromAt,
  selectKept,
  selectKeptMany,
  selectKeptDeleted,
  expireKept,
  askExpireKept,
  selectKeptExpiryDue,
};
