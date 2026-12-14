// The branch protection evaluator (projects/collab branch-protection.md, increment 2): what stands
// between a pull request and its merge, as an ordered list of blockers with a hint each. It runs
// inside the Repo DO on rows it already holds (the rule, verdicts, revisions, CI checks, the
// last mergeability check), so it costs no subrequests. GET /pulls/:n shows it (merge_blockers,
// mergeable_state, viewer.can_merge), and the merge runs it again inside its transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import { legacyVerdictCounts, reviewCheck } from "../repo/decisions";
import { requiredChecksState } from "../ci/store";
import { readMeta } from "../repo/access";
import { ZERO_ID } from "../wire";
import {
  effectiveRule,
  listRules,
  runnerContexts,
  type Rule,
  type StoredRule,
} from "./protection";
import { unresolvedThreads } from "./threads";
import { codeOwnerReview } from "./owners";

export type Blocker = {
  /** The setting that blocks: draft, conflict, lock_branch, required_pull_request_reviews, require_code_owner_reviews, required_conversation_resolution, required_status_checks, required_check_source, strict, require_merger_approval, merge_queue. */
  rule: string;
  /** Short: what the viewer's `reasons` show. */
  reason: string;
  /** What to do about it. */
  hint: string;
  /** pull: blocks everyone (it decides mergeable_state); you: only this caller. */
  scope: "pull" | "you";
};

export type MethodState = {
  /** "unavailable": rebase only, past the engine's REBASE_LIMIT (merge and squash still answer). */
  state: "up-to-date" | "fast-forward" | "clean" | "conflict" | "unavailable";
  reason?: string | undefined;
  conflicts: string[];
};
export type Methods = {
  merge: MethodState;
  squash: MethodState;
  rebase: MethodState;
};

export interface Gate {
  /** The pattern whose rule applies to the base, or null if unprotected. */
  pattern: string | null;
  /** Logins whose approvals count toward the rule. */
  approvals: string[];
  /** Approvals given under delegation: approver → the delegators, in order (githost). */
  delegated: Record<string, string[]>;
  required: number;
  /** Does the rule require the head to contain the base tip? */
  strict: boolean;
  /** Is mergeability known for this head and base tip? (Else conflict/behind aren't claimed.) */
  checked: boolean;
  /** Blockers this caller may skip (bypass list, or an admin when admins aren't enforced). */
  bypassed: Blocker[];
  blockers: Blocker[];
  /** Non-required checks failing at the head (GitHub's `unstable`). */
  failing: string[];
  mergeableState:
    | "draft"
    | "dirty"
    | "blocked"
    | "behind"
    | "unstable"
    | "clean"
    | "unknown";
}

export interface Who {
  name: string | null;
  /** Repository admin (or site admin). */
  admin: boolean;
  /** Set when auto-merge merges as its enabler: one a merge decision turned on must still hold. */
  auto?: boolean | undefined;
  /** Their teams in the owner org, by id (branch protection's bypass teams). Absent: none. */
  teams?: readonly string[] | undefined;
}

