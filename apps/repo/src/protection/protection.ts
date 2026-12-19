// Branch protection's rules table (docs/api/repositories.md "Branch protection"): GitHub's classic
// rule, held per ref pattern in the Repo DO. Ported from the gateway's pulls/protection.ts, whose
// types these are, with people and teams by id: `bypass` names accounts, never logins. Reading a rule
// at merge time (reviews, checks, the queue) is collab's merge aspect; can() reads the summary.
import type * as Repo from "../repo/repo.ts";

/** At most this many rules per repository. */
const MAX_RULES = 100;
/** At most this many required checks in a rule. */
const MAX_CHECKS = 50;
/** At most this many accounts, and as many teams, who may skip a rule's pull request requirement. */
const MAX_BYPASS = 100;

interface ProtectionReviews {
  /** Approvals of the current head needed to merge (0–6). */
  readonly count: number;
  /** A new head dismisses approvals of the old one. */
  readonly dismissStale: boolean;
  /** The last push must be approved by someone other than its pusher. */
  readonly lastPush: boolean;
  readonly codeOwners: boolean;
}

interface ProtectionRequiredChecks {
  readonly strict: boolean;
  /** Every required context, from `contexts` and `checks`. */
  readonly contexts: readonly string[];
  /** The contexts githost's runner must produce (app_id 15368); the rest accept any source. */
  readonly runner: readonly string[];
}

/** GitHub's ruleset rule `merge_queue`, its seven parameters (docs/api/pulls.md "Merge queue"). */
interface ProtectionQueueConfig {
  /** check_response_timeout_minutes (1–360). */
  readonly timeout: number;
  readonly grouping: "ALLGREEN" | "HEADGREEN";
  readonly maxBuild: number;
  readonly maxMerge: number;
  readonly minMerge: number;
  /** min_entries_to_merge_wait_minutes (0–360). */
  readonly minWait: number;
  readonly method: "MERGE" | "SQUASH" | "REBASE";
}

/** A team of the owner org that may skip the pull request requirement: by id (never reused), slug as named. */
interface ProtectionBypassTeam {
  readonly id: number;
  readonly slug: string;
}

interface ProtectionRule {
  readonly reviews: ProtectionReviews | null;
  readonly checks: ProtectionRequiredChecks | null;
  readonly enforceAdmins: boolean;
  readonly linearHistory: boolean;
  readonly forcePushes: boolean;
  readonly deletions: boolean;
  /** Nobody held to the rule creates a ref it matches (block_creations, a ruleset's `creation`). */
  readonly blockCreations: boolean;
  readonly lock: boolean;
  readonly conversationResolution: boolean;
  /** Accounts that may skip the pull request requirement (bypass_pull_request_allowances.users). */
  readonly bypass: readonly Repo.AccountId[];
  readonly bypassTeams: readonly ProtectionBypassTeam[];
  /** Merges into the branch go through its merge queue, or null. */
  readonly mergeQueue: ProtectionQueueConfig | null;
}

interface ProtectionRef {
  /** Normalized: `refs/heads/main`, `refs/tags/v*`. */
  readonly pattern: string;
}

/** `GET /rules`: every rule, as any reader sees them, and whether this caller may change them. */
interface ProtectionRules {
  readonly rules: readonly ProtectionVal[];
  readonly actors: boolean;
}

interface ProtectionVal extends ProtectionRef {
  /** Its number in this repository, 1, 2, … never used again: its ruleset id with the repository's. */
  readonly number: number;
  readonly rule: ProtectionRule;
  /** True for a protected pattern no one has configured: the migrated rule. */
  readonly migrated: boolean;
  readonly updatedBy: Repo.AccountId | null;
  readonly updatedAt: Repo.Millis | null;
}

/**
 * PUT /protection/:pattern's body: a rule, with its bypass teams by slug. Repo resolves each slug to
 * the owner org's team id (one Tenant call), so a stored rule names teams by id and a renamed team
 * keeps its place.
 */
interface ProtectionRuleWrite {
  readonly reviews: ProtectionReviews | null;
  readonly checks: ProtectionRequiredChecks | null;
  readonly enforceAdmins: boolean;
  readonly linearHistory: boolean;
  readonly forcePushes: boolean;
  readonly deletions: boolean;
  /** Absent: as the pattern's rule has it, off for a new one. */
  readonly blockCreations?: boolean | undefined;
  readonly lock: boolean;
  readonly conversationResolution: boolean;
  readonly bypass: readonly Repo.AccountId[];
  readonly bypassTeams: readonly string[];
  readonly mergeQueue: ProtectionQueueConfig | null;
  /**
   * The protected pattern this rule was until now, when the write moves it to another (GitHub's
   * ruleset update of its conditions): it keeps its number, so its ruleset id stays.
   */
  readonly from?: string | undefined;
}

/** What can() and the push path need of a rule. */
interface ProtectionSummary extends ProtectionRef {
  /** Changes go through a pull request (direct pushes refused, except for `bypass`). */
  readonly pr: boolean;
  readonly bypass: readonly Repo.AccountId[];
  readonly bypassTeams: readonly number[];
  /** Off: repository admins bypass too. */
  readonly enforceAdmins: boolean;
  /** Nothing changes the ref. */
  readonly lock: boolean;
  readonly deletions: boolean;
  /** Creating the ref is refused, except for a bypass. */
  readonly blockCreations: boolean;
  /** can()'s `force`: off, only a bypass may replace a tip with one that doesn't contain it. */
  readonly forcePushes: boolean;
  readonly linearHistory: boolean;
  /** The branch has a merge queue: its refs/heads/gh-readonly-queue/<branch>/* are the queue's alone. */
  readonly queue: boolean;
}

/** The migrated rule: a pull request, one approval of the current head, stale approvals dismissed. */
const MIGRATED: ProtectionRule = {
  reviews: {
    count: 1,
    dismissStale: true,
    lastPush: false,
    codeOwners: false,
  },
  checks: null,
  enforceAdmins: true,
  linearHistory: false,
  forcePushes: false,
  deletions: false,
  blockCreations: true,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
};

function protectionSummary(v: ProtectionVal): ProtectionSummary {
  const r = v.rule;
  return {
    pattern: v.pattern,
    pr: r.reviews !== null,
    bypass: r.bypass,
    bypassTeams: r.bypassTeams.map((t) => t.id),
    enforceAdmins: r.enforceAdmins,
    lock: r.lock,
    deletions: r.deletions,
    blockCreations: r.blockCreations,
    forcePushes: r.forcePushes,
    linearHistory: r.linearHistory,
    queue: r.mergeQueue !== null,
  };
}

export type {
  ProtectionRef as Ref,
  ProtectionVal as Val,
  ProtectionRules as Rules,
  ProtectionRule as Rule,
  ProtectionRuleWrite as RuleWrite,
  ProtectionReviews as Reviews,
  ProtectionRequiredChecks as RequiredChecks,
  ProtectionQueueConfig as QueueConfig,
  ProtectionBypassTeam as BypassTeam,
  ProtectionSummary as Summary,
};
export {
  MAX_RULES,
  MAX_CHECKS,
  MAX_BYPASS,
  MIGRATED,
  protectionSummary as summary,
};
