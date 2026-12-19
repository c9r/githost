// GitHub's branch protection JSON (docs/api/repositories.md "Branch protection"), from Repo's rule
// (apps/repo's Protection.Val) and the names a front resolved for it. Our additions are extra
// fields only: the merge queue (a ruleset's parameters, in GitHub), and
// the pattern as Repo normalized it.
import { repoApiUrl, type Shaping } from "./people.ts";
import { simpleUser } from "./users.ts";

/** Repo's merge queue configuration, its seven parameters. */
export interface QueueConfigFacts {
  readonly timeout: number;
  readonly grouping: "ALLGREEN" | "HEADGREEN";
  readonly maxBuild: number;
  readonly maxMerge: number;
  readonly minMerge: number;
  readonly minWait: number;
  readonly method: "MERGE" | "SQUASH" | "REBASE";
}

/** The parts of Repo's Protection.Val the shape reads. */
export interface ProtectionFacts {
  /** Normalized: `refs/heads/main`. */
  readonly pattern: string;
  readonly rule: {
    readonly reviews: {
      readonly count: number;
      readonly dismissStale: boolean;
      readonly lastPush: boolean;
      readonly codeOwners: boolean;
    } | null;
    readonly checks: {
      readonly strict: boolean;
      readonly contexts: readonly string[];
      readonly runner: readonly string[];
    } | null;
    readonly enforceAdmins: boolean;
    readonly linearHistory: boolean;
    readonly forcePushes: boolean;
    readonly deletions: boolean;
    readonly blockCreations: boolean;
    readonly lock: boolean;
    readonly conversationResolution: boolean;
    readonly bypass: readonly number[];
    readonly bypassTeams: readonly {
      readonly id: number;
      readonly slug: string;
    }[];
    readonly mergeQueue: QueueConfigFacts | null;
  };
}

/** The app id a required check produced by githost's runner carries (GitHub Actions'). */
const RUNNER_APP_ID = 15368;

/** A pattern's branch name, as GitHub's URLs name it. */
const branchOf = (pattern: string): string =>
  pattern.startsWith("refs/heads/") ? pattern.slice(11) : pattern;

const enabled = (on: boolean) => ({ enabled: on });

/**
 * GitHub's branch protection. `branch`: the branch it was asked for, which its URLs name, as
 * GitHub's do (a pattern's rule read through `release/1.0` is `…/branches/release%2F1.0/protection`);
 * left out, the rule's own pattern.
 */
export function protectionShape(
  s: Shaping,
  p: ProtectionFacts,
  branch?: string,
) {
  const url =
    repoApiUrl(s.origin, s.repo) +
    "/branches/" +
    encodeURIComponent(branch ?? branchOf(p.pattern)) +
    "/protection";
  const r = p.rule;
  return {
    url,
    ...(r.checks === null
      ? {}
      : {
          required_status_checks: {
            url: url + "/required_status_checks",
            strict: r.checks.strict,
            contexts: r.checks.contexts,
            contexts_url: url + "/required_status_checks/contexts",
            checks: r.checks.contexts.map((context) => ({
              context,
              app_id:
                r.checks?.runner.includes(context) === true
                  ? RUNNER_APP_ID
                  : null,
            })),
          },
        }),
    ...(r.reviews === null
      ? {}
      : {
          required_pull_request_reviews: {
            url: url + "/required_pull_request_reviews",
            dismiss_stale_reviews: r.reviews.dismissStale,
            require_code_owner_reviews: r.reviews.codeOwners,
            required_approving_review_count: r.reviews.count,
            require_last_push_approval: r.reviews.lastPush,
            bypass_pull_request_allowances: {
              users: r.bypass.map((id) => simpleUser(s.origin, s.people(id))),
              teams: r.bypassTeams.map((t) => ({ id: t.id, slug: t.slug })),
              apps: [],
            },
          },
        }),
    enforce_admins: { url: url + "/enforce_admins", enabled: r.enforceAdmins },
    required_signatures: {
      url: url + "/required_signatures",
      enabled: false,
    },
    required_linear_history: enabled(r.linearHistory),
    allow_force_pushes: enabled(r.forcePushes),
    allow_deletions: enabled(r.deletions),
    block_creations: enabled(r.blockCreations),
    required_conversation_resolution: enabled(r.conversationResolution),
    lock_branch: enabled(r.lock),
    allow_fork_syncing: enabled(false),
    // Ours: the branch's merge queue, with a ruleset's merge_queue parameter names, or null.
    merge_queue:
      r.mergeQueue === null
        ? null
        : {
            check_response_timeout_minutes: r.mergeQueue.timeout,
            grouping_strategy: r.mergeQueue.grouping,
            max_entries_to_build: r.mergeQueue.maxBuild,
            max_entries_to_merge: r.mergeQueue.maxMerge,
            min_entries_to_merge: r.mergeQueue.minMerge,
            min_entries_to_merge_wait_minutes: r.mergeQueue.minWait,
            merge_method: r.mergeQueue.method,
          },
    // Ours: the pattern as stored.
    pattern: p.pattern,
  };
}
