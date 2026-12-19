// Branches and the rules on them, as GitHub's REST answers them: the branch list and one branch
// (each with whether a protection rule covers it), the rules that apply to a branch, and the
// repository's rulesets. Each classic protection rule here is one GitHub ruleset, always active,
// on its pattern: its id is the repository's id and the rule's number there (rulesetId), so it names
// one ruleset on all of githost and survives edits, a change of pattern included.
//
// Every read: the directory's repoByName (1) and one Repo call (1). The Repo decides who reads
// (contents:read) and, for one ruleset, whether its bypass_actors show (rules:admin).
//
// Writes (docs/api/repositories.md "Rulesets"): a ruleset is written as the rule of its one
// pattern, the same rule the branch rule page and classic protection edit, so the Repo decides who
// may (rules:admin) and writes its audit entry. Creating one on a pattern that's protected
// already adds its rules to that pattern's: rulesets on one pattern are one ruleset here.

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import { pairId, pairOf } from "@githost/github-shapes/ids";
import { mostSpecific } from "@githost/repo/patterns";
import type * as Protection from "@githost/repo/protection";
import {
  deleteRule,
  putRule,
  readRules,
} from "@githost/repo/protection-client";
import type * as Refs from "@githost/repo/refs";
import { getBranch as branchOf, listBranches } from "@githost/repo/refs-client";
import { flag, invalid, oneOf, record, text, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { notFound } from "./names.ts";
import { checksOf, queueOf } from "./protection.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listBranches: 2,
  getBranch: 2,
  branchRules: 2,
  listRulesets: 2,
  getRuleset: 2,
  /** The rules (1), the repository for ~DEFAULT_BRANCH (1), the write (1). */
  createRuleset: 4,
  /** The rules (1), the repository for ~DEFAULT_BRANCH (1), the old pattern's removal (1), the write (1). */
  updateRuleset: 5,
  deleteRuleset: 3,
};

/** GitHub Actions' app id: a required check from githost's runner. */
const RUNNER_APP_ID = 15368;
/** GitHub's RepositoryRole id for the admin role, a ruleset's bypass actor. */
const ADMIN_ROLE = 5;

const HEADS = "refs/heads/";

const enc = encodeURIComponent;

const apiBase = (deps: Deps, d: DirectoryRepo): string =>
  deps.origin + "/api/v3/repos/" + enc(d.owner) + "/" + enc(d.name);

async function repoOf(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

/** GitHub's short branch: name, commit, protected. */
function branchShape(deps: Deps, d: DirectoryRepo, b: Refs.Branch) {
  return {
    name: b.name,
    commit: { sha: b.oid, url: apiBase(deps, d) + "/commits/" + b.oid },
    protected: b.protected,
  };
}

/** A branch list's request: GitHub's `page` (1-based), `per_page` (30, at most 100), `protected`. */
export interface BranchesQuery {
  readonly page: number;
  readonly perPage: number;
  readonly protected: boolean | null;
}

/** `GET /repos/:owner/:repo/branches`: by name, a page of them, and whether another follows. */
export async function listBranchesOf(
  deps: Deps,
  owner: string,
  name: string,
  q: BranchesQuery,
) {
  const d = await repoOf(deps, owner, name);
  const page = await listBranches(deps.collab, d.id, q);
  return {
    items: page.items.map((b) => branchShape(deps, d, b)),
    more: q.page * q.perPage < page.total,
    total: page.total,
  };
}

/** `GET /repos/:owner/:repo/branches/:branch` (the branch may hold slashes): 404 Branch not found. */
export async function getBranch(
  deps: Deps,
  owner: string,
  name: string,
  branch: string,
) {
  const d = await repoOf(deps, owner, name);
  const b = await branchOf(deps.collab, d.id, branch);
  const self = apiBase(deps, d) + "/branches/" + enc(b.name);
  return {
    ...branchShape(deps, d, b),
    _links: {
      self,
      html:
        deps.origin +
        "/" +
        d.owner +
        "/" +
        d.name +
        "/tree/" +
        b.name.split("/").map(enc).join("/"),
    },
    protection_url: self + "/protection",
  };
}

/**
 * A rule's ruleset id: its repository's id and its number there (github-shapes' pairId), so it names
 * one ruleset on the whole of githost, as GitHub's ids do, and keeps it when its pattern changes.
 */
export function rulesetId(
  repoId: number,
  v: Pick<Protection.Val, "number">,
): number {
  return pairId(repoId, v.number);
}

/** The rule of `rules` an id names; undefined for one of another repository, or of none. */
function ruleById(
  repoId: number,
  rules: readonly Protection.Val[],
  id: number,
): Protection.Val | undefined {
  const named = pairOf(id);
  if (named === undefined || named.scope !== repoId) return undefined;
  return rules.find((r) => r.number === named.number);
}

/** The merge queue's parameters as GitHub's `merge_queue` rule names them. */
function queueParams(q: Protection.QueueConfig) {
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

/** A rule as GitHub's ruleset rule objects (`{type, parameters?}`). */
function ruleObjects(r: Protection.Rule): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (r.lock) out.push({ type: "update" });
  if (r.blockCreations) out.push({ type: "creation" });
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
        bypass_actors: r.bypass,
        bypass_teams: r.bypassTeams.map((t) => t.slug),
      },
    });
  if (r.checks !== null) {
    const runner = new Set(r.checks.runner);
    out.push({
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: r.checks.strict,
        required_status_checks: r.checks.contexts.map((context) =>
          runner.has(context)
            ? { context, integration_id: RUNNER_APP_ID }
            : { context },
        ),
      },
    });
  }
  if (r.mergeQueue !== null)
    out.push({ type: "merge_queue", parameters: queueParams(r.mergeQueue) });
  return out;
}

