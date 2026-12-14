// Branch protection rules (docs/api/repositories.md "Branch protection"): GitHub's classic rule, held per ref
// pattern in the Repo DO. The set of protected patterns stays platform's `access_meta.protected`
// (auth/can.ts refuses direct writes to them); this table holds each pattern's settings. A
// protected pattern without a row has the migrated rule, which is exactly the behaviour
// `PUT /protected` has always had: a pull request, one approval of the current head, stale
// approvals dismissed, and the merger one of the approvers.
// Bounded: one Repo DO call per request; at most MAX_RULES rules per repository.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { ProtectionSummary } from "../auth/can";
import { RUNNER_APP_ID } from "../ci/shape";
import { mostSpecific, normalizePattern, validPattern } from "../patterns";
import {
  type CollabCtx,
  ApiError,
  body,
  dispatch,
  fail,
  iso,
  reply,
  type Route,
  user,
} from "../issues/http";
// Types only: api/v3.ts imports this module for its route table.
import { routeRepo } from "../api/route-repo";
import type { Route as V3Route, V3Ctx } from "../api/v3";
import { param } from "../api/param";
import { accountStubByLogin } from "../env";

export const MAX_RULES = 100;

export interface Reviews {
  /** Approvals of the current head needed to merge (0–6). */
  count: number;
  /** A new head dismisses approvals of the old one. */
  dismissStale: boolean;
  /** The last push must be approved by someone other than its pusher. */
  lastPush: boolean;
  codeOwners: boolean;
  /** githost: whoever merges must be one of the approvers (on for migrated rules). */
  mergerApproval: boolean;
}

/**
 * A required check with app_id RUNNER_APP_ID (15368, GitHub Actions'; `integration_id` in a
 * ruleset) counts only a check run githost's runner made for a workflow job: the witnessed kind,
 * which only the runner can change. A check run or status posted through the API doesn't.
 */
export { RUNNER_APP_ID };

export interface RequiredChecks {
  strict: boolean;
  /** Every required context, from `contexts` and `checks`. */
  contexts: string[];
  /** The contexts githost's runner must produce (app_id 15368); the rest accept any source. Absent on older rules. */
  runner?: string[];
}

export interface Rule {
  reviews: Reviews | null;
  checks: RequiredChecks | null;
  enforceAdmins: boolean;
  linearHistory: boolean;
  forcePushes: boolean;
  deletions: boolean;
  lock: boolean;
  conversationResolution: boolean;
  /** Who may skip the pull request requirement (GitHub's bypass_pull_request_allowances.users). */
  bypass: string[];
  /**
   * Teams of the owner org whose members may skip it too (…allowances.teams), by the org's id for
   * the team (never reused: a team deleted and made again under its slug is another team), with
   * its slug as named. Membership is read when the rule is checked, never copied here.
   */
  bypassTeams: BypassTeam[];
  /** Merges into the branch go through its merge queue (pulls/queue.ts), or null. */
  mergeQueue: QueueConfig | null;
}

export interface BypassTeam {
  id: number;
  slug: string;
}

/** GitHub's ruleset rule `merge_queue`, its seven parameters (docs/api/pulls.md "Merge queue"). */
export interface QueueConfig {
  /** check_response_timeout_minutes (1–360): a group's required checks must finish within it. */
  timeout: number;
  grouping: "ALLGREEN" | "HEADGREEN";
  maxBuild: number;
  maxMerge: number;
  minMerge: number;
  /** min_entries_to_merge_wait_minutes (0–360). */
  minWait: number;
  method: "MERGE" | "SQUASH" | "REBASE";
}

export interface StoredRule {
  pattern: string;
  rule: Rule;
  /** True for a protected pattern no one has configured: today's behaviour. */
  migrated: boolean;
  updatedBy: string | null;
  updatedAt: number | null;
}

export const MIGRATED: Rule = {
  reviews: {
    count: 1,
    dismissStale: true,
    lastPush: false,
    codeOwners: false,
    mergerApproval: true,
  },
  checks: null,
  enforceAdmins: true,
  linearHistory: false,
  forcePushes: false,
  deletions: false,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
};

