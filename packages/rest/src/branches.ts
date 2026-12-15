// Branches and the rules on them, as GitHub's REST answers them: the branch list and one branch
// (each with whether a protection rule covers it), the rules that apply to a branch, and the
// repository's rulesets. Each classic protection rule here is one GitHub ruleset, always active,
// on its pattern (main's pulls/protection.ts rulesetJson): its id a stable hash of the pattern, so
// it survives edits and a pattern protected again is the same ruleset.
//
// Every function: the directory's repoByName (1) and one Repo call (1). The Repo decides who reads
// (contents:read) and, for one ruleset, whether its bypass_actors show (settings:write).

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import { mostSpecific } from "@githost/repo/patterns";
import type * as Protection from "@githost/repo/protection";
import { readRules } from "@githost/repo/protection-client";
import type * as Refs from "@githost/repo/refs";
import { getBranch as branchOf, listBranches } from "@githost/repo/refs-client";
import type { Deps } from "./deps.ts";
import { notFound } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listBranches: 2,
  getBranch: 2,
  branchRules: 2,
  listRulesets: 2,
  getRuleset: 2,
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

/** A pattern's ruleset id: FNV-1a of the normalized pattern, 31 bits, never 0 (main's rulesetId). */
export function rulesetId(pattern: string): number {
  let h = 0x811c9dc5;
  for (const ch of pattern) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const id = h & 0x7fffffff;
  return id === 0 ? 1 : id;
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
  const id = rulesetId(v.pattern);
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
    ruleset_id: rulesetId(v.pattern),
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
  const v = rules.find((r) => rulesetId(r.pattern) === id);
  if (v === undefined) throw notFound();
  return rulesetShape(deps, d, v, { whole: true, actors });
}