/** A pattern as a ruleset's name: a branch pattern without refs/heads/. */
const patternName = (p: string): string =>
  p.startsWith(HEADS) ? p.slice(HEADS.length) : p;

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

/**
 * A rule as GitHub's repository ruleset. `whole` adds what a list leaves out (conditions and
 * rules); `actors` adds bypass_actors, for those who may change the rule: the bypass teams, and
 * admins where the rule doesn't enforce them. Bypass users aren't ruleset actors on GitHub; they're
 * in the pull_request rule's parameters.
 */
function rulesetShape(
  deps: Deps,
  d: DirectoryRepo,
  v: Protection.Val,
  o: { readonly whole: boolean; readonly actors: boolean },
) {
  const id = rulesetId(d.id, v);
  const at = iso(v.updatedAt);
  return {
    id,
    name: patternName(v.pattern),
    target: "branch",
    source_type: "Repository",
    source: d.owner + "/" + d.name,
    enforcement: "active",
    ...(o.actors
      ? {
          bypass_actors: [
            ...(v.rule.enforceAdmins
              ? []
              : [
                  {
                    actor_id: ADMIN_ROLE,
                    actor_type: "RepositoryRole",
                    bypass_mode: "always",
                  },
                ]),
            ...v.rule.bypassTeams.map((t) => ({
              actor_id: t.id,
              actor_type: "Team",
              bypass_mode: "always",
            })),
          ],
        }
      : {}),
    _links: {
      self: { href: apiBase(deps, d) + "/rulesets/" + String(id) },
      html: {
        href:
          deps.origin +
          "/" +
          enc(d.owner) +
          "/" +
          enc(d.name) +
          "/rules/" +
          String(id),
      },
    },
    ...(o.whole
      ? {
          conditions: { ref_name: { include: [v.pattern], exclude: [] } },
          rules: ruleObjects(v.rule),
        }
      : {}),
    created_at: at,
    updated_at: at,
  };
}

/** `GET /repos/:owner/:repo/rules/branches/:branch`: the rules on a branch, [] when none covers it. */
export async function branchRules(
  deps: Deps,
  owner: string,
  name: string,
  branch: string,
): Promise<Record<string, unknown>[]> {
  const d = await repoOf(deps, owner, name);
  const { rules } = await readRules(deps.collab, d.id, false);
  const ref = branch.startsWith("refs/") ? branch : HEADS + branch;
  const v = mostSpecific(ref, rules);
  if (v === null) return [];
  const source = {
    ruleset_source_type: "Repository",
    ruleset_source: d.owner + "/" + d.name,
    ruleset_id: rulesetId(d.id, v),
    pattern: patternName(v.pattern),
  };
  return ruleObjects(v.rule).map((o) => ({ ...o, ...source }));
}

