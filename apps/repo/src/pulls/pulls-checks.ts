// A pull request's failing required checks: the contexts the base's protection rule requires that
// are failing at the head, as the merge gate reads them (the most specific rule, CiSql's newest
// state per context). Rows only. Waiting-on (pulls-ops) and the Tenant's review entry
// (replication-translate) both read it, so a list row can name the check its author must fix.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CiSql from "../ci/ci-sql.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import { mostSpecific } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_FAILING_REQUIRED } from "../tenant/reviews/reviews.ts";

/** Where a pull stands: its base branch and its head commit. */
interface PullAt {
  readonly baseRef: string;
  readonly headOid: Repo.Oid;
}

/** The required contexts failing at the pull's head, in the rule's order, at most MAX_FAILING_REQUIRED. */
function failingRequired(sql: SqlStorage, pull: PullAt): string[] {
  const base = pull.baseRef.startsWith("refs/")
    ? pull.baseRef
    : "refs/heads/" + pull.baseRef;
  const checks = mostSpecific(base, ProtectionSql.list(sql))?.rule.checks;
  const contexts = checks?.contexts ?? [];
  if (contexts.length === 0) return [];
  const required = new Set(contexts);
  return CiSql.checkStates(sql, pull.headOid, contexts, checks?.runner ?? [])
    .filter((c) => c.state === "failure" && required.has(c.context))
    .map((c) => c.context)
    .slice(0, MAX_FAILING_REQUIRED);
}

export type { PullAt };
export { failingRequired };