// ---- storage (called inside the Repo DO) ----

// Frozen: version 1 of the Repo DO's "protection" migrations (repo/schema.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
export const PROTECTION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS protection (
    pattern TEXT PRIMARY KEY,
    rule TEXT NOT NULL,
    updated_by TEXT,
    updated_at INTEGER
  );
`;

const key = (p: string) => normalizePattern(p);

/** Every protected pattern with its rule, in `protected` order: each pattern's row read by key. */
export function listRules(
  sql: SqlStorage,
  protectedPatterns: string[],
): StoredRule[] {
  const rows = new Map<
    string,
    { rule: string; updated_by: string | null; updated_at: number | null }
  >();
  for (const r of sql.exec<{
    pattern: string;
    rule: string;
    updated_by: string | null;
    updated_at: number | null;
  }>(
    "SELECT pattern, rule, updated_by, updated_at FROM protection WHERE pattern IN (SELECT value FROM json_each(?))",
    JSON.stringify(protectedPatterns.map(key)),
  ))
    rows.set(r.pattern, r);
  return protectedPatterns.map((pattern) => {
    const r = rows.get(key(pattern));
    return r !== undefined
      ? {
          pattern,
          rule: { ...MIGRATED, ...(JSON.parse(r.rule) as Rule) },
          migrated: false,
          updatedBy: r.updated_by,
          updatedAt: r.updated_at,
        }
      : {
          pattern,
          rule: MIGRATED,
          migrated: true,
          updatedBy: null,
          updatedAt: null,
        };
  });
}

/** Write (or, with null, remove) one pattern's rule; returns the new protected list. */
export function putRule(
  sql: SqlStorage,
  protectedPatterns: string[],
  pattern: string,
  rule: Rule | null,
  by: string,
  now: number,
): string[] {
  const k = key(pattern);
  const rest = protectedPatterns.filter((p) => key(p) !== k);
  if (rule === null) {
    sql.exec("DELETE FROM protection WHERE pattern = ?", k);
    return rest;
  }
  sql.exec(
    "INSERT OR REPLACE INTO protection (pattern, rule, updated_by, updated_at) VALUES (?, ?, ?, ?)",
    k,
    JSON.stringify(rule),
    by,
    now,
  );
  const existing = protectedPatterns.find((p) => key(p) === k);
  return existing !== undefined ? protectedPatterns : [...rest, pattern];
}

/** `PUT /protected` replaced the list: forget the rules of patterns no longer on it. */
export function pruneRules(sql: SqlStorage, protectedPatterns: string[]): void {
  sql.exec(
    "DELETE FROM protection WHERE pattern NOT IN (SELECT value FROM json_each(?))",
    JSON.stringify(protectedPatterns.map(key)),
  );
}

// ---- which rule applies ----

/** The rule for `ref` (the most specific matching pattern), or null if it isn't protected. */
export function effectiveRule(
  rules: StoredRule[],
  ref: string,
): StoredRule | null {
  return mostSpecific(ref, rules);
}

/** What can() and the push hook need of each rule (auth/can.ts `RepoPolicy.protection`): every one. */
export function protectionSummary(rules: StoredRule[]): ProtectionSummary[] {
  return rules.map(({ pattern, rule: r }) => ({
    pattern,
    pr: r.reviews !== null,
    bypass: r.bypass,
    bypassTeams: r.bypassTeams.map((t) => String(t.id)),
    enforceAdmins: r.enforceAdmins,
    lock: r.lock,
    deletions: r.deletions,
    forcePushes: r.forcePushes,
    linearHistory: r.linearHistory,
    queue: r.mergeQueue !== null,
  }));
}

// ---- GitHub's request and response shapes ----

const bool = (v: unknown, field: string): boolean =>
  v === undefined || v === null
    ? false
    : typeof v === "boolean"
      ? v
      : fail(422, `${field} must be a boolean`);
/** A body's object field: absent and null are both undefined. */
const obj = (v: unknown, field: string): Record<string, unknown> | undefined =>
  v === undefined || v === null
    ? undefined
    : typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : fail(422, `${field} must be an object or null`);
const names = (v: unknown, field: string): string[] =>
  v === undefined || v === null
    ? []
    : Array.isArray(v) &&
        v.length <= 100 &&
        v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 100)
      ? [...new Set(v as string[])]
      : fail(422, `${field} must be a list of names`);

const intIn = (v: unknown, field: string, lo: number, hi: number): number =>
  Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi
    ? (v as number)
    : fail(422, `${field} must be an integer from ${lo} to ${hi}`);
const enumOf = <T extends string>(
  v: unknown,
  field: string,
  values: readonly T[],
): T =>
  typeof v === "string" && values.includes(v.toUpperCase() as T)
    ? (v.toUpperCase() as T)
    : fail(422, `${field} must be one of ${values.join(", ")}`);

/**
 * ALLGREEN only. Every entry here lands as its own group on its own checks, so HEADGREEN (a group
 * behind vouching for those ahead whose own checks failed) has nothing it could mean yet; it is
 * refused plainly rather than quietly run as ALLGREEN.
 */
function grouping(v: unknown, field: string): "ALLGREEN" {
  const g = enumOf(v, field, ["ALLGREEN", "HEADGREEN"] as const);
  if (g === "HEADGREEN")
    fail(
      422,
      `${field} HEADGREEN isn't supported here: each entry lands only on its own group's checks. Use ALLGREEN`,
    );
  return "ALLGREEN";
}

/** GitHub's `merge_queue` rule parameters (all seven required, as in a ruleset), or null. */
export function parseQueue(v: unknown): QueueConfig | null {
  const q = obj(v, "merge_queue");
  if (q === undefined) return null;
  const f = (k: string) => `merge_queue.${k}`;
  return {
    timeout: intIn(
      q.check_response_timeout_minutes,
      f("check_response_timeout_minutes"),
      1,
      360,
    ),
    grouping: grouping(q.grouping_strategy, f("grouping_strategy")),
    maxBuild: intIn(q.max_entries_to_build, f("max_entries_to_build"), 0, 100),
    maxMerge: intIn(q.max_entries_to_merge, f("max_entries_to_merge"), 0, 100),
    minMerge: intIn(q.min_entries_to_merge, f("min_entries_to_merge"), 0, 100),
    minWait: intIn(
      q.min_entries_to_merge_wait_minutes,
      f("min_entries_to_merge_wait_minutes"),
      0,
      360,
    ),
    method: enumOf(q.merge_method, f("merge_method"), [
      "MERGE",
      "SQUASH",
      "REBASE",
    ] as const),
  };
}

/** The rule's merge queue as GitHub's `merge_queue` parameters. */
export function queueParams(q: QueueConfig) {
  return {
    check_response_timeout_minutes: q.timeout,
    grouping_strategy: q.grouping,
    max_entries_to_build: q.maxBuild,
    max_entries_to_merge: q.maxMerge,
    merge_method: q.method,
    min_entries_to_merge: q.minMerge,
    min_entries_to_merge_wait_minutes: q.minWait,
  };
}

/**
 * One `{context, app_id}` (or a ruleset's `{context, integration_id}`): `app_id` null, absent or
 * -1 (GitHub's "any app") means any source; 15368 means githost's runner. githost has no other
 * apps: an agent's report is told apart by naming a context only that agent posts.
 */
function requiredCheck(
  x: Record<string, unknown> | undefined,
  field: string,
): { context: string; runner: boolean } {
  const ctx = x?.context;
  if (typeof ctx !== "string" || ctx.length === 0 || ctx.length > 255)
    fail(422, `${field}.context must be a string`);
  const id = x!.app_id ?? x!.integration_id;
  if (id === undefined || id === null || id === -1)
    return { context: ctx as string, runner: false };
  if (id === RUNNER_APP_ID) return { context: ctx as string, runner: true };
  return fail(
    422,
    `${field}.app_id must be ${RUNNER_APP_ID} (githost's runner) or null (any source); githost has no other apps`,
  );
}