/** `GET /repos/:owner/:repo/rulesets`: one per protected pattern, in the order they were protected. */
export async function listRulesets(deps: Deps, owner: string, name: string) {
  const d = await repoOf(deps, owner, name);
  const { rules } = await readRules(deps.collab, d.id, false);
  return rules.map((v) =>
    rulesetShape(deps, d, v, { whole: false, actors: false }),
  );
}

/** `GET /repos/:owner/:repo/rulesets/:id`: 404 for an id no pattern has. */
export async function getRuleset(
  deps: Deps,
  owner: string,
  name: string,
  id: number,
) {
  const d = await repoOf(deps, owner, name);
  const { rules, actors } = await readRules(deps.collab, d.id, true);
  const v = ruleById(d.id, rules, id);
  if (v === undefined) throw notFound();
  return rulesetShape(deps, d, v, { whole: true, actors });
}

// ---- writes ----

/** GitHub's actor types a ruleset's bypass_actors may name that mean "admins" here. */
const ADMIN_ACTORS: ReadonlySet<string> = new Set([
  "RepositoryRole",
  "OrganizationAdmin",
]);

/** The rule types a ruleset may hold here; any other is refused, by name. */
const RULE_TYPES: ReadonlySet<string> = new Set([
  "creation",
  "update",
  "deletion",
  "non_fast_forward",
  "required_linear_history",
  "pull_request",
  "required_status_checks",
  "merge_queue",
]);

const objects = (b: Body, key: string): Body[] | undefined => {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (
    !Array.isArray(v) ||
    v.some((x) => typeof x !== "object" || x === null || Array.isArray(x))
  )
    throw invalid(key + " must be a list of objects");
  return v.map((x: object) => ({ ...x }));
};

/**
 * `conditions.ref_name`'s one pattern, as Repo stores it. `~DEFAULT_BRANCH` is the default branch
 * now (`defaultBranch`, asked only then); `~ALL` every branch or tag. Exclusions, and more than
 * one pattern, aren't kept here: each is refused rather than answered with less than was asked.
 */
async function patternOf(
  b: Body,
  target: "branch" | "tag",
  defaultBranch: () => Promise<string>,
): Promise<string> {
  const ref = record(record(b, "conditions") ?? {}, "ref_name");
  if (ref === undefined)
    throw invalid("conditions.ref_name.include is required");
  const include = ref["include"];
  const exclude = ref["exclude"];
  if (Array.isArray(exclude) && exclude.length > 0)
    throw invalid(
      "conditions.ref_name.exclude isn't supported: a ruleset here covers one pattern, the most specific pattern wins",
    );
  if (
    !Array.isArray(include) ||
    include.length !== 1 ||
    typeof include[0] !== "string" ||
    include[0] === ""
  )
    throw invalid(
      "conditions.ref_name.include takes one pattern here: create a ruleset for each",
    );
  const p: string = include[0];
  const prefix = target === "tag" ? "refs/tags/" : "refs/heads/";
  if (p === "~DEFAULT_BRANCH") {
    if (target === "tag") throw invalid("~DEFAULT_BRANCH is a branch");
    return prefix + (await defaultBranch());
  }
  if (p === "~ALL") return prefix + "**";
  if (p.startsWith("refs/")) {
    if (!p.startsWith(prefix))
      throw invalid(
        "conditions.ref_name.include: a " +
          target +
          " ruleset covers " +
          prefix +
          "*",
      );
    return p;
  }
  return prefix + p;
}

/** Who may bypass: admins (GitHub's repository admin role, or organization admins), or nobody. */
function enforceAdminsOf(b: Body): boolean {
  const actors = objects(b, "bypass_actors") ?? [];
  for (const a of actors) {
    const type = a["actor_type"];
    if (typeof type !== "string" || !ADMIN_ACTORS.has(type))
      throw invalid(
        "bypass_actors: only admins (RepositoryRole 5, OrganizationAdmin) bypass a ruleset here; name people and teams in the pull_request rule's bypass_actors and bypass_teams",
      );
  }
  return actors.length === 0;
}

