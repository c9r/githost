// The merge aspect's tables (migrations/merge). Only this module writes them.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/merge/0001-merge.sql";
import migration0002 from "../../migrations/merge/0002-auto-merge-decision.sql";
import migration0003 from "../../migrations/merge/0003-merge-base.sql";
import ownersAsked0001 from "../../migrations/owners-asked/0001-owners-asked.sql";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Merge from "./merge.ts";
import { MAX_CONFLICT_PATHS } from "./merge.ts";

const mergeMigrations: readonly Migration[] = [
  { aspect: "merge", version: 1, name: "merge", sql: migration0001 },
  {
    aspect: "merge",
    version: 2,
    name: "auto-merge-decision",
    sql: migration0002,
  },
  { aspect: "merge", version: 3, name: "merge-base", sql: migration0003 },
  {
    aspect: "owners-asked",
    version: 1,
    name: "owners-asked",
    sql: ownersAsked0001,
  },
];

/** The aspect's versions table (@githost/lib/versions). */
const VERSIONS_TABLE = "merge_versions";

const METHODS: readonly Pulls.MergeMethod[] = ["merge", "squash", "rebase"];

// ---- checks ----

/** The stored check for pull `number`, whatever (head, tip) it was computed for. */
function selectCheck(sql: SqlStorage, number: number): Merge.Check | undefined {
  const row = sql
    .exec<{
      head: string;
      tip: string;
      base: string | null;
      methods: string;
      owners: string | null;
      at: number;
    }>(
      "SELECT head_oid AS head, tip_oid AS tip, base_oid AS base, methods, owners, at FROM merge_checks WHERE number = ?",
      number,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const owners = row.owners === null ? null : ownersOf(row.owners);
  const methods = methodsOf(row.methods);
  return {
    head: row.head,
    tip: row.tip,
    base: row.base,
    methods,
    owners,
    at: row.at,
  };
}

// The JSON columns are written only by putCheck from typed values. Reading them back narrows
// rather than casts, and a row this deploy can't read fails closed: a method reads as unavailable
// and owners read as erroneous, so the gate blocks rather than passes.

const METHOD_STATES: readonly Merge.MethodState["state"][] = [
  "up-to-date",
  "fast-forward",
  "clean",
  "conflict",
  "unavailable",
];

const UNREADABLE = "the stored check couldn't be read";

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

const numbers = (v: unknown): number[] =>
  Array.isArray(v) ? v.filter((x): x is number => typeof x === "number") : [];

function methodStateOf(v: unknown): Merge.MethodState {
  if (typeof v !== "object" || v === null)
    return {
      state: "unavailable",
      reason: UNREADABLE,
      conflicts: [],
      conflictCount: 0,
    };
  const state: unknown = Reflect.get(v, "state");
  const reason: unknown = Reflect.get(v, "reason");
  const found = METHOD_STATES.find((s) => s === state);
  if (found === undefined)
    return {
      state: "unavailable",
      reason: UNREADABLE,
      conflicts: [],
      conflictCount: 0,
    };
  const conflicts = strings(Reflect.get(v, "conflicts"));
  const count: unknown = Reflect.get(v, "conflictCount");
  return {
    state: found,
    reason: typeof reason === "string" ? reason : null,
    conflicts: conflicts.slice(0, MAX_CONFLICT_PATHS),
    // A check stored before the count kept every path: its list is the count.
    conflictCount:
      typeof count === "number" &&
      Number.isSafeInteger(count) &&
      count >= conflicts.length
        ? count
        : conflicts.length,
  };
}

function methodsOf(json: string): Merge.Methods {
  const parsed: unknown = JSON.parse(json);
  const at = (key: string): unknown =>
    typeof parsed === "object" && parsed !== null
      ? Reflect.get(parsed, key)
      : null;
  return {
    merge: methodStateOf(at("merge")),
    squash: methodStateOf(at("squash")),
    rebase: methodStateOf(at("rebase")),
  };
}

function ownerSetOf(v: unknown): Merge.OwnerSet | null {
  if (typeof v !== "object" || v === null) return null;
  const pattern: unknown = Reflect.get(v, "pattern");
  const paths: unknown = Reflect.get(v, "paths");
  if (typeof pattern !== "string" || typeof paths !== "number") return null;
  return {
    pattern,
    names: strings(Reflect.get(v, "names")),
    accounts: numbers(Reflect.get(v, "accounts")),
    teams: numbers(Reflect.get(v, "teams")),
    unresolved: strings(Reflect.get(v, "unresolved")),
    paths,
    sample: strings(Reflect.get(v, "sample")),
  };
}

function ownersOf(json: string): Merge.Owners {
  const parsed: unknown = JSON.parse(json);
  const unreadable: Merge.Owners = {
    file: null,
    sets: [],
    truncated: false,
    error: UNREADABLE,
    unowned: 0,
    unownedSample: [],
  };
  if (typeof parsed !== "object" || parsed === null) return unreadable;
  const file: unknown = Reflect.get(parsed, "file");
  const truncated: unknown = Reflect.get(parsed, "truncated");
  const error: unknown = Reflect.get(parsed, "error");
  const raw: unknown = Reflect.get(parsed, "sets");
  if (!Array.isArray(raw) || typeof truncated !== "boolean") return unreadable;
  const sets: Merge.OwnerSet[] = [];
  for (const item of raw as unknown[]) {
    const set = ownerSetOf(item);
    if (set === null) return unreadable;
    sets.push(set);
  }
  return {
    file: typeof file === "string" ? file : null,
    sets,
    truncated,
    error: typeof error === "string" ? error : null,
    unowned: numberOr(Reflect.get(parsed, "unowned"), 0),
    unownedSample: strings(Reflect.get(parsed, "unownedSample")),
  };
}

const numberOr = (v: unknown, or: number): number =>
  typeof v === "number" ? v : or;

function putCheck(sql: SqlStorage, number: number, check: Merge.Check): void {
  sql.exec(
    "INSERT INTO merge_checks (number, head_oid, tip_oid, base_oid, methods, owners, at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (number) DO UPDATE SET head_oid = excluded.head_oid, tip_oid = excluded.tip_oid, base_oid = excluded.base_oid, " +
      "methods = excluded.methods, owners = excluded.owners, at = excluded.at",
    number,
    check.head,
    check.tip,
    check.base ?? null,
    JSON.stringify(check.methods),
    check.owners === null ? null : JSON.stringify(check.owners),
    check.at,
  );
}

// ---- code owners asked ----

/** Note that pull `number`'s owners are asked at `head`; false when they already were at it. */
function markOwnersAsked(
  sql: SqlStorage,
  number: number,
  head: Repo.Oid,
): boolean {
  if (ownersAskedAt(sql, number, head)) return false;
  sql.exec(
    "INSERT INTO owners_asked (number, head_oid) VALUES (?, ?) " +
      "ON CONFLICT (number) DO UPDATE SET head_oid = excluded.head_oid",
    number,
    head,
  );
  return true;
}

/** Whether pull `number`'s owners were asked at `head` already. */
function ownersAskedAt(
  sql: SqlStorage,
  number: number,
  head: Repo.Oid,
): boolean {
  return (
    sql
      .exec<{ head: string }>(
        "SELECT head_oid AS head FROM owners_asked WHERE number = ?",
        number,
      )
      .toArray()[0]?.head === head
  );
}

// ---- auto-merge ----

function selectAutoMerge(
  sql: SqlStorage,
  number: number,
): Pulls.AutoMerge | null {
  const row = sql
    .exec<{
      method: string;
      commitTitle: string | null;
      commitMessage: string | null;
      byId: number;
      byOwnerId: number | null;
    }>(
      "SELECT method, commit_title AS commitTitle, commit_message AS commitMessage, " +
        "enabled_by_id AS byId, enabled_by_owner_id AS byOwnerId FROM auto_merge WHERE number = ?",
      number,
    )
    .toArray()[0];
  if (row === undefined) return null;
  return {
    enabledBy: { accountId: row.byId, ownerId: row.byOwnerId },
    method: METHODS.find((m) => m === row.method) ?? "merge",
    commitTitle: row.commitTitle,
    commitMessage: row.commitMessage,
  };
}

/**
 * Turn auto-merge on for `number` as `auto` says. `act`: its enabler's, which the merge goes on
 * within (can.ts canStill).
 */
function putAutoMerge(
  sql: SqlStorage,
  number: number,
  auto: Pulls.AutoMerge,
  act: Acts.Def,
  at: Repo.Millis,
): void {
  sql.exec(
    "INSERT INTO auto_merge (number, method, commit_title, commit_message, enabled_by_id, enabled_by_owner_id, " +
      "act, enabled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (number) DO UPDATE SET method = excluded.method, " +
      "commit_title = excluded.commit_title, commit_message = excluded.commit_message, " +
      "enabled_by_id = excluded.enabled_by_id, enabled_by_owner_id = excluded.enabled_by_owner_id, " +
      "act = excluded.act, enabled_at = excluded.enabled_at, decision = NULL",
    number,
    auto.method,
    auto.commitTitle,
    auto.commitMessage,
    auto.enabledBy.accountId,
    auto.enabledBy.ownerId,
    ActsSql.put(sql, act),
    at,
  );
}

/** The act that turned pull `number`'s auto-merge on; nobody's while it's off. */
function selectAutoMergeAct(sql: SqlStorage, number: number): Acts.Val {
  const row = sql
    .exec<{ act: number }>(
      "SELECT act FROM auto_merge WHERE number = ?",
      number,
    )
    .toArray()[0];
  return ActsSql.select(sql, row?.act ?? Acts.NOBODY);
}

/** The pulls whose auto-merge `accountId`, an agent, turned on. One row a pull with auto-merge on. */
function selectArmedBy(sql: SqlStorage, accountId: number): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM auto_merge WHERE enabled_by_id = ?",
      accountId,
    )
    .toArray()
    .map((r) => r.number);
}