/** A rule's required checks from the legacy `contexts` (any source) and `checks` (each with its source; it wins for a context in both). */
export function requiredChecks(
  strict: boolean,
  contexts: string[],
  checks: { context: string; runner: boolean }[],
): RequiredChecks {
  const all = [...new Set([...contexts, ...checks.map((c) => c.context)])];
  if (all.length > 50) fail(422, "at most 50 required checks");
  const runner = [
    ...new Set(checks.filter((c) => c.runner).map((c) => c.context)),
  ];
  return {
    strict,
    contexts: all,
    ...(runner.length > 0 ? { runner } : {}),
  };
}

/** The contexts of `checks` githost's runner must produce. */
export const runnerContexts = (
  checks: RequiredChecks | null | undefined,
): ReadonlySet<string> => new Set(checks?.runner ?? []);

/** Each required context with the app it must come from (GitHub's `checks`): 15368 or null. */
export const requiredList = (
  checks: RequiredChecks,
): { context: string; app_id: number | null }[] => {
  const runner = runnerContexts(checks);
  return checks.contexts.map((context) => ({
    context,
    app_id: runner.has(context) ? RUNNER_APP_ID : null,
  }));
};

/** `PUT .../protection`'s body (GitHub's fields; absent means null or false). */
export function parseRule(v: Record<string, unknown>): Rule {
  const rv = obj(
    v.required_pull_request_reviews,
    "required_pull_request_reviews",
  );
  const sc = obj(v.required_status_checks, "required_status_checks");
  const rs = obj(v.restrictions, "restrictions");
  if (
    rs !== undefined &&
    ["users", "teams", "apps"].some(
      (k) => names(rs[k], `restrictions.${k}`).length > 0,
    )
  )
    fail(
      422,
      "restrictions (who may push) aren't supported: grant write access per ref pattern instead (PUT /grants/:name {refs})",
    );
  let reviews: Reviews | null = null;
  let bypass: string[] = [];
  let teams: string[] = [];
  if (rv !== undefined) {
    const count = rv.required_approving_review_count ?? 1;
    if (
      !Number.isInteger(count) ||
      (count as number) < 0 ||
      (count as number) > 6
    )
      fail(
        422,
        "required_approving_review_count must be an integer from 0 to 6",
      );
    const dismissal = obj(rv.dismissal_restrictions, "dismissal_restrictions");
    if (
      dismissal !== undefined &&
      Object.values(dismissal).some((x) => Array.isArray(x) && x.length > 0)
    )
      fail(422, "dismissal_restrictions aren't supported");
    const allow = obj(
      rv.bypass_pull_request_allowances,
      "bypass_pull_request_allowances",
    );
    teams =
      allow !== undefined
        ? [
            ...new Set(
              names(allow.teams, "bypass_pull_request_allowances.teams").map(
                (t) => t.toLowerCase(),
              ),
            ),
          ]
        : [];
    bypass =
      allow !== undefined
        ? [
            ...new Set([
              ...names(allow.users, "bypass_pull_request_allowances.users"),
              ...names(allow.apps, "bypass_pull_request_allowances.apps"),
            ]),
          ]
        : [];
    reviews = {
      count: count as number,
      dismissStale: bool(rv.dismiss_stale_reviews, "dismiss_stale_reviews"),
      lastPush: bool(
        rv.require_last_push_approval,
        "require_last_push_approval",
      ),
      codeOwners: bool(
        rv.require_code_owner_reviews,
        "require_code_owner_reviews",
      ),
      mergerApproval: bool(
        rv.require_merger_approval,
        "require_merger_approval",
      ),
    };
  }
  let checks: Rule["checks"] = null;
  if (sc !== undefined) {
    if (
      sc.checks !== undefined &&
      sc.checks !== null &&
      !Array.isArray(sc.checks)
    )
      fail(422, "checks must be a list of {context, app_id}");
    const fromChecks = Array.isArray(sc.checks)
      ? sc.checks.map((x, i) =>
          requiredCheck(obj(x, `checks[${i}]`), `checks[${i}]`),
        )
      : [];
    checks = requiredChecks(
      bool(sc.strict, "strict"),
      names(sc.contexts, "contexts"),
      fromChecks,
    );
  }
  return {
    reviews,
    checks,
    enforceAdmins: bool(v.enforce_admins, "enforce_admins"),
    linearHistory: bool(v.required_linear_history, "required_linear_history"),
    forcePushes: bool(v.allow_force_pushes, "allow_force_pushes"),
    deletions: bool(v.allow_deletions, "allow_deletions"),
    lock: bool(v.lock_branch, "lock_branch"),
    conversationResolution: bool(
      v.required_conversation_resolution,
      "required_conversation_resolution",
    ),
    bypass,
    // Named by slug; putProtection resolves each to its id in the owner org (id 0 until then).
    bypassTeams: teams.map((slug) => ({ id: 0, slug })),
    // githost: GitHub configures a merge queue in a ruleset; here it is part of the branch's rule.
    mergeQueue: parseQueue(v.merge_queue),
  };
}

