// A branch rule skipped (@githost/lib/audit's `bypass`): a push or merge the rule would refuse, let
// through because whoever made it may bypass the rule. Written in the transaction that moved the ref,
// under the caller's act, so a skip is recorded with the move or the move doesn't happen.
import * as AuditSql from "@githost/lib/audit-sql";
import type * as Issues from "../issues/issues.ts";
import type * as Repo from "../repo/repo.ts";
import * as AuditActs from "./audit-acts.ts";

/** One ref a rule protects, moved past the rule. */
interface AuditBypassDef {
  readonly ref: string;
  readonly old: Repo.Oid;
  readonly new: Repo.Oid;
  /** The rule's parts skipped, by GitHub's names: `pull_request` for a push, a merge's blockers. */
  readonly skipped: readonly string[];
  /** The pull request merged; null for a push. */
  readonly pull: number | null;
  /**
   * A merge's: the rule's pattern, each blocker skipped as the gate said it, and the required checks
   * that hadn't passed. Null for a push.
   */
  readonly merge: Issues.Bypass | null;
}

/** Write each of `skips` to the audit log as the request's caller; nothing when there are none. */
function recordSkips(
  access: Repo.ContextAccess,
  skips: readonly AuditBypassDef[],
  now: number,
): void {
  if (skips.length === 0) return;
  const { repoId } = access.context.entity;
  AuditActs.byCaller(access, { now }, () => {
    for (const s of skips)
      AuditSql.entry(access.context.sql, {
        what: "bypass",
        who: null,
        on: { kind: "repository", id: repoId },
        before: { ref: s.ref, oid: s.old },
        after: {
          ref: s.ref,
          oid: s.new,
          skipped: s.skipped,
          pull: s.pull,
          pattern: s.merge?.pattern ?? null,
          blockers: s.merge?.skipped ?? null,
          checks: s.merge?.checks ?? null,
        },
      });
  });
}

export type { AuditBypassDef as Def };
export { recordSkips };