/** A pull_request rule's parameters as Repo's reviews, and who may skip them. */
function reviewsFrom(
  p: Body,
): Pick<
  Protection.RuleWrite,
  "reviews" | "conversationResolution" | "bypass" | "bypassTeams"
> {
  const n = p["required_approving_review_count"] ?? 0;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 10)
    throw invalid(
      "pull_request.required_approving_review_count must be 0 to 10",
    );
  const ids = p["bypass_actors"] ?? [];
  if (
    !Array.isArray(ids) ||
    ids.some((x) => typeof x !== "number" || !Number.isSafeInteger(x))
  )
    throw invalid("pull_request.bypass_actors must be a list of account ids");
  const teams = p["bypass_teams"] ?? [];
  if (!Array.isArray(teams) || teams.some((x) => typeof x !== "string"))
    throw invalid("pull_request.bypass_teams must be a list of team slugs");
  return {
    reviews: {
      count: n,
      dismissStale: flag(p, "dismiss_stale_reviews_on_push") ?? false,
      lastPush: flag(p, "require_last_push_approval") ?? false,
      codeOwners: flag(p, "require_code_owner_review") ?? false,
    },
    conversationResolution:
      flag(p, "required_review_thread_resolution") ?? false,
    bypass: ids.map(Number),
    bypassTeams: teams.map(String),
  };
}

/**
 * `rules` onto `base`: each type named sets its part; with `whole`, a type not named is off (a
 * ruleset's rules are the whole of it), otherwise it's left as `base` had it.
 */
function rulesOnto(
  base: Protection.RuleWrite,
  rules: readonly Body[],
  whole: boolean,
): Protection.RuleWrite {
  const named = new Map<string, Body>();
  for (const r of rules) {
    const type = r["type"];
    if (typeof type !== "string" || !RULE_TYPES.has(type))
      throw invalid(
        "rules: " +
          (typeof type === "string" ? type : "a rule without a type") +
          " isn't supported here; the rules are " +
          [...RULE_TYPES].join(", "),
      );
    named.set(type, record(r, "parameters") ?? {});
  }
  const has = (t: string): boolean | undefined =>
    named.has(t) ? true : whole ? false : undefined;
  const pr = named.get("pull_request");
  const checks = named.get("required_status_checks");
  const queue = named.get("merge_queue");
  const reviewsPart =
    pr !== undefined
      ? reviewsFrom(pr)
      : whole
        ? {
            reviews: null,
            conversationResolution: false,
            bypass: [],
            bypassTeams: [],
          }
        : {};
  return {
    ...base,
    blockCreations: has("creation") ?? base.blockCreations,
    lock: has("update") ?? base.lock,
    deletions:
      has("deletion") === undefined ? base.deletions : has("deletion") !== true,
    forcePushes:
      has("non_fast_forward") === undefined
        ? base.forcePushes
        : has("non_fast_forward") !== true,
    linearHistory: has("required_linear_history") ?? base.linearHistory,
    ...reviewsPart,
    checks:
      checks !== undefined
        ? checksOf({
            required_status_checks: {
              strict:
                flag(checks, "strict_required_status_checks_policy") ?? false,
              checks: checks["required_status_checks"] ?? [],
            },
          })
        : whole
          ? null
          : base.checks,
    mergeQueue:
      queue !== undefined
        ? queueOf({ merge_queue: queue })
        : whole
          ? null
          : base.mergeQueue,
  };
}

/** What a stored rule writes back as, unchanged. */
const writeOf = (r: Protection.Rule): Protection.RuleWrite => ({
  ...r,
  bypassTeams: r.bypassTeams.map((t) => t.slug),
});

/** Nothing protected: what a rule is before any of a ruleset's rules apply. */
const NOTHING: Protection.RuleWrite = {
  reviews: null,
  checks: null,
  enforceAdmins: true,
  linearHistory: false,
  forcePushes: true,
  deletions: true,
  blockCreations: false,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
};