/** GitHub's branch protection object, plus githost's `pattern`, `migrated`, `updated_*`. */
export function protectionJson(
  c: Pick<CollabCtx, "origin" | "apiBase" | "owner">,
  branch: string,
  s: StoredRule,
) {
  const url = `${c.apiBase}/branches/${encodeURIComponent(branch)}/protection`;
  const r = s.rule;
  const on = (enabled: boolean) => ({ enabled });
  return {
    url,
    pattern: s.pattern,
    migrated: s.migrated,
    ...(r.checks !== null && {
      required_status_checks: {
        url: `${url}/required_status_checks`,
        strict: r.checks.strict,
        contexts: r.checks.contexts,
        checks: requiredList(r.checks),
        contexts_url: `${url}/required_status_checks/contexts`,
      },
    }),
    ...(r.reviews !== null && {
      required_pull_request_reviews: {
        url: `${url}/required_pull_request_reviews`,
        required_approving_review_count: r.reviews.count,
        dismiss_stale_reviews: r.reviews.dismissStale,
        require_code_owner_reviews: r.reviews.codeOwners,
        require_last_push_approval: r.reviews.lastPush,
        require_merger_approval: r.reviews.mergerApproval,
        bypass_pull_request_allowances: {
          users: r.bypass.map((l) => user(c, l, null)),
          teams: r.bypassTeams.map((t) => ({
            id: t.id,
            slug: t.slug,
            name: t.slug,
            html_url: `${c.origin}/orgs/${encodeURIComponent(c.owner)}/teams/${encodeURIComponent(t.slug)}`,
          })),
          apps: [],
        },
      },
    }),
    enforce_admins: { url: `${url}/enforce_admins`, enabled: r.enforceAdmins },
    required_linear_history: on(r.linearHistory),
    allow_force_pushes: on(r.forcePushes),
    allow_deletions: on(r.deletions),
    block_creations: on(false),
    required_conversation_resolution: on(r.conversationResolution),
    lock_branch: on(r.lock),
    allow_fork_syncing: on(false),
    // githost: the branch's merge queue as the ruleset rule's parameters, or null.
    merge_queue: r.mergeQueue !== null ? queueParams(r.mergeQueue) : null,
    updated_by: s.updatedBy,
    updated_at: iso(s.updatedAt),
  };
}

