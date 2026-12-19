// The gate: what stands between a pull request and its merge, as an ordered list of blockers with
// a hint each. A pure function of rows the Domain already holds (the base's rule, the pull, each
// reviewer's latest verdict, the head's check states, unresolved threads, the stored mergeability
// check), so it costs no subrequests and runs as a dry run on every page read, and again inside
// MergePath's transaction before the ref moves. Ported from the gateway's pulls/gate.ts.
//
// Not yet ported: approvals given under delegation (the decisions aspect's), which waits on its
// aspect. The required check source (a context githost's runner must produce) is read by
// CiSql.checkStates: a report of such a context is "reported", and blocks as required_check_source.
import type * as Protection from "../protection/protection.ts";
import type * as Repo from "../repo/repo.ts";
import { isAgentId } from "@githost/directory/read";
import * as Reach from "../tenant/reach/reach.ts";
import type * as Merge from "./merge.ts";

/** A reviewer's latest verdict, as PullsSql.selectVerdicts reads it: only one given with write access. */
interface Verdict {
  readonly authorId: Repo.AccountId;
  readonly authorOwnerId: Repo.AccountId | null;
  /** The reviewer's agent chain: an agent whose chain holds the author is the author's side. */
  readonly authorChain: readonly Repo.AccountId[];
  /** Whom a required review counts the reviewer as; null, itself (Reach.RoleAnswer.countsAs). */
  readonly countsAs: Reach.CountsAs | null;
  readonly state: string;
  readonly revision: number;
  readonly teams: readonly number[];
}

/** Everything the gate decides from. */
/** The reviewers' latest verdicts, and whether there were more than the gate weighs. */
interface GateVerdicts {
  readonly verdicts: readonly Verdict[];
  /** Past PullsSql.MAX_VERDICTS reviewers: the gate blocks rather than weigh part of them. */
  readonly verdictsCut: boolean;
}

interface GateInput extends GateVerdicts {
  /** The commit the head stands for (Merge.Gate.code); absent, itself. */
  readonly code?: Merge.Gate["code"] | undefined;
  /** The base gained only issues and comments since the commit the head shares with it. */
  readonly hasTipCode?: boolean | undefined;
  readonly number: number;
  /** The rule's pattern and rule for the base, or null when it's unprotected. */
  readonly protection: {
    readonly pattern: string;
    readonly rule: Protection.Rule;
  } | null;
  readonly pull: {
    readonly author: Repo.AccountId;
    /** Whom a required review counts the author as; null, itself. */
    readonly authorCountsAs: Reach.CountsAs | null;
    /**
     * Opened by a CI job: the people its run acts for (CiRunsSql.selectPeople). The pull request
     * counts as each of theirs too, so none of them approves it. [] for any other author.
     */
    readonly runPeople: readonly Repo.AccountId[];
    readonly baseRef: string;
    readonly head: Repo.Oid;
    readonly revision: number;
    readonly draft: boolean;
  };
  /** The base's current tip, or null when the base branch doesn't exist. */
  readonly tip: Repo.Oid | null;
  /**
   * Who pushed the current revision, if recorded: an account, or a CI job (no account) with the
   * people its run acts for, who each count as its last pusher.
   */
  readonly pusher: {
    readonly accountId: Repo.AccountId | null;
    readonly countsAs: Reach.CountsAs | null;
    readonly runPeople: readonly Repo.AccountId[];
  } | null;
  readonly checks: readonly Merge.CheckState[];
  readonly unresolvedThreads: number;
  /** The stored check, used only while it's for this head and tip. */
  readonly check: Merge.Check | undefined;
  readonly who: Merge.Who;
}

/** How many owner sets a hint names before "and N more". */
const HINT_SETS = 5;

