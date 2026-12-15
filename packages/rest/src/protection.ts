// Branch protection (docs/api/repositories.md "Branch protection"): GitHub's classic rule on a
// branch or pattern, held by the Repo object, which decides who may (`settings:write`, maintain or
// administration). rest turns GitHub's body into Repo's rule (bypass logins into account ids, in
// the same directory batch as the repository) and shapes Repo's answer.
//
// GitHub's `restrictions` (who may push) has no equivalent here: a non-null one is refused. Ours:
// `merge_queue`, with a ruleset's merge_queue parameter names.

import { repoByName } from "@githost/directory/read";
import { protectionShape } from "@githost/github-shapes/protection";
import type { Account } from "@githost/github-shapes/users";
import { deleteRule, getRule, putRule } from "@githost/repo/protection-client";
import type * as Protection from "@githost/repo/protection";
import {
  count,
  flag,
  invalid,
  oneOf,
  record,
  texts,
  type Body,
} from "./body.ts";
import type { Deps } from "./deps.ts";
import { namesOf, notFound, writeNames } from "./names.ts";
import type { DirectoryRepo } from "@githost/directory/read";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  putProtection: 3,
  getProtection: 3,
  deleteProtection: 2,
} as const;

export type { Body } from "./body.ts";

/** GitHub Actions' app id: a required check with it must come from githost's runner. */
const RUNNER_APP_ID = 15368;

/** `required_status_checks`: `contexts`, and `checks` with an app id each. */
function checksOf(b: Body): Protection.RequiredChecks | null {
  const c = record(b, "required_status_checks");
  if (c === undefined) return null;
  const contexts = texts(c, "contexts") ?? [];
  const runner: string[] = [];
  const raw: unknown = c["checks"];
  if (raw !== undefined && raw !== null && !Array.isArray(raw))
    throw invalid("required_status_checks.checks must be a list");
  const list: readonly unknown[] = Array.isArray(raw) ? raw : [];
  for (const x of list) {
    if (typeof x !== "object" || x === null || Array.isArray(x))
      throw invalid("required_status_checks.checks must be a list of objects");
    const check: Body = { ...x };
    const context = check["context"];
    if (typeof context !== "string" || context === "")
      throw invalid("required_status_checks.checks[].context is required");
    const app = check["app_id"];
    if (app !== undefined && app !== null && typeof app !== "number")
      throw invalid("required_status_checks.checks[].app_id must be a number");
    if (
      app !== undefined &&
      app !== null &&
      app !== -1 &&
      app !== RUNNER_APP_ID
    )
      throw invalid(
        "required_status_checks.checks[].app_id: only githost's runner (" +
          String(RUNNER_APP_ID) +
          ") or any source (null) is known",
      );
    contexts.push(context);
    if (app === RUNNER_APP_ID) runner.push(context);
  }
  return {
    strict: flag(c, "strict") ?? false,
    contexts: [...new Set(contexts)],
    runner: [...new Set(runner)],
  };
}

/** `required_pull_request_reviews`, and the logins and team slugs that may bypass it. */
function reviewsOf(b: Body): {
  readonly reviews: Protection.Reviews | null;
  readonly users: readonly string[];
  readonly teams: readonly string[];
} {
  const r = record(b, "required_pull_request_reviews");
  if (r === undefined) return { reviews: null, users: [], teams: [] };
  // Who may dismiss reviews isn't kept (every writer may), so naming anyone is refused rather
  // than answered 200 with the restriction gone, as main refused it.
  const dismissal = record(r, "dismissal_restrictions");
  if (
    dismissal !== undefined &&
    Object.values(dismissal).some((x) => Array.isArray(x) && x.length > 0)
  )
    throw invalid("dismissal_restrictions aren't supported");
  const allow = record(r, "bypass_pull_request_allowances");
  const apps = allow === undefined ? undefined : texts(allow, "apps");
  if (apps !== undefined && apps.length > 0)
    throw invalid("bypass_pull_request_allowances.apps aren't supported");
  const n = count(r, "required_approving_review_count", 0) ?? 1;
  if (n > 6) throw invalid("required_approving_review_count must be 0 to 6");
  return {
    reviews: {
      count: n,
      dismissStale: flag(r, "dismiss_stale_reviews") ?? false,
      lastPush: flag(r, "require_last_push_approval") ?? false,
      codeOwners: flag(r, "require_code_owner_reviews") ?? false,
    },
    users: allow === undefined ? [] : (texts(allow, "users") ?? []),
    teams: allow === undefined ? [] : (texts(allow, "teams") ?? []),
  };
}