/**
 * A pattern's rule as a GitHub ruleset's id: a stable positive 31-bit hash of the normalized
 * pattern (FNV-1a), so the id survives edits, needs no column, and a pattern made again is the
 * same ruleset. Lookups compare patterns, so a collision can only make an id ambiguous, never
 * show the wrong rule's settings under another pattern's name.
 */
export function rulesetId(pattern: string): number {
  let h = 0x811c9dc5;
  for (const ch of key(pattern)) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const id = h & 0x7fffffff;
  return id === 0 ? 1 : id;
}

/** GitHub's `GET /rules/branches/{branch}`: the rules that apply to a branch, as rule objects. */
export function branchRulesJson(c: Pick<CollabCtx, "repo">, s: StoredRule) {
  const src = {
    ruleset_source_type: "Repository",
    ruleset_source: c.repo,
    ruleset_id: rulesetId(s.pattern),
    pattern: s.pattern,
  };
  return ruleObjects(s.rule).map((o) => ({ ...o, ...src }));
}

/** A rule as GitHub's ruleset rule objects (`{type, parameters?}`). */
function ruleObjects(r: Rule): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (r.lock) out.push({ type: "update" });
  if (!r.deletions) out.push({ type: "deletion" });
  if (!r.forcePushes) out.push({ type: "non_fast_forward" });
  if (r.linearHistory) out.push({ type: "required_linear_history" });
  if (r.reviews !== null)
    out.push({
      type: "pull_request",
      parameters: {
        required_approving_review_count: r.reviews.count,
        dismiss_stale_reviews_on_push: r.reviews.dismissStale,
        require_code_owner_review: r.reviews.codeOwners,
        require_last_push_approval: r.reviews.lastPush,
        required_review_thread_resolution: r.conversationResolution,
        require_merger_approval: r.reviews.mergerApproval,
        bypass_actors: r.bypass,
        bypass_teams: r.bypassTeams.map((t) => t.slug),
      },
    });
  if (r.checks !== null)
    out.push({
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: r.checks.strict,
        required_status_checks: requiredList(r.checks).map(
          ({ context, app_id }) =>
            app_id === null ? { context } : { context, integration_id: app_id },
        ),
      },
    });
  if (r.mergeQueue !== null)
    out.push({
      type: "merge_queue",
      parameters: queueParams(r.mergeQueue),
    });
  return out;
}