const short = (oid: string): string => oid.slice(0, 8);
const branch = (ref: string): string => ref.replace(/^refs\/heads\//, "");
const plural = (n: number, one: string, many: string): string =>
  n === 1 ? one : many;

/** The blockers no bypass skips: what makes the merge itself impossible. */
const UNSKIPPABLE: ReadonlySet<Merge.BlockerRule> = new Set([
  "draft",
  "unknown",
  "conflict",
  "lock_branch",
]);

/** What a listed bypasser (by account or team) skips: the review requirements. */
const REVIEW_RULES: ReadonlySet<Merge.BlockerRule> = new Set([
  "required_pull_request_reviews",
  "require_code_owner_reviews",
]);

/**
 * Required contexts by state at the head: failed, still pending or never reported, or reported by
 * someone where the rule wants githost's runner (named with who reported it, when known).
 */
function requiredChecks(
  required: readonly string[],
  checks: readonly Merge.CheckState[],
): { failing: string[]; waiting: string[]; reported: string[] } {
  const failing: string[] = [];
  const waiting: string[] = [];
  const reported: string[] = [];
  for (const context of required) {
    const found = checks.find((c) => c.context === context);
    if (found === undefined || found.state === "pending") waiting.push(context);
    else if (found.state === "failure") failing.push(context);
    else if (found.state === "reported")
      reported.push(
        found.reportedBy === null || found.reportedBy === undefined
          ? context
          : `${context} (reported by ${found.reportedBy})`,
      );
  }
  return { failing, waiting, reported };
}

/** Owner sets that no counted approval meets: an account in the set, or a team the approver was in. */
function ownersNeeded(
  owners: Merge.Owners,
  approvals: readonly Verdict[],
): Merge.OwnerSet[] {
  return owners.sets.filter(
    (set) =>
      !approvals.some(
        (v) =>
          set.accounts.includes(v.authorId) ||
          v.teams.some((t) => set.teams.includes(t)),
      ),
  );
}

/** Whom a code-owner line needs approval from, by the names CODEOWNERS gives, and what for. */
/** A set's owners as CODEOWNERS writes them, `@login` or `@org/team` (the engine drops the `@`). */
function ownersHint(set: Merge.OwnerSet): string {
  return set.names.length === 0
    ? `an owner of ${set.pattern}`
    : `${set.names
        .map((n) => (n.startsWith("@") || n.includes("@") ? n : "@" + n))
        .join(" or ")} (for ${set.pattern})`;
}

/**
 * Why approvals given weren't enough, naming whom they counted as: the author, the last pusher, or
 * one another. `sides` are the fresh approvals' that counted for nothing more, by their account.
 */
function countedHint(
  sides: ReadonlyMap<Repo.AccountId, { readonly login: string; n: number }>,
  authors: ReadonlySet<Repo.AccountId>,
  pushers: ReadonlySet<Repo.AccountId>,
): string {
  const why = [...sides].slice(0, HINT_SETS).map(([id, { login, n }]) => {
    const approvals = `${String(n)} ${plural(n, "approval counts", "approvals count")} as ${login}'s`;
    return authors.has(id)
      ? `${approvals}, and so does the pull request`
      : pushers.has(id)
        ? `${approvals}, and so does its last push`
        : `${approvals}, so as one`;
  });
  return why.length === 0
    ? ""
    : `. ${why.join("; ")}: an agent given a role of its own here counts as itself`;
}

function evaluate(input: GateInput): Merge.Gate {
  const { pull, who } = input;
  const rule = input.protection?.rule ?? null;
  const reviews = rule?.reviews ?? null;
  const checks = rule?.checks ?? null;
  const base = branch(pull.baseRef);
  const blockers: Merge.Blocker[] = [];
  const add = (b: Merge.Blocker): void => {
    blockers.push(b);
  };

  const check =
    input.check !== undefined &&
    input.check.head === pull.head &&
    input.check.tip === input.tip
      ? input.check
      : undefined;
  const methods = check?.methods ?? null;
  // Checked only when the engine answered for this head and tip and the merge method itself was
  // computed: a refusal, a method the engine left out, or a missing base reads as unknown, and
  // blocks (never as clean).
  const checked =
    input.tip !== null &&
    methods !== null &&
    methods.merge.state !== "unavailable";

  if (pull.draft)
    add({
      rule: "draft",
      reason: "draft",
      hint: "mark it ready for review first",
      scope: "pull",
    });
  if (!checked)
    add({
      rule: "unknown",
      reason: input.tip === null ? "no base branch" : "checking mergeability",
      hint:
        input.tip === null
          ? `${base} doesn't exist: push it, or change the pull request's base`
          : methods?.merge.state === "unavailable" &&
              methods.merge.reason !== null
            ? `githost can't work out whether this merges: ${methods.merge.reason}`
            : `githost is working out whether head ${short(pull.head)} merges cleanly into ${base}`,
      scope: "pull",
    });
  if (rule?.lock === true)
    add({
      rule: "lock_branch",
      reason: "locked",
      hint: `${base} is locked: a maintainer unlocks it in its protection rule`,
      scope: "pull",
    });
  if (methods?.merge.state === "conflict")
    add({
      rule: "conflict",
      reason: "conflict",
      hint: `the author rebases onto ${base} and pushes a new revision (conflicts: ${methods.merge.conflicts.slice(0, 5).join(", ")})`,
      scope: "pull",
    });

  // Approvals that count: each reviewer's latest verdict, given with write access (selectVerdicts
  // leaves out the rest, change requests too) that they have still (who.reviewers), an approval not
  // dismissed; at the current
  // revision when stale approvals are dismissed; never the author's, nor an agent the author owns or
  // whose chain holds the author (however the review was delegated to it); never the last pusher's
  // when the rule asks for an approval of the last push. An agent an agent made that nobody gave a
  // role counts as the agent above it that was given one (countsAs): so the author, the pusher and
  // each approver are compared as whom they count as, and those who count as one approve once. Given
  // a role of its own, an agent may approve what an agent above it wrote. What a CI job opened or
  // pushed counts as each person its run acts for (who pushed or dispatched it, set its schedule, or
  // ran it again): none of them is the someone else a required review asks for.
  const sideOf = (v: Verdict): Repo.AccountId =>
    Reach.countedAs(v.authorId, v.countsAs);
  const author = Reach.countedAs(pull.author, pull.authorCountsAs);
  const authors = new Set([author, ...pull.runPeople]);
  const pushers = new Set<Repo.AccountId>();
  if (reviews?.lastPush === true && input.pusher !== null) {
    const { accountId, countsAs, runPeople } = input.pusher;
    // The author's own push is the author's side, whatever role it was given since it opened this.
    if (accountId !== null)
      pushers.add(
        accountId === pull.author
          ? author
          : Reach.countedAs(accountId, countsAs),
      );
    for (const id of runPeople) pushers.add(id);
  }
  const lastPushed = reviews?.lastPush === true && input.pusher !== null;
  const theirs = (v: Verdict, id: Repo.AccountId): boolean =>
    v.authorId === id ||
    v.authorOwnerId === id ||
    (!isAgentId(id) && v.authorChain.includes(id));
  const current = input.verdicts.filter(
    (v) =>
      v.state === "APPROVED" &&
      who.reviewers?.get(v.authorId) === true &&
      (reviews?.dismissStale !== true || v.revision === pull.revision),
  );
  // An agent acting for the author (or for whom a run that opened it acts) may approve, and the
  // review is theirs; it never counts, and the hint says so.
  const actingFor = (v: Verdict): boolean =>
    theirs(v, pull.author) || pull.runPeople.some((id) => theirs(v, id));
  const fresh = current.filter((v) => !actingFor(v));
  // The hint's clause names only the author's agents: the run's people are named before it.
  const forAuthor = current.filter((v) => theirs(v, pull.author)).length;
  // Theirs stopped counting when their access here did.
  const left = input.verdicts.filter(
    (v) => v.state === "APPROVED" && who.reviewers?.get(v.authorId) === false,
  ).length;
  const counted = fresh.filter((v) => {
    const side = sideOf(v);
    return !authors.has(side) && !pushers.has(side);
  });
  const approvals = [
    ...new Map(counted.map((v) => [sideOf(v), v.authorId])).values(),
  ].sort((a, b) => a - b);
  const sides = new Map<Repo.AccountId, { login: string; n: number }>();
  for (const v of fresh) {
    const side = sideOf(v);
    const login =
      v.countsAs?.login ??
      (side === author ? pull.authorCountsAs?.login : undefined) ??
      (pushers.has(side) ? input.pusher?.countsAs?.login : undefined);
    const held = sides.get(side);
    if (held !== undefined)
      sides.set(side, { login: login ?? held.login, n: held.n + 1 });
    else sides.set(side, { login: login ?? "", n: 1 });
  }
  for (const [side, { login, n }] of sides)
    if (login === "" || (!authors.has(side) && !pushers.has(side) && n < 2))
      sides.delete(side);
  const required = reviews?.count ?? 0;
  if (reviews !== null) {
    if (input.verdictsCut)
      add({
        rule: "required_pull_request_reviews",
        reason: "too many reviews",
        hint: "more reviewers have reviewed this pull request than the gate weighs: someone on the rule's bypass list merges",
        scope: "pull",
      });
    if (who.reviewers === null)
      add({
        rule: "unknown",
        reason: "checking reviewers",
        hint: "githost can't check right now that the reviewers still have write access: try again in a moment",
        scope: "pull",
      });
    // One whose giver can't write here any more holds nothing back; one not asked about still does.
    const changes = input.verdicts.filter(
      (v) =>
        v.state === "CHANGES_REQUESTED" &&
        who.reviewers?.get(v.authorId) !== false,
    ).length;
    if (changes > 0)
      add({
        rule: "required_pull_request_reviews",
        reason: "changes requested",
        hint: `${String(changes)} ${plural(changes, "reviewer", "reviewers")} requested changes: push a fix and ask them to review again (or a maintainer dismisses the review)`,
        scope: "pull",
      });
    if (approvals.length < required) {
      const more = required - approvals.length;
      add({
        rule: "required_pull_request_reviews",
        reason: "approval required",
        hint: `${base} is protected: it needs ${String(more)} more approving ${plural(more, "review", "reviews")} of head ${short(pull.head)} from someone with write access${pull.runPeople.length === 0 ? "" : " other than the people the workflow run that opened it acts for"}${lastPushed ? " other than its last pusher" : ""}${countedHint(sides, authors, pushers)}${forAuthor === 0 ? "" : `. ${String(forAuthor)} ${plural(forAuthor, "approval is by an agent", "approvals are by agents")} acting for the author, which ${plural(forAuthor, "doesn't", "don't")} count`}${left === 0 ? "" : `. ${String(left)} ${plural(left, "approval is by someone who no longer has", "approvals are by people who no longer have")} write access, which ${plural(left, "doesn't", "don't")} count`}`,
        scope: "pull",
      });
    }
    if (reviews.codeOwners) {
      const owners = check?.owners ?? null;
      if (owners === null)
        add({
          rule: "require_code_owner_reviews",
          reason: "code owners pending",
          hint: `code owners for head ${short(pull.head)} aren't known yet: they're worked out with mergeability`,
          scope: "pull",
        });
      else if (owners.error !== null)
        add({
          rule: "require_code_owner_reviews",
          reason: "code owners unreadable",
          hint: `${owners.file ?? "CODEOWNERS"} can't be read (${owners.error}), so no code owner can approve: fix it on ${base}, or someone on the rule's bypass list merges`,
          scope: "pull",
        });
      else if (owners.truncated)
        add({
          rule: "require_code_owner_reviews",
          reason: "too many code-owner sets",
          hint: "the change touches more code-owner sets than githost checks: split it, or someone on the rule's bypass list merges",
          scope: "pull",
        });
      else {
        const needed = ownersNeeded(owners, counted);
        if (needed.length > 0)
          add({
            rule: "require_code_owner_reviews",
            reason: "code owner review required",
            hint: `approval needed from ${needed
              .slice(0, HINT_SETS)
              .map(ownersHint)
              .join(
                "; ",
              )}${needed.length > HINT_SETS ? `; and owners of ${String(needed.length - HINT_SETS)} more` : ""}`,
            scope: "pull",
          });
      }
    }
  }

  if (rule?.conversationResolution === true && input.unresolvedThreads > 0) {
    const k = input.unresolvedThreads;
    add({
      rule: "required_conversation_resolution",
      reason: "conversations unresolved",
      hint: `${String(k)} review ${plural(k, "conversation is", "conversations are")} unresolved: resolve ${plural(k, "it", "them")} once answered`,
      scope: "pull",
    });
  }

  if (checks !== null && checks.contexts.length > 0) {
    const c = requiredChecks(checks.contexts, input.checks);
    if (c.failing.length > 0)
      add({
        rule: "required_status_checks",
        reason: "checks failing",
        hint: `required checks failed at ${short(pull.head)}: ${c.failing.join(", ")}; fix and push`,
        scope: "pull",
      });
    else if (c.waiting.length > 0)
      add({
        rule: "required_status_checks",
        reason: "checks pending",
        hint: `waiting for required checks at ${short(pull.head)}: ${c.waiting.join(", ")}`,
        scope: "pull",
      });
    // The rule wants githost's runner and only a report of the context exists: someone posted it
    // through the API. It's shown, and it doesn't count.
    if (c.failing.length === 0 && c.reported.length > 0)
      add({
        rule: "required_check_source",
        reason: "reported, not run by githost",
        hint: `${c.reported.join(", ")} must be run by githost at ${short(pull.head)}: a reported result doesn't count for ${plural(c.reported.length, "this check", "these checks")}. Push, and the workflow runs it`,
        scope: "pull",
      });
  }

  // Strict: the head must contain the base's tip (its merge would be a fast-forward), or all its code.
  const behind =
    input.tip !== null &&
    input.hasTipCode !== true &&
    methods !== null &&
    methods.merge.state !== "fast-forward" &&
    methods.merge.state !== "up-to-date";
  if (checks?.strict === true && behind)
    add({
      rule: "strict",
      reason: "behind",
      hint: `the head is behind ${base}: merge or rebase ${base} into it and push, so checks run on what will land`,
      scope: "pull",
    });

  // A merge queue on the base merges, not this caller. Scope `you`, so mergeableState stays what
  // the rest says (gh reads CLEAN and enqueues).
  if (rule?.mergeQueue != null)
    add({
      rule: "merge_queue",
      reason: "merge queue required",
      hint: `${base} merges through its merge queue: add the pull request to it`,
      scope: "you",
    });

  // Bypass: an admin when admins aren't enforced skips everything but what makes the merge
  // impossible; a listed bypasser (can()'s `bypass`, by account or team) skips the reviews.
  // Bypass comes only from can() (who.bypass). Its extent is the rule's: a listed bypasser skips
  // the reviews; an admin it let through skips the rest too only when the rule doesn't enforce
  // admins (GitHub's enforce_admins).
  const adminSkips =
    who.bypass &&
    rule !== null &&
    !rule.enforceAdmins &&
    who.acting?.role === "admin";
  const skippable = (b: Merge.Blocker): boolean =>
    !UNSKIPPABLE.has(b.rule) &&
    (adminSkips || (who.bypass && REVIEW_RULES.has(b.rule)));
  const bypassed = blockers.filter(skippable);
  const remaining = blockers.filter((b) => !skippable(b));

  const requiredSet = new Set(checks?.contexts ?? []);
  const failing = input.checks
    .filter((c) => c.state === "failure" && !requiredSet.has(c.context))
    .map((c) => c.context);
  // Each required context as the gate read it, in the rule's order: the merge box lists them.
  const runnerSet = new Set(checks?.runner ?? []);
  const requiredStates: Merge.RequiredCheck[] = [...requiredSet].map(
    (context) => ({
      context,
      runner: runnerSet.has(context),
      state:
        input.checks.find((c) => c.context === context)?.state ?? "pending",
    }),
  );

  const onPull = blockers.filter((b) => b.scope === "pull");
  const mergeableState: Merge.MergeableState = pull.draft
    ? "draft"
    : !checked
      ? "unknown"
      : onPull.some((b) => b.rule === "conflict")
        ? "dirty"
        : onPull.some((b) => b.rule !== "strict")
          ? "blocked"
          : onPull.length > 0
            ? "behind"
            : failing.length > 0
              ? "unstable"
              : "clean";

  return {
    number: input.number,
    pattern: input.protection?.pattern ?? null,
    approvals,
    required,
    strict: checks?.strict === true,
    checked,
    head: pull.head,
    code: input.code ?? null,
    tip: input.tip,
    bypassed,
    blockers: remaining,
    failing,
    requiredChecks: requiredStates,
    mergeableState,
    methods,
  };
}

export type { Verdict, GateInput, GateVerdicts };
export { evaluate };