/** `merge_queue` (ours), with a ruleset's merge_queue parameter names. */
function queueOf(b: Body): Protection.QueueConfig | null {
  const q = record(b, "merge_queue");
  if (q === undefined) return null;
  const n = (key: string, fallback: number): number =>
    count(q, key, 0) ?? fallback;
  return {
    timeout: n("check_response_timeout_minutes", 60),
    grouping:
      oneOf(q, "grouping_strategy", ["ALLGREEN", "HEADGREEN"] as const) ??
      "ALLGREEN",
    maxBuild: n("max_entries_to_build", 5),
    maxMerge: n("max_entries_to_merge", 5),
    minMerge: n("min_entries_to_merge", 1),
    minWait: n("min_entries_to_merge_wait_minutes", 5),
    method:
      oneOf(q, "merge_method", ["MERGE", "SQUASH", "REBASE"] as const) ??
      "MERGE",
  };
}

/** `enforce_admins` is a boolean in a PUT, and `{enabled}` in what GitHub answers. */
function enforceAdminsOf(b: Body): boolean {
  const v = b["enforce_admins"];
  if (v === undefined || v === null) return false;
  if (typeof v === "boolean") return v;
  throw invalid("enforce_admins must be a boolean");
}

/** The names a rule's shape needs, and its Shaping. 1 call (0 when it names nobody). */
async function shapeRule(deps: Deps, d: DirectoryRepo, v: Protection.Val) {
  const names = await namesOf(deps, [], v.rule.bypass);
  return protectionShape(
    {
      origin: deps.origin,
      repo: { id: d.id, owner: d.owner, name: d.name },
      people: (id: number): Account =>
        names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
    },
    v,
  );
}

/**
 * `PUT /repos/:owner/:repo/branches/:branch/protection {required_status_checks,
 * enforce_admins, required_pull_request_reviews, restrictions, ...}`: the branch's rule, written
 * whole. `branch` may be a pattern (`release/*`). 3 calls.
 */
export async function putProtection(
  deps: Deps,
  owner: string,
  name: string,
  branch: string,
  b: Body,
) {
  if (b["restrictions"] !== undefined && b["restrictions"] !== null)
    throw invalid(
      "restrictions aren't supported: who may push is the repository's roles",
    );
  const { reviews, users, teams } = reviewsOf(b);
  const found = await writeNames(deps, owner, name, users);
  const rule: Protection.RuleWrite = {
    reviews,
    checks: checksOf(b),
    enforceAdmins: enforceAdminsOf(b),
    linearHistory: flag(b, "required_linear_history") ?? false,
    forcePushes: flag(b, "allow_force_pushes") ?? false,
    deletions: flag(b, "allow_deletions") ?? false,
    lock: flag(b, "lock_branch") ?? false,
    conversationResolution:
      flag(b, "required_conversation_resolution") ?? false,
    bypass: users.map((l) => found.ids.get(l.toLowerCase()) ?? 0),
    bypassTeams: teams,
    mergeQueue: queueOf(b),
  };
  const v = await putRule(deps.collab, found.repo.id, branch, rule);
  return await shapeRule(deps, found.repo, v);
}

/** `GET /repos/:owner/:repo/branches/:branch/protection`: 404 when it isn't protected. 3 calls. */
export async function getProtection(
  deps: Deps,
  owner: string,
  name: string,
  branch: string,
) {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return await shapeRule(deps, d, await getRule(deps.collab, d.id, branch));
}

/** `DELETE /repos/:owner/:repo/branches/:branch/protection`: 404 when it isn't protected. 2 calls. */
export async function deleteProtection(
  deps: Deps,
  owner: string,
  name: string,
  branch: string,
): Promise<void> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  await deleteRule(deps.collab, d.id, branch);
}