// ---- routes: under /api/repos/:repo (CollabCtx) and in /api/v3's table (V3Ctx) ----

/** What the handlers need, from either mount. */
interface PCtx {
  env: CollabCtx["env"];
  /** The repository's owner login: bypass teams are its teams. */
  owner: string;
  branch: string;
  req: Request;
  stub: CollabCtx["stub"];
  actor: CollabCtx["actor"];
  repo: string;
  apiBase: string;
  origin: string;
}

const validBranch = (b: string) =>
  validPattern(b) ? b : fail(404, "Branch not found");
const refOf = (b: string) => (b.startsWith("refs/") ? b : `refs/heads/${b}`);

async function getProtection(c: PCtx): Promise<Response> {
  const rules = await c.stub.protectionRules();
  // The rule written for this exact pattern, else the one that applies to the branch.
  const s =
    rules.find(
      (r) => normalizePattern(r.pattern) === normalizePattern(c.branch),
    ) ?? effectiveRule(rules, refOf(c.branch));
  return s !== null
    ? reply(protectionJson(c, c.branch, s))
    : fail(404, "Branch not protected");
}

/**
 * The rule's bypass teams by the owner org's id for each (one Account DO call, only when the rule
 * names teams). A team the org doesn't have, or teams on a repository no org owns, is 422.
 */
async function resolveTeams(c: PCtx, rule: Rule): Promise<Rule> {
  if (rule.bypassTeams.length === 0) return rule;
  const want = rule.bypassTeams.map((t) => t.slug);
  const found = await accountStubByLogin(c.env, c.owner)
    .teamsNamed(want)
    .catch(() =>
      fail(
        422,
        "bypass_pull_request_allowances.teams: only an organization's repositories have teams",
      ),
    );
  const bySlug = new Map(found.map((t) => [t.slug.toLowerCase(), t]));
  const missing = want.filter((s) => !bySlug.has(s));
  if (missing.length > 0)
    fail(
      422,
      `bypass_pull_request_allowances.teams: ${c.owner} has no team ${missing.map((s) => `"${s}"`).join(", ")}`,
    );
  return {
    ...rule,
    bypassTeams: want.map((s) => {
      const t = bySlug.get(s)!;
      return { id: t.id, slug: t.slug };
    }),
  };
}