// 8 characters, as the web names a commit everywhere around these hints (lib/format.ts short).
const short = (s: string) => s.slice(0, 8);
const branch = (r: string) => r.replace(/^refs\/heads\//, "");

/**
 * The most people who approve or request changes on one pull request (pulls/store.ts submitReview
 * refuses a new one past it), so the gate reads every reviewer's latest verdict, uncapped, in
 * bounded work.
 */
export const MAX_REVIEWERS = 100;

/** The rule for `ref`, from the DO's own tables, or undefined when none applies. */
export function ruleFor(sql: SqlStorage, ref: string): StoredRule | undefined {
  return (
    effectiveRule(listRules(sql, readMeta(sql)?.protected ?? []), ref) ??
    undefined
  );
}

/**
 * Evaluate pull request `n` against its base's rule for `who`, or undefined when there's no such
 * pull request. `tip`: the base's current tip; `methods`: mergeability just computed for (head,
 * tip), else the stored check is used if it is for this head and tip.
 */
export function gate(
  sql: SqlStorage,
  n: number,
  who: Who,
  tip: string | null,
  methods: Methods | null = null,
): Gate | undefined {
  const r = sql
    .exec<{
      author: string;
      state: string;
      head: string;
      target: string;
      revision: number;
      draft: number;
      checked: string | null;
    }>(
      "SELECT author, state, head, target, revision, draft, checked FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  if (r === undefined) return undefined;
  const s = ruleFor(sql, r.target);
  const rule: Rule | null = s?.rule ?? null;
  // The rule's parts, null when the base has no rule or the rule hasn't the part.
  const reviews = rule?.reviews ?? null;
  const checks = rule?.checks ?? null;
  const blockers: Blocker[] = [];
  const add = (b: Blocker) => blockers.push(b);

  if (methods === null && r.checked !== null) {
    // repo.ts Check: methods absent or null when the engine wasn't asked for them.
    const c = JSON.parse(r.checked) as {
      head: string;
      tip: string;
      methods?: Methods | null | undefined;
    };
    if (c.head === r.head && c.tip === (tip ?? ZERO_ID))
      methods = c.methods ?? null;
  }
  const checked = methods !== null || tip === null;

  if (r.draft !== 0)
    add({
      rule: "draft",
      reason: "draft",
      hint: "mark it ready for review first",
      scope: "pull",
    });
  if (rule?.lock === true)
    add({
      rule: "lock_branch",
      reason: "locked",
      hint: `${branch(r.target)} is locked: a maintainer unlocks it in its protection rule`,
      scope: "pull",
    });
  if (methods?.merge.state === "conflict")
    add({
      rule: "conflict",
      reason: "conflict",
      hint: `the author rebases onto ${branch(r.target)} and pushes a new revision (conflicts: ${methods.merge.conflicts.slice(0, 5).join(", ")})`,
      scope: "pull",
    });

  // Approvals that count: each reviewer's latest approve/reject verdict, not dismissed; on the
  // current revision unless stale approvals are kept; never the author's.
  let approvals: string[] = [];
  /** Delegation: an approval's chain of delegators, by approver (the gate's reasons cite it). */
  const delegated: Record<string, string[]> = {};
  /** "kim (delegated by lee → bot2)": how the gate's reasons cite an approval's chain. */
  const via = (by: string, chain: readonly string[]) =>
    `${by} (delegated by ${chain.join(" → ")})`;
  // delegated_by holds the delegators' logins, as submitReview stored them.
  const chainOf = (text: string) => JSON.parse(text) as string[];
  /** Approvals given under delegation that don't count here (the author rule on this base). */
  const refusedDelegated: string[] = [];
  let required = 0;
  if (reviews === null) {
    // No review rule: still show approvals of the current revision given under delegation
    // (≤20 rows, one bounded SELECT: the gate's cost doesn't grow with reviews).
    for (const v of sql.exec<{ by: string; via: string }>(
      "SELECT by, delegated_by AS via FROM verdicts WHERE review = ? AND revision = ? AND state = 'APPROVED' AND delegated_by IS NOT NULL ORDER BY id LIMIT 20",
      n,
      r.revision,
    ))
      delegated[v.by] = chainOf(v.via);
  }
  if (reviews !== null) {
    const rv = reviews;
    required = rv.count;
    const pusher = rv.lastPush
      ? (sql
          .exec<{ by: string }>(
            "SELECT by FROM revisions WHERE review = ? AND revision = ?",
            n,
            r.revision,
          )
          .toArray()[0]?.by ?? r.author)
      : null;
    const latest = sql
      .exec<{
        by: string;
        byKind: string;
        byId: number | null;
        byOwner: string | null;
        byOwnerId: number | null;
        byChain: string | null;
        state: string;
        revision: number;
        via: string | null;
      }>(
        `SELECT v.by, v.by_kind AS byKind, v.by_id AS byId, v.by_owner AS byOwner, v.by_owner_id AS byOwnerId, v.by_chain AS byChain, v.state, v.revision, v.delegated_by AS via FROM verdicts v
         WHERE v.review = ? AND v.verdict IN ('approve', 'reject')
           AND v.id = (SELECT MAX(id) FROM verdicts w WHERE w.review = v.review AND w.by = v.by AND w.verdict IN ('approve', 'reject'))`,
        n,
      )
      .toArray();
    approvals = latest
      .filter(
        (v) =>
          v.state === "APPROVED" &&
          v.by !== r.author &&
          // The author rule by canDecide (the author and the author's own Bots never count).
          // ≤ MAX_REVIEWERS verdicts, each a few indexed single-row reads in this DO: no subrequests.
          (v.byId === null
            ? legacyVerdictCounts(
                { login: v.by, kind: v.byKind, owner: v.byOwner },
                { login: r.author },
              )
            : reviewCheck(sql, n, {
                id: v.byId,
                login: v.by,
                type: v.byKind === "agent" ? "Bot" : "User",
                owner: v.byOwner,
                ownerId: v.byOwnerId,
                ...(v.byChain !== null
                  ? { chainIds: JSON.parse(v.byChain) as number[] }
                  : {}),
                role: "write",
              }).ok) &&
          (!rv.dismissStale || v.revision === r.revision) &&
          (pusher === null || v.by !== pusher),
      )
      .map((v) => v.by)
      .sort();
    for (const v of latest)
      if (v.via !== null && approvals.includes(v.by))
        delegated[v.by] = chainOf(v.via);
      else if (
        v.via !== null &&
        v.state === "APPROVED" &&
        (!rv.dismissStale || v.revision === r.revision)
      )
        refusedDelegated.push(via(v.by, chainOf(v.via)));
    const changes = latest
      .filter((v) => v.state === "CHANGES_REQUESTED")
      .map((v) => v.by);
    if (changes.length > 0)
      add({
        rule: "required_pull_request_reviews",
        reason: "changes requested",
        hint: `${changes.join(", ")} requested changes: push a fix and ask them to review again (or a maintainer dismisses the review)`,
        scope: "pull",
      });
    if (approvals.length < required) {
      const more = required - approvals.length;
      add({
        rule: "required_pull_request_reviews",
        reason: "approval required",
        hint: `${branch(r.target)} is protected: it needs ${more} more approving review${more === 1 ? "" : "s"} of head ${short(r.head)} from someone with write access${pusher !== null ? ` other than ${pusher}, who pushed it` : ""}${
          Object.keys(delegated).length > 0
            ? `; counted: ${Object.entries(delegated)
                .map(([b, c]) => via(b, c))
                .join(", ")}`
            : ""
        }${refusedDelegated.length > 0 ? `; not counted on ${branch(r.target)}: ${refusedDelegated.join(", ")}, the author's side (delegation never approves a change for its author here)` : ""}`,
        scope: "pull",
      });
    }
    // Code owners (pulls/owners.ts): every owner set the change touches needs one approving owner.
    if (rv.codeOwners) {
      const o = codeOwnerReview(sql, n, approvals);
      if (!o.known)
        add({
          rule: "require_code_owner_reviews",
          reason: "code owners pending",
          hint: `code owners for head ${short(r.head)} aren't known yet: they're worked out with mergeability (open the pull request, or merge again)`,
          scope: "pull",
        });
      else if (o.error !== undefined)
        add({
          rule: "require_code_owner_reviews",
          reason: "code owners unreadable",
          hint: `${o.error.file ?? "CODEOWNERS"} can't be read (${o.error.message}), so no code owner can approve: bring it under 3 MB on ${branch(r.target)}, or someone on the rule's bypass list merges`,
          scope: "pull",
        });
      else if (o.truncated)
        add({
          rule: "require_code_owner_reviews",
          reason: "too many code-owner sets",
          hint: "the change touches more code-owner sets than githost checks (over 50, or too large to match): split it, or someone on the rule's bypass list merges",
          scope: "pull",
        });
      else if (o.needed.length > 0)
        add({
          rule: "require_code_owner_reviews",
          reason: "code owner review required",
          hint: `approval needed from ${o.needed
            .slice(0, 5)
            .map((set) => set.map((x) => `@${x}`).join(" or "))
            .join(
              "; ",
            )}${o.needed.length > 5 ? ` and ${o.needed.length - 5} more owner sets` : ""}`,
          scope: "pull",
        });
    }
  }

  // Every review conversation resolved (GitHub counts all revisions', outdated ones too).
  if (rule?.conversationResolution === true) {
    const k = unresolvedThreads(sql, n);
    if (k > 0)
      add({
        rule: "required_conversation_resolution",
        reason: "conversations unresolved",
        hint: `${k} review conversation${k === 1 ? " is" : "s are"} unresolved: resolve ${k === 1 ? "it" : "them"} (PUT /pulls/${n}/threads/:id/resolution) once answered`,
        scope: "pull",
      });
  }

  if (checks !== null && checks.contexts.length > 0) {
    const c = requiredChecksState(
      sql,
      r.head,
      checks.contexts,
      runnerContexts(checks),
    );
    if (c.failing.length > 0)
      add({
        rule: "required_status_checks",
        reason: "checks failing",
        hint: `required checks failed at ${short(r.head)}: ${c.failing.join(", ")}; fix and push`,
        scope: "pull",
      });
    else if (c.missing.length > 0 || c.pending.length > 0) {
      const waiting = [...c.missing, ...c.pending];
      add({
        rule: "required_status_checks",
        reason: "checks pending",
        hint: `waiting for required checks at ${short(r.head)}: ${waiting.join(", ")}`,
        scope: "pull",
      });
    }
    // The rule wants githost's runner (app_id 15368) and only a report of the context exists:
    // someone posted it through the API. It's shown, and it doesn't count.
    if (c.failing.length === 0 && c.reported.length > 0) {
      const rep = c.checks.filter((x) => x.state === "reported");
      const names = rep.map((x) => x.context).join(", ");
      const who = [...new Set(rep.map((x) => x.reported_by!.login))].join(", ");
      add({
        rule: "required_check_source",
        reason: "reported, not run by githost",
        hint: `${names} must be run by githost at ${short(r.head)}: ${who} reported it; a reported result doesn't count for ${rep.length === 1 ? "this check" : "these checks"}. Push, and the workflow runs it`,
        scope: "pull",
      });
    }
  }
  // Strict: the head must contain the base's tip (its merge would be a fast-forward).
  const behind =
    tip !== null &&
    methods !== null &&
    methods.merge.state !== "fast-forward" &&
    methods.merge.state !== "up-to-date";
  if (checks?.strict === true && behind)
    add({
      rule: "strict",
      reason: "behind",
      hint: `the head is behind ${branch(r.target)}: merge or rebase ${branch(r.target)} into it and push, so checks run on what will land`,
      scope: "pull",
    });

  // This caller: whoever merges must have approved (githost's rule), so never the author.
  if (
    reviews?.mergerApproval === true &&
    who.name !== null &&
    !approvals.includes(who.name)
  )
    add(
      who.name === r.author
        ? {
            rule: "require_merger_approval",
            reason: "author",
            hint: "on a protected branch an approver merges, never the author",
            scope: "you",
          }
        : {
            rule: "require_merger_approval",
            reason: "approval required",
            hint: "approve the current head yourself, then merge",
            scope: "you",
          },
    );

  // A merge queue on the base: it merges, not this caller (pulls/queue.ts). Scope `you`, so
  // mergeable_state stays what the rest says (gh reads CLEAN and enqueues); admins skip it
  // unless admins are enforced, as GitHub's --admin does.
  if (rule !== null && rule.mergeQueue !== null)
    add({
      rule: "merge_queue",
      reason: "merge queue required",
      hint: `${branch(r.target)} merges through its merge queue: add the pull request to it (gh pr merge --auto, or PUT /pulls/${n}/queue)`,
      scope: "you",
    });

  // Bypass: listed actors skip the review requirements; admins skip everything unless enforced.
  const adminSkips = who.admin && rule !== null && !rule.enforceAdmins;
  const listed =
    who.name !== null &&
    rule !== null &&
    (rule.bypass.includes(who.name) ||
      rule.bypassTeams.some((t) => who.teams?.includes(String(t.id)) === true));
  const skippable = (b: Blocker) =>
    b.rule !== "draft" &&
    b.rule !== "conflict" &&
    b.rule !== "lock_branch" &&
    (adminSkips ||
      (listed &&
        (b.rule === "required_pull_request_reviews" ||
          b.rule === "require_code_owner_reviews" ||
          b.rule === "require_merger_approval")));
  const bypassed = blockers.filter(skippable);

  // GitHub's unstable: checks that aren't required are failing at the head.
  const required_ = new Set(checks?.contexts ?? []);
  const failing = failingChecks(sql, r.head).filter((x) => !required_.has(x));

  const pull = blockers.filter((b) => b.scope === "pull");
  const mergeableState: Gate["mergeableState"] =
    r.draft !== 0
      ? "draft"
      : pull.some((b) => b.rule === "conflict")
        ? "dirty"
        : pull.some((b) => b.rule !== "strict")
          ? "blocked"
          : pull.length > 0
            ? "behind"
            : !checked
              ? "unknown"
              : failing.length > 0
                ? "unstable"
                : "clean";
  return {
    pattern: s?.pattern ?? null,
    approvals,
    delegated,
    required,
    strict: checks?.strict === true,
    checked,
    bypassed,
    blockers: blockers.filter((b) => !skippable(b)),
    failing,
    mergeableState,
  };
}

/** Contexts with a failed latest check run or status at `sha` (bounded). */
function failingChecks(sql: SqlStorage, sha: string): string[] {
  let names: string[];
  try {
    names = sql
      .exec<{ name: string }>(
        "SELECT DISTINCT name FROM ci_checks WHERE head_sha = ? UNION SELECT DISTINCT context FROM ci_statuses WHERE sha = ? LIMIT 50",
        sha,
        sha,
      )
      .toArray()
      .map((x) => x.name);
  } catch {
    return []; // no CI tables yet
  }
  return names.length > 0 ? requiredChecksState(sql, sha, names).failing : [];
}