/** When pull `number`'s auto-merge was turned on, or undefined while it's off. */
function selectEnabledAt(sql: SqlStorage, number: number): number | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT enabled_at AS at FROM auto_merge WHERE number = ?",
      number,
    )
    .toArray()[0]?.at;
}

/** The merge decision that turned pull `number`'s auto-merge on, or null (on directly, or off). */
function selectAutoMergeDecision(
  sql: SqlStorage,
  number: number,
): number | null {
  return (
    sql
      .exec<{ decision: number | null }>(
        "SELECT decision FROM auto_merge WHERE number = ?",
        number,
      )
      .toArray()[0]?.decision ?? null
  );
}

/** Link pull `number`'s auto-merge to the merge decision that turned it on. */
function setAutoMergeDecision(
  sql: SqlStorage,
  number: number,
  decision: number,
): void {
  sql.exec(
    "UPDATE auto_merge SET decision = ? WHERE number = ?",
    decision,
    number,
  );
}

/** Turn auto-merge off; whether it was on. */
function deleteAutoMerge(sql: SqlStorage, number: number): boolean {
  return (
    sql
      .exec("DELETE FROM auto_merge WHERE number = ? RETURNING number", number)
      .toArray().length > 0
  );
}

/** The open pulls with auto-merge on whose head is `oid`: a check finishing there reconsiders them. */
function selectAutoMergeAtHead(
  sql: SqlStorage,
  oid: Repo.Oid,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT a.number FROM auto_merge a JOIN pulls p ON p.number = a.number " +
        "JOIN issues i ON i.number = a.number " +
        "WHERE p.code_oid = ? AND p.merged_at IS NULL AND i.state = 'open' ORDER BY a.number LIMIT ?",
      ProvenanceSql.codeOf(sql, oid),
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

// ---- open pulls by base ----

function putOpen(sql: SqlStorage, number: number, baseRef: string): void {
  sql.exec(
    "INSERT INTO merge_open (number, base_ref) VALUES (?, ?) " +
      "ON CONFLICT (number) DO UPDATE SET base_ref = excluded.base_ref",
    number,
    baseRef,
  );
}

function deleteOpen(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM merge_open WHERE number = ?", number);
}

/** An open pull and its base, as merge_open lists it. */
type MergeOpenRow = {
  readonly number: number;
  readonly baseRef: string;
};

/** The open pulls into any base after `after`, by number: a protection change's page. */
function selectOpenAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): MergeOpenRow[] {
  return sql
    .exec<MergeOpenRow>(
      "SELECT number, base_ref AS baseRef FROM merge_open WHERE number > ? ORDER BY number LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/** The open pulls into `baseRef` after `after`, by number (merge_open_base). */
function selectOpenPage(
  sql: SqlStorage,
  baseRef: string,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM merge_open WHERE base_ref = ? AND number > ? ORDER BY number LIMIT ?",
      baseRef,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * The open pulls by base, built again from the pulls a restore brought, and the bases they're into:
 * an export leaves merge_open out as derived. Into an empty table.
 */
function rebuildOpen(sql: SqlStorage): string[] {
  sql.exec(
    "INSERT INTO merge_open (number, base_ref) SELECT p.number, p.base_ref FROM pulls p " +
      "JOIN issues i ON i.number = p.number WHERE i.state = 'open' AND p.merged_at IS NULL",
  );
  return sql
    .exec<{ baseRef: string }>(
      "SELECT DISTINCT base_ref AS baseRef FROM merge_open ORDER BY base_ref",
    )
    .toArray()
    .map((r) => r.baseRef);
}

// ---- the coalescing marks ----

/** Mark a compute queued for `number`; whether it wasn't (the caller then enqueues merge/compute). */
function markCompute(sql: SqlStorage, number: number, at: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO merge_compute (number, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING number",
        number,
        at,
      )
      .toArray().length > 0
  );
}

function clearCompute(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM merge_compute WHERE number = ?", number);
}

/** Mark an auto-merge attempt queued for `number`; whether it wasn't. */
function markAttempt(sql: SqlStorage, number: number, at: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO merge_attempt (number, at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING number",
        number,
        at,
      )
      .toArray().length > 0
  );
}

function clearAttempt(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM merge_attempt WHERE number = ?", number);
}

// ---- the retention sweep's mark ----

function armSweep(sql: SqlStorage, due: number): boolean {
  return (
    sql
      .exec(
        "UPDATE merge_sweep SET due = ? WHERE one = 1 AND due IS NULL RETURNING due",
        due,
      )
      .toArray().length > 0
  );
}

function setSweepDue(sql: SqlStorage, due: number | null): void {
  sql.exec("UPDATE merge_sweep SET due = ? WHERE one = 1", due);
}

function selectNextSweepDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>(
      "SELECT MIN(kept_until) AS due FROM merge_versions",
    )
    .one().due;
}

export type { MergeOpenRow as OpenRow };
export {
  mergeMigrations as migrations,
  VERSIONS_TABLE,
  selectCheck,
  putCheck,
  selectAutoMerge,
  selectArmedBy,
  selectEnabledAt,
  putAutoMerge,
  selectAutoMergeAct,
  deleteAutoMerge,
  selectAutoMergeAtHead,
  selectAutoMergeDecision,
  setAutoMergeDecision,
  putOpen,
  deleteOpen,
  rebuildOpen,
  selectOpenPage,
  selectOpenAfter,
  markCompute,
  clearCompute,
  markOwnersAsked,
  ownersAskedAt,
  markAttempt,
  clearAttempt,
  armSweep,
  setSweepDue,
  selectNextSweepDue,
};