async function putProtection(c: PCtx): Promise<Response> {
  const rule = await resolveTeams(c, parseRule(await body(c.req)));
  const r = await c.stub.setProtectionRule(c.actor, c.branch, rule);
  if ("error" in r) fail(r.status, r.error);
  return reply(protectionJson(c, c.branch, (r as { ok: StoredRule }).ok));
}

async function deleteProtection(c: PCtx): Promise<Response> {
  const r = await c.stub.setProtectionRule(c.actor, c.branch, null);
  if ("error" in r) fail(r.status, r.error);
  return reply(null, 204);
}

async function branchRules(c: PCtx): Promise<Response> {
  const s = effectiveRule(await c.stub.protectionRules(), refOf(c.branch));
  return reply(s !== null ? branchRulesJson(c, s) : []);
}

const pctx = (c: CollabCtx): PCtx => {
  const raw = param(c, "branch");
  let b: string;
  try {
    b = decodeURIComponent(raw);
  } catch {
    return fail(404, "Branch not found");
  }
  return {
    env: c.env,
    owner: c.owner,
    branch: validBranch(b),
    req: c.req,
    stub: c.stub,
    actor: c.actor,
    repo: c.repo,
    apiBase: c.apiBase,
    origin: c.origin,
  };
};

const routes: Route[] = [
  {
    method: "GET",
    pattern: "/branches/:branch/protection",
    action: "settings:write",
    handler: (c) => getProtection(pctx(c)),
  },
  {
    method: "PUT",
    pattern: "/branches/:branch/protection",
    action: "settings:write",
    handler: (c) => putProtection(pctx(c)),
  },
  {
    method: "DELETE",
    pattern: "/branches/:branch/protection",
    action: "settings:write",
    handler: (c) => deleteProtection(pctx(c)),
  },
  {
    method: "GET",
    pattern: "/rules/branches/:branch",
    action: "contents:read",
    handler: (c) => branchRules(pctx(c)),
  },
];

const PATHS = [/^\/branches\/(.+)\/protection$/, /^\/rules\/branches\/(.+)$/];

/**
 * `/api/repos/:repo/branches/{branch}/protection` and `/rules/branches/{branch}`. A branch (or
 * pattern) may hold slashes, so it is re-encoded as one path segment before the shared
 * dispatcher sees it.
 */
