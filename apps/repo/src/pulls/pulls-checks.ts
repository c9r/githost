// A pull request's failing required checks: the contexts the base's protection rule requires that
// are failing at the head, as the merge gate reads them (the most specific rule, CiSql's newest
// state per context). Rows only. Waiting-on (pulls-ops) and the Tenant's review entry
// (replication-translate) both read it, so a list row can name the check its author must fix.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as CiSql from "../ci/ci-sql.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import type * as Protection from "../protection/protection.ts";
import { mostSpecific } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Pulls from "./pulls.ts";
import {
  MAX_FAILING_REQUIRED,
  MAX_FAILING_URL,
} from "../tenant/reviews/reviews.ts";

/** Where a pull stands: its base branch and its head commit. */
interface PullAt {
  readonly baseRef: string;
  readonly headOid: Repo.Oid;
}

/** The status checks the most specific protection rule on `baseRef` requires, if any. */
function requiredRule(
  sql: SqlStorage,
  baseRef: string,
): Protection.RequiredChecks | null {
  const base = baseRef.startsWith("refs/") ? baseRef : "refs/heads/" + baseRef;
  return mostSpecific(base, ProtectionSql.list(sql))?.rule.checks ?? null;
}

/** The contexts a pull into `baseRef` must pass, in the rule's order; none without a rule. */
function requiredContexts(sql: SqlStorage, baseRef: string): readonly string[] {
  return requiredRule(sql, baseRef)?.contexts ?? [];
}

/** The required contexts failing at the pull's head, in the rule's order, at most MAX_FAILING_REQUIRED. */
function failingRequired(sql: SqlStorage, pull: PullAt): string[] {
  const checks = requiredRule(sql, pull.baseRef);
  const contexts = checks?.contexts ?? [];
  if (contexts.length === 0) return [];
  const required = new Set(contexts);
  return CiSql.checkStates(sql, pull.headOid, contexts, checks?.runner ?? [])
    .filter((c) => c.state === "failure" && required.has(c.context))
    .map((c) => c.context)
    .slice(0, MAX_FAILING_REQUIRED);
}

/**
 * Where each of `names` (failingRequired's, at the pull's head) says to look, in the same order:
 * a URL of at most MAX_FAILING_URL characters, else null. One lookup per name, at most
 * MAX_FAILING_REQUIRED.
 */
function failingRequiredUrls(
  sql: SqlStorage,
  head: Repo.Oid,
  names: readonly string[],
): (string | null)[] {
  return names.map((name) => {
    const url = CiSql.failingLink(sql, head, name);
    return url !== null && url.length <= MAX_FAILING_URL ? url : null;
  });
}

/** Every check run and status at `head` in one word (CiSql.commitStates: two index ranges); null: none. */
function rolledUp(
  sql: SqlStorage,
  head: Repo.Oid,
): "failing" | "pending" | "passing" | null {
  const state = CiSql.commitStates(sql, [head])[0]?.state ?? null;
  switch (state) {
    case null:
      return null;
    case "success":
      return "passing";
    case "pending":
      return "pending";
    case "failure":
    case "error":
      return "failing";
  }
}

/** The most failing checks a list row names, required ones first (the row says "and N more"). */
const MAX_ROW_FAILING = 10;

/**
 * Each listed pull's checks at its head: the rolled-up state of every check run and status
 * (CiSql.commitStates, two index ranges a commit), and the failing ones, required first, each
 * marked. One protection read for the page, then per pull one probe per required context and two
 * index walks, and two probes per failing check named: bounded by the page and the rule, never by how many reported.
 */
function listedChecks(
  sql: SqlStorage,
  pulls: readonly PullAt[],
): Pulls.ListedChecks[] {
  const rules = ProtectionSql.list(sql);
  const states = CiSql.commitStates(
    sql,
    pulls.map((p) => p.headOid),
  );
  return pulls.map((p, i) => {
    const base = p.baseRef.startsWith("refs/")
      ? p.baseRef
      : "refs/heads/" + p.baseRef;
    const rule = mostSpecific(base, rules)?.rule.checks ?? null;
    const contexts = rule?.contexts ?? [];
    const required = new Set(contexts);
    const rolled = states[i];
    const failing = CiSql.checkStates(
      sql,
      p.headOid,
      contexts,
      rule?.runner ?? [],
    )
      .filter((c) => c.state === "failure")
      .slice(0, MAX_ROW_FAILING)
      .map((c) => ({
        context: c.context,
        required: required.has(c.context),
        ...(CiSql.failingReports(sql, p.headOid, c.context)[0] ?? {
          checkId: null,
          runId: null,
          url: null,
        }),
      }));
    return {
      state:
        rolled === undefined || rolled.state === null
          ? null
          : rolled.state === "error"
            ? "failure"
            : rolled.state,
      failing,
    };
  });
}

export type { PullAt };
export {
  MAX_ROW_FAILING,
  failingRequired,
  failingRequiredUrls,
  listedChecks,
  requiredContexts,
  rolledUp,
};
