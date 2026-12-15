// The protection table: the protected patterns and their rules, in the order they were protected
// (rowid), which breaks ties between equally specific patterns as the gateway's list order did.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/protection/0001-protection.sql";
import type { Migration } from "@githost/lib/migrate";
import { normalizePattern } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Protection from "./protection.ts";
import { MIGRATED } from "./protection.ts";

const protectionMigrations: readonly Migration[] = [
  { aspect: "protection", version: 1, name: "protection", sql: migration0001 },
];

type ProtectionRow = {
  readonly pattern: string;
  readonly rule: string | null;
  readonly updatedBy: number | null;
  readonly updatedAt: number | null;
};

function fromProtectionRow(r: ProtectionRow): Protection.Val {
  return r.rule === null
    ? {
        pattern: r.pattern,
        rule: MIGRATED,
        migrated: true,
        updatedBy: r.updatedBy,
        updatedAt: r.updatedAt,
      }
    : {
        pattern: r.pattern,
        // Written only by putRule from a typed Rule; the migrated rule fills what an older one lacks.
        rule: { ...MIGRATED, ...(JSON.parse(r.rule) as Protection.Rule) },
        migrated: false,
        updatedBy: r.updatedBy,
        updatedAt: r.updatedAt,
      };
}

/** Every protected pattern with its rule, in protected order. At most MAX_RULES rows. */
function listRules(sql: SqlStorage): Protection.Val[] {
  return sql
    .exec<ProtectionRow>(
      "SELECT pattern, rule, updated_by AS updatedBy, updated_at AS updatedAt FROM protection ORDER BY rowid",
    )
    .toArray()
    .map(fromProtectionRow);
}

/** Protect `pattern` with `rule` (null: the migrated rule), keeping its place if already protected. */
function putRule(
  sql: SqlStorage,
  pattern: string,
  rule: Protection.Rule | null,
  by: Repo.AccountId | null,
  now: number,
): void {
  sql.exec(
    "INSERT INTO protection (pattern, rule, updated_by, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (pattern) DO UPDATE SET rule = excluded.rule, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
    normalizePattern(pattern),
    rule === null ? null : JSON.stringify(rule),
    by,
    now,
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
  putRule as put,
  deleteRule as remove,
};