/** `target` and `enforcement` as kept here: branch or tag rules, always active. */
function targetOf(b: Body, now?: "branch" | "tag"): "branch" | "tag" {
  const enforcement = text(b, "enforcement");
  if (enforcement !== undefined && enforcement !== "active")
    throw invalid(
      "enforcement: only active is supported; delete the ruleset to stop it",
    );
  const t = oneOf(b, "target", ["branch", "tag", "push"] as const);
  if (t === "push") throw invalid("target: push rulesets aren't supported");
  return t ?? now ?? "branch";
}

/** The directory row, and the default branch when a pattern asks for it (one Repo call then). */
function defaultOf(deps: Deps, d: DirectoryRepo): () => Promise<string> {
  return async () => {
    const view = await deps.repo.get({ repoId: d.id });
    if (view.empty)
      throw invalid("~DEFAULT_BRANCH: the repository has no branch yet");
    return view.repo.defaultBranch;
  };
}

/**
 * `POST /repos/:owner/:repo/rulesets {name, target?, enforcement, bypass_actors?, conditions,
 * rules}`: its pattern's rule. A pattern protected already keeps its rule, with this ruleset's
 * rules added. 201 with the ruleset whole.
 */
export async function createRuleset(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  const d = await repoOf(deps, owner, name);
  const target = targetOf(b);
  const pattern = await patternOf(b, target, defaultOf(deps, d));
  const rules = objects(b, "rules") ?? [];
  const { rules: stored } = await readRules(deps.collab, d.id, false);
  const was = stored.find((r) => r.pattern === pattern);
  const base = was === undefined ? NOTHING : writeOf(was.rule);
  const write = rulesOnto(
    {
      ...base,
      enforceAdmins:
        b["bypass_actors"] === undefined && was !== undefined
          ? base.enforceAdmins
          : enforceAdminsOf(b),
    },
    rules,
    was === undefined,
  );
  const v = await putRule(deps.collab, d.id, pattern, write);
  return rulesetShape(deps, d, v, { whole: true, actors: true });
}

/**
 * `PUT /repos/:owner/:repo/rulesets/:id`: what's given replaces that part (`rules` all of them);
 * new conditions move the rule to their pattern. 404 for an id no pattern has.
 */
export async function updateRuleset(
  deps: Deps,
  owner: string,
  name: string,
  id: number,
  b: Body,
) {
  const d = await repoOf(deps, owner, name);
  const { rules: stored } = await readRules(deps.collab, d.id, false);
  const was = ruleById(d.id, stored, id);
  if (was === undefined) throw notFound();
  const target = targetOf(
    b,
    was.pattern.startsWith("refs/tags/") ? "tag" : "branch",
  );
  const pattern =
    b["conditions"] === undefined
      ? was.pattern
      : await patternOf(b, target, defaultOf(deps, d));
  const base = writeOf(was.rule);
  const rules = objects(b, "rules");
  const write = rulesOnto(
    {
      ...base,
      enforceAdmins:
        b["bypass_actors"] === undefined
          ? base.enforceAdmins
          : enforceAdminsOf(b),
    },
    rules ?? [],
    rules !== undefined,
  );
  if (pattern !== was.pattern && stored.some((r) => r.pattern === pattern))
    throw invalid(
      "conditions: " + pattern + " has a ruleset already: change that one",
    );
  // A new pattern moves the rule in the Repo's one write, keeping its number and so its id.
  const v = await putRule(deps.collab, d.id, pattern, {
    ...write,
    ...(pattern === was.pattern ? {} : { from: was.pattern }),
  });
  return rulesetShape(deps, d, v, { whole: true, actors: true });
}

/** `DELETE /repos/:owner/:repo/rulesets/:id`: its pattern unprotected. 404 for an id no pattern has. */
export async function deleteRuleset(
  deps: Deps,
  owner: string,
  name: string,
  id: number,
): Promise<void> {
  const d = await repoOf(deps, owner, name);
  const { rules } = await readRules(deps.collab, d.id, false);
  const v = ruleById(d.id, rules, id);
  if (v === undefined) throw notFound();
  await deleteRule(deps.collab, d.id, v.pattern);
}