export async function protectionRoutes(
  method: string,
  path: string,
  base: Omit<CollabCtx, "params">,
): Promise<Response | null> {
  for (const re of PATHS) {
    const seg = re.exec(path)?.[1];
    if (seg === undefined) continue;
    const one = encodeURIComponent(safeDecode(seg));
    try {
      return await dispatch(routes, method, path.replace(seg, one), base);
    } catch (e) {
      if (e instanceof ApiError) return reply({ message: e.message }, e.status);
      throw e;
    }
  }
  return null;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** api/v3.ts's error shape (not imported: it imports this module). */
const ghError = (
  status: number,
  message: string,
  extra: Record<string, unknown> = {},
) =>
  reply(
    {
      message,
      documentation_url: "https://docs.github.com/rest",
      status: String(status),
      ...extra,
    },
    status,
  );

/** The same handlers in /api/v3's route table (api/v3.ts: authorize() and can(action) ran first). */
function v3(handler: (c: PCtx) => Promise<Response>, suffix: string | null) {
  return async (c: V3Ctx): Promise<Response> => {
    try {
      let b = param(c, "rest");
      if (suffix !== null) {
        if (!b.endsWith(suffix)) return ghError(404, "Not Found");
        b = b.slice(0, -suffix.length);
      }
      const full = routeRepo(c);
      return await handler({
        env: c.env,
        owner: full.owner,
        branch: validBranch(b),
        req: c.req,
        stub: c.repo,
        actor: {
          repo: full.handle,
          name: c.actor.name,
          kind: c.actor.kind,
          ...(c.actor.id !== undefined ? { id: c.actor.id } : {}),
        },
        repo: full.handle,
        apiBase: `${c.origin}/api/v3/repos/${encodeURIComponent(full.owner)}/${encodeURIComponent(full.name)}`,
        origin: c.origin,
      });
    } catch (e) {
      if (e instanceof ApiError) return ghError(e.status, e.message, e.extra);
      throw e;
    }
  };
}

/**
 * A branch's rule as GitHub's repository ruleset (`GET /repos/{o}/{r}/rulesets/{id}`): one per
 * protected pattern, always active, on `refs/heads/<pattern>`. `whole` adds what a list leaves
 * out (conditions and rules); `actors` adds bypass_actors (for those who may change the rule):
 * the bypass teams, and admins (RepositoryRole 5) where the rule doesn't enforce them. Bypass
 * users aren't ruleset actors on GitHub; they're in the pull_request rule's parameters.
 */
export function rulesetJson(
  c: { origin: string; owner: string; name: string; apiBase: string },
  s: StoredRule,
  o: { whole: boolean; actors: boolean },
) {
  const id = rulesetId(s.pattern);
  const at = s.updatedAt !== null ? iso(s.updatedAt) : null;
  return {
    id,
    name: s.pattern,
    target: "branch",
    source_type: "Repository",
    source: `${c.owner}/${c.name}`,
    enforcement: "active",
    ...(o.actors && {
      bypass_actors: [
        ...(s.rule.enforceAdmins
          ? []
          : [
              {
                actor_id: 5,
                actor_type: "RepositoryRole",
                bypass_mode: "always",
              },
            ]),
        ...s.rule.bypassTeams.map((t) => ({
          actor_id: t.id,
          actor_type: "Team",
          bypass_mode: "always",
        })),
      ],
    }),
    _links: {
      self: { href: `${c.apiBase}/rulesets/${id}` },
      html: {
        href: `${c.origin}/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.name)}/rules/${id}`,
      },
    },
    ...(o.whole && {
      conditions: {
        ref_name: { include: [refOf(s.pattern)], exclude: [] },
      },
      rules: ruleObjects(s.rule),
    }),
    created_at: at,
    updated_at: at,
  };
}

/** GitHub's `GET /rulesets` and `/rulesets/{id}`, over the stored rules (one Repo DO read). */
function rulesets(one: boolean) {
  return async (c: V3Ctx): Promise<Response> => {
    const full = routeRepo(c);
    const ctx = {
      origin: c.origin,
      owner: full.owner,
      name: full.name,
      apiBase: `${c.origin}/api/v3/repos/${encodeURIComponent(full.owner)}/${encodeURIComponent(full.name)}`,
    };
    const actors = c.can("settings:write").ok;
    const rules = await c.repo.protectionRules();
    if (!one)
      return reply(
        rules.map((s) => rulesetJson(ctx, s, { whole: false, actors: false })),
      );
    const id = Number(param(c, "id"));
    const s = rules.find((r) => rulesetId(r.pattern) === id);
    return s !== undefined
      ? reply(rulesetJson(ctx, s, { whole: true, actors }))
      : ghError(404, "Not Found");
  };
}

/** GitHub's paths; a branch may hold slashes, so each captures the run of segments up to `/protection` (or the rest). */
export const v3Routes: V3Route[] = [
  {
    method: "GET",
    pattern: "/repos/:owner/:repo/branches/*rest/protection",
    action: "settings:write",
    handler: v3(getProtection, null),
  },
  {
    method: "PUT",
    pattern: "/repos/:owner/:repo/branches/*rest/protection",
    action: "settings:write",
    handler: v3(putProtection, null),
  },
  {
    method: "DELETE",
    pattern: "/repos/:owner/:repo/branches/*rest/protection",
    action: "settings:write",
    handler: v3(deleteProtection, null),
  },
  {
    method: "GET",
    pattern: "/repos/:owner/:repo/rules/branches/*rest",
    action: "contents:read",
    handler: v3(branchRules, null),
  },
  {
    method: "GET",
    pattern: "/repos/:owner/:repo/rulesets",
    action: "contents:read",
    handler: rulesets(false),
  },
  {
    method: "GET",
    pattern: "/repos/:owner/:repo/rulesets/:id",
    action: "contents:read",
    handler: rulesets(true),
  },
];
