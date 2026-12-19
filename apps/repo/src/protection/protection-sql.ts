// The protection table: the protected patterns and their rules, in the order they were protected
// (their numbers, migration 3), which breaks ties between equally specific patterns as the gateway's list order did.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/protection/0001-protection.sql";
import migration0002 from "../../migrations/protection/0002-audit.sql";
import migration0003 from "../../migrations/protection/0003-numbers.sql";
import type { Migration } from "@githost/lib/migrate";
import { normalizePattern } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Protection from "./protection.ts";
import { MIGRATED } from "./protection.ts";

const protectionMigrations: readonly Migration[] = [
  { aspect: "protection", version: 1, name: "protection", sql: migration0001 },
  { aspect: "protection", version: 2, name: "audit", sql: migration0002 },
  { aspect: "protection", version: 3, name: "numbers", sql: migration0003 },
];

type ProtectionRow = {
  readonly pattern: string;
  readonly number: number;
  readonly rule: string | null;
  readonly updatedBy: number | null;
  readonly updatedAt: number | null;
};

/**
 * A stored rule. The migrated rule fills what an older one lacks, but whether it blocks creations: a
 * rule from before that setting did exactly when it asked for pull requests, and still does.
 */
function ruleOf(json: string): Protection.Rule {
  const stored = JSON.parse(json) as Omit<Protection.Rule, "blockCreations"> &
    Partial<Pick<Protection.Rule, "blockCreations">>;
  return {
    ...MIGRATED,
    blockCreations: stored.reviews !== null,
    ...stored,
  };
}

function fromProtectionRow(r: ProtectionRow): Protection.Val {
  return r.rule === null
    ? {
        pattern: r.pattern,
        number: r.number,
        rule: MIGRATED,
        migrated: true,
        updatedBy: r.updatedBy,
        updatedAt: r.updatedAt,
      }
    : {
        pattern: r.pattern,
        number: r.number,
        rule: ruleOf(r.rule),
        migrated: false,
        updatedBy: r.updatedBy,
        updatedAt: r.updatedAt,
      };
}

/** Every protected pattern with its rule, in protected order. At most MAX_RULES rows. */
function listRules(sql: SqlStorage): Protection.Val[] {
  return sql
    .exec<ProtectionRow>(
      "SELECT pattern, number, rule, updated_by AS updatedBy, updated_at AS updatedAt FROM protection ORDER BY number",
    )
    .toArray()
    .map(fromProtectionRow);
}

/** The rule written for exactly `pattern` (normalized), or undefined when it isn't protected. */
function selectRule(
  sql: SqlStorage,
  pattern: string,
): Protection.Val | undefined {
  return sql
    .exec<ProtectionRow>(
      "SELECT pattern, number, rule, updated_by AS updatedBy, updated_at AS updatedAt FROM protection WHERE pattern = ?",
      normalizePattern(pattern),
    )
    .toArray()
    .map(fromProtectionRow)[0];
}

/** The id GitHub's webhook gives a rule: its row's, kept across edits. */
function selectRuleId(sql: SqlStorage, pattern: string): number | undefined {
  return sql
    .exec<{ id: number }>(
      "SELECT rowid AS id FROM protection WHERE pattern = ?",
      normalizePattern(pattern),
    )
    .toArray()[0]?.id;
}

/** How many patterns are protected. */
function countRules(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM protection").one()
    .n;
}

/** Protect `pattern` with `rule` (null: the migrated rule), keeping its place if already protected. */
function putRule(
  sql: SqlStorage,
  pattern: string,
  rule: Protection.Rule | null,
  by: Repo.AccountId | null,
  now: number,
  number?: number,
): void {
  // A new pattern takes the next number, or `number` when it's a rule moved from another pattern;
  // one already protected keeps its own, and its id.
  sql.exec(
    "INSERT INTO protection (pattern, rule, updated_by, updated_at, number) " +
      "VALUES (?, ?, ?, ?, COALESCE(?, (SELECT next FROM protection_numbers))) " +
      "ON CONFLICT (pattern) DO UPDATE SET rule = excluded.rule, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
    normalizePattern(pattern),
    rule === null ? null : JSON.stringify(rule),
    by,
    now,
    number ?? null,
  );
  sql.exec(
    "UPDATE protection_numbers SET next = (SELECT MAX(number) FROM protection) + 1 " +
      "WHERE next <= (SELECT MAX(number) FROM protection)",
  );
}

/** Unprotect `pattern`. */
function deleteRule(sql: SqlStorage, pattern: string): void {
  sql.exec(
    "DELETE FROM protection WHERE pattern = ?",
    normalizePattern(pattern),
  );
}

export type { ProtectionRow as Row };
export {
  protectionMigrations as migrations,
  listRules as list,
  selectRule as select,
  selectRuleId as idOf,
  countRules as count,
  putRule as put,
  deleteRule as remove,
};
