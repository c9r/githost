// The issues aspect: issues (and the issue part of every pull request), their comments, labels,
// milestones, assignees, reactions and timeline, and the repository's one number sequence (shared
// by issues, pull requests and issue files). Its tables: issue_numbers, issues, labels,
// issue_labels, milestones, issue_assignees, issue_mentions, issue_comments, reactions,
// issue_events, issues_versions (migrations/issues).
import type * as Acts from "../acts/acts.ts";
import type { PathGate } from "../repo/path-gate.ts";
import type { Judged } from "../repo/judged.ts";
import type * as Repo from "../repo/repo.ts";
import type { Role } from "../repo/actions.ts";

const REACTIONS = [
  "+1",
  "-1",
  "laugh",
  "confused",
  "heart",
  "hooray",
  "rocket",
  "eyes",
] as const;
type IssueReaction = (typeof REACTIONS)[number];

/** GitHub's own caps: labels and assignees on one issue. They keep every write bounded. */
const MAX_LABELS = 100;
const MAX_ASSIGNEES = 10;
/** Longest title (the gateway's 1024) and body (GitHub's 65536), in characters. */
const MAX_TITLE = 1024;
const MAX_BODY = 65_536;
/** Possible duplicates: how many open issues, newest first, are looked through, and how many answered. */
const SIMILAR_READ = 500;
/** The newest numbers looked through for open issue files: bounds what the read costs. */
const SIMILAR_AMONG = 1000;
const SIMILAR_MAX = 5;
/**
 * GitHub's sub-issue caps: sub-issues under one parent, and levels of nesting (a parent with no parent
 * is level 1). The first keeps a reorder, which renumbers the siblings, bounded; the second, the walk
 * up an issue's parents that refuses a loop.
 */
const MAX_SUB_ISSUES = 100;
/** The most issues one is blocked by, and the most it blocks. */
const MAX_DEPENDENCIES = 50;
/**
 * The most issues a new link's check for a loop reaches (IssuesSql.blocksThrough). Each blocks at most
 * MAX_DEPENDENCIES, so the check reads at most about 200 × 50 links. A loop longer than that isn't
 * seen, and the link is made: refusing one nobody could check would hold up real work.
 */
const MAX_LOOP_WALK = 200;
const MAX_SUB_DEPTH = 8;

/** Counts per reaction, and the total. */
interface IssueReactionCounts {
  readonly total: number;
  readonly counts: Readonly<Record<IssueReaction, number>>;
}

/** What a reaction is on: an issue, an issue comment, or a pull request's review comment. */
type IssueReactionSubject = "issue" | "issue-comment" | "review-comment";

/** One person's reaction, for GET …/reactions. */
interface IssueReactionVal {
  readonly subject: IssueReactionSubject;
  readonly subjectId: number;
  readonly account: Repo.AccountId;
  readonly content: IssueReaction;
  readonly at: Repo.Millis;
}

/** A reaction POSTed: the caller's, and whether it's new (201) or one they'd already made (200). */
interface IssueReactionMade extends IssueReactionVal {
  readonly created: boolean;
}

type IssueState = "open" | "closed";
type IssueStateReason = "completed" | "not_planned" | "reopened" | "duplicate";
type IssueLockReason = "off-topic" | "too heated" | "resolved" | "spam";

/**
 * The author's relation to the repository when they wrote it (GitHub's author_association), kept at
 * write. Display and payloads only, never a trust decision.
 */
type IssueAuthorRelation =
  | "owner"
  | "member"
  | "collaborator"
  | "contributor"
  | "first-time"
  | "none";

/** What a number was given to: the one sequence is shared. */
type IssueNumberKind = "issue" | "pull" | "file";

/**
 * Who is acting and what they may do, as the route's can() answered it. Ops decide the per-field
 * rules (an author edits their own comment; labels need triage) from it, inside one transaction.
 * Only repo/acting.ts makes one, so code that acts for someone without asking can(), which refuses a
 * stopped agent, doesn't compile.
 */
type IssueActing = IssueActingFacts & Judged;

/** What an Acting says. */
interface IssueActingFacts {
  readonly actor: Repo.Actor;
  /** Who they are here and what their credential lets them do (acts.ts): what they make points at it. */
  readonly act: Acts.Def;
  /** The caller's role here; null for a caller with only a token's reach (read). */
  readonly role: Role | null;
  /** The caller's relation, kept on what they write. */
  readonly relation: IssueAuthorRelation;
  /**
   * can()'s `paths`: the caller's path limits, which the path rule holds an issue's writes to
   * (project-items-gate.ts). Absent where no can() answered: no limit.
   */
  readonly paths?: PathGate | undefined;
}

interface IssueRef extends Repo.Ref {
  readonly number: number;
}

interface IssueDef extends IssueRef {
  readonly title: string;
  readonly body: string;
  readonly author: Repo.Actor;
}

/**
 * Whom a value names when no account here is known for it (a commit's author by an address githost
 * didn't write): no account has this id, so the fronts show GitHub's "ghost".
 */
const NOBODY: Repo.AccountId = 0;

/** The file an issue or a comment is, when it's one in the repository's record and not a row here. */
interface IssueFile {
  readonly path: string;
  /** The branch it's on when that isn't the default one; null for the default branch. */
  readonly branch: string | null;
  /**
   * Who it's credited to by name: whoever githost saw push its commit (record/record-credit.ts), as
   * their commit names them where that's them; "ghost" where githost saw no push.
   */
  readonly author: string | null;
  /** What its commit's author line names, where that isn't who pushed it: a claim, never the author. */
  readonly claimed?: string | undefined;
  /** An issue's assignees as its front matter writes them; those with an account are in `assignees`. */
  readonly assignees: readonly string[];
  /** An issue's board column, its front matter's state as written ("doing"); null for a comment. */
  readonly column: string | null;
  /** `body` is the start of a longer text: the file has the rest. */
  readonly truncated: boolean;
  /** The commit the file was read at, the last to change it; absent where the index has none. */
  readonly commit?: string | undefined;
}

/**
 * Where an imported issue or comment came from (issues-import.ts): the commit, the identity it
 * named, and how githost credited it. `push`: the commit's verified pusher is the account its author
 * names. `mapped`: the owner's identity mapping, committed at `mappedIn`, names the account.
 * `placeholder`: the owner's imported identity of that name. `ghost`: none of these.
 */
interface IssueImportedFrom {
  /** The issue file, for the issue; absent for a comment. */
  readonly path?: string | undefined;
  readonly sha: string | null;
  /** The identity as the commit wrote it: `name <email>`. */
  readonly identity: string;
  readonly credit: "push" | "mapped" | "placeholder" | "ghost";
  readonly mappedIn: string | null;
}

interface IssueVal extends IssueDef, Repo.Versioned {
  /** Absent for an issue that isn't a file (record/record-numbers.ts reads one by its number). */
  readonly file?: IssueFile | undefined;
  /** Absent for an issue that wasn't imported from a file. */
  readonly importedFrom?: IssueImportedFrom | undefined;
  /** True for a pull request's issue part. Its pull fields come from the pulls aspect. */
  readonly isPull: boolean;
  readonly authorRelation: IssueAuthorRelation;
  readonly state: IssueState;
  readonly stateReason: IssueStateReason | null;
  readonly locked: boolean;
  readonly lockReason: IssueLockReason | null;
  readonly labels: readonly LabelVal[];
  readonly assignees: readonly Repo.AccountId[];
  readonly milestone: MilestoneVal | null;
  readonly comments: number;
  readonly reactions: IssueReactionCounts;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
  readonly closedAt: Repo.Millis | null;
  readonly closedBy: Repo.Actor | null;
  /** A pull request's merge time; null for an issue and an unmerged pull request. */
  readonly mergedAt: Repo.Millis | null;
  /** Its parent's number (GitHub's sub-issues), null for none or for one in another repository. */
  readonly parent: number | null;
  /**
   * Its parent in another repository, as this end of the link names it: a link there only while
   * the parent's end agrees (issues-subs.ts), so whoever shows it asks the parent's repository, as
   * the reader. Null for none or one here.
   */
  readonly parentElsewhere: IssueElsewhere | null;
  /** Its sub-issues, counted: GitHub's sub_issues_summary. */
  readonly subIssues: IssueSubIssues;
  /** Its dependencies, counted: GitHub's issue_dependencies_summary. Blocked while blockedBy > 0. */
  readonly dependencies: IssueDependencyCounts;
  /** Its type (GitHub's issue types), null for none. */
  readonly type: IssueTypeVal | null;
}

/** An issue type as a write names it: by name (REST's `type`) or by its id (GraphQL's `issueTypeId`). */
type IssueTypeRef = string | number;

/** An issue's type (GitHub's issue types): its organization's, as this repository last read them. */
interface IssueTypeVal {
  readonly typeId: number;
  readonly name: string;
  readonly description: string | null;
  readonly color: string | null;
  readonly isEnabled: boolean;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

/**
 * How long the owner's issue types, as read, name issues' types before they're read again: a rename
 * or a deletion shows within it.
 */
const TYPES_HELD_MS = 60_000;

/** An issue's sub-issues, counted: all of them, and those closed as done (GitHub's `completed`). */
interface IssueSubIssues {
  readonly total: number;
  readonly completed: number;
}

/** An issue's dependencies, counted: those open, and all of them (GitHub's total_*). */
interface IssueDependencyCounts {
  readonly blockedBy: number;
  readonly blocking: number;
  readonly totalBlockedBy: number;
  readonly totalBlocking: number;
}

/** The counts of an issue with no dependencies: a pull request's and an issue file's always. */
const NO_DEPENDENCIES: IssueDependencyCounts = {
  blockedBy: 0,
  blocking: 0,
  totalBlockedBy: 0,
  totalBlocking: 0,
};

/** An issue as a link to it shows it: its number, title and state. */
interface IssueHead {
  readonly number: number;
  readonly title: string;
  readonly state: IssueState;
  readonly stateReason: IssueStateReason | null;
}

/** GET /issues/:n/family: its parent, its sub-issues in their order, and its dependencies, as links show them. */
interface IssueFamily extends IssueDependencies {
  readonly parent: IssueHead | null;
  readonly subIssues: readonly IssueHead[];
}

/** One end of a dependency, as the other shows it: the issue, its repository, and when it was linked. */
interface IssueDependency extends IssueHead {
  readonly repoId: number;
  readonly createdAt: Repo.Millis;
  readonly addedAt: Repo.Millis;
}

/** PUT /issues/:n/dependencies/blocked_by: the issues to take off and put on, at most MAX_DEPENDENCIES each. */
interface BlockedByChange {
  readonly add: readonly number[];
  readonly remove: readonly number[];
}

/** What blocks it and what it blocks, the latest linked first. */
interface IssueDependencies {
  readonly blockedBy: readonly IssueDependency[];
  readonly blocking: readonly IssueDependency[];
  /**
   * Those in other repositories, the latest linked first (issues-deps-away.ts): ids only, for a reader
   * to read as themselves. Absent where a read doesn't give them.
   */
  readonly away?: {
    readonly blockedBy: readonly IssueElsewhere[];
    readonly blocking: readonly IssueElsewhere[];
  };
}

/** An issue in another repository, as a link to it keeps it: its repository's id and its number, nothing else. */
interface IssueElsewhere {
  readonly repoId: number;
  readonly number: number;
}

/** A sub-issue as its parent's order names it: one here (`repoId` null) or in another repository. */
interface SubIssueKey {
  readonly repoId: number | null;
  readonly number: number;
}

/**
 * GET /issues/:n/sub_issues: a page of its sub-issues in their order. `items` are those here, whole;
 * `order` is the page's every sub-issue, here or elsewhere, so a reader that can open the others
 * puts them in their places.
 */
interface SubIssuePage {
  readonly items: readonly IssueVal[];
  readonly order: readonly SubIssueKey[];
  readonly next: string | null;
}

/**
 * PUT /issues/:n/parent-elsewhere, at the sub-issue's end: `parent` in repository `repoId` taken as
 * its parent. The answer says how many levels hang from it, itself included, for the parent's end
 * to judge the depth.
 */
interface ParentElsewhereTake {
  readonly parent: IssueElsewhere;
  readonly replaceParent: boolean;
}

/** POST /issues/:n/sub-issues-elsewhere, at the parent's end: `sub`, `below` levels deep, made its last. */
interface SubIssueElsewhereAdd {
  readonly sub: IssueElsewhere;
  readonly below: number;
}

/** Which side of a dependency an issue keeps another on: what blocks it, or what it blocks. */
type DependencySide = "blocked_by" | "blocking";

/** PUT /issues/:n/dependencies-elsewhere: this end of a dependency with `other`, in another repository. */
interface DependencyElsewhereAdd {
  readonly side: DependencySide;
  readonly other: IssueElsewhere;
  /** Whether the other issue is open, as its repository said a moment ago. */
  readonly open: boolean;
  /** The other issue's repository is another owner's. */
  readonly otherOwner: boolean;
  /**
   * What the other end was told of this issue's state, if it was: when that isn't so by now, it's told
   * again (issues/dep-tell), so a close between the two ends' writes isn't lost.
   */
  readonly told?: boolean | undefined;
}

/** POST /issues/:n/dependency-link, from the other end: dropped (`open` null), or its issue open or closed. */
interface DependencyTell {
  readonly side: DependencySide;
  readonly other: IssueElsewhere;
  readonly open: boolean | null;
}

/** GET /issues/:n/dependencies/:side: a page of those here, and on the first, every one elsewhere. */
interface DependencyPage {
  readonly items: readonly IssueVal[];
  readonly next: string | null;
  /** Those in other repositories, the latest linked first (at most MAX_DEPENDENCIES): the first page's. */
  readonly elsewhere: readonly IssueElsewhere[];
}

/** POST /issues/:n/sub_issues: the issue made one of this one's sub-issues, last among them. */
interface SubIssueAdd {
  readonly subIssue: number;
  /** Take it from the parent it has, if any; without it, one that has a parent is a 422. */
  readonly replaceParent: boolean;
}

/** PATCH /issues/:n/sub_issues/priority: a sub-issue moved just after or just before a sibling. */
interface SubIssueMove {
  readonly subIssue: SubIssueKey;
  readonly after?: SubIssueKey | undefined;
  readonly before?: SubIssueKey | undefined;
}

/**
 * Which kind an opened issue is, and why: `file`, the repository keeps its issues as files (a
 * `.githost/` folder), so it's committed there; `no-files`, it keeps none, so it's numbered;
 * `refused`, it keeps them but this one couldn't be committed for whoever opened it (no role here,
 * or a branch that takes nothing), so it's numbered, as a stranger's always was.
 */
type IssueKept = "file" | "no-files" | "refused";

/** `POST /issues`' answer: the issue, and which kind it is and why. */
interface IssueOpened extends IssueVal {
  readonly kept: IssueKept;
  /** Where `refused`, why it couldn't be committed, as the refusal said it; null otherwise. */
  readonly refused: string | null;
}

/** POST /issues. Unknown label names are created, as GitHub does. */
interface IssueCreate {
  readonly title: string;
  readonly body?: string | undefined;
  /** Where issues are files, the project whose folder takes it; the repository's own when left out. */
  readonly project?: string | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly assignees?: readonly Repo.AccountId[] | undefined;
  readonly milestone?: number | null | undefined;
  /** Its issue type, by name or id (triage; dropped for others, as labels are). */
  readonly type?: IssueTypeRef | null | undefined;
}

/** PATCH /issues/:n. Title and body: the author or triage. The rest: triage. */
interface IssuePatch {
  readonly title?: string | undefined;
  /** The title the edit began from: 409 when it has changed since (IssuesOps.mustBeAsRead). */
  readonly titleWas?: string | undefined;
  readonly body?: string | undefined;
  /** The body the edit began from, as `titleWas`. */
  readonly bodyWas?: string | undefined;
  readonly state?: IssueState | undefined;
  readonly stateReason?: IssueStateReason | null | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly assignees?: readonly Repo.AccountId[] | undefined;
  readonly milestone?: number | null | undefined;
  /** Its issue type by name or id, null for none (triage). */
  readonly type?: IssueTypeRef | null | undefined;
}

/** A checklist item's longest text, in characters. */
const MAX_ITEM = 1024;

/** POST /issues/:n/promote: the issue's unticked checklist item `item` made an issue of its own. */
interface IssuePromotion {
  readonly item: string;
  /** The new issue's title; the item's text when not given. */
  readonly title?: string | undefined;
  readonly body?: string | undefined;
}

/** The issue an item became: an issue by number, or beside an issue file, a file and its commit. */
interface IssuePromoted {
  /** Null for a file the index hasn't numbered. */
  readonly number: number | null;
  readonly path: string | null;
  readonly commit: string | null;
  /**
   * Why it isn't the issue's sub-issue, when it couldn't be made one; null when it is. Null for a file
   * too, whose front matter names its parent.
   */
  readonly parentRefused: string | null;
}

/** PUT/DELETE /issues/:n/lock. */
interface IssueLock {
  readonly locked: boolean;
  readonly reason?: IssueLockReason | undefined;
}

/** GET /issues filters. */
interface IssueQuery extends Repo.PageParams {
  /** These alone (a search's results), at most 100. */
  readonly numbers?: readonly number[] | undefined;
  readonly state?: IssueState | "all" | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly assignee?: Repo.AccountId | "none" | "any" | undefined;
  readonly author?: Repo.AccountId | undefined;
  readonly mentioned?: Repo.AccountId | undefined;
  readonly milestone?: number | "none" | "any" | undefined;
  /** An issue type's name, or GitHub's `none` (no type) and `*` (any type). */
  readonly type?: string | undefined;
  readonly since?: Repo.Millis | undefined;
  readonly sort?: "created" | "updated" | "comments" | undefined;
  readonly direction?: "asc" | "desc" | undefined;
  /** Include pull requests (GitHub's issue lists do). */
  readonly pulls?: boolean | undefined;
  /** Include the issue files that have numbers, for a caller who may read the repository's contents. */
  readonly files?: boolean | undefined;
}

interface CommentRef extends Repo.Ref {
  readonly commentId: number;
}

interface CommentDef {
  readonly issue: number;
  readonly author: Repo.Actor;
  readonly body: string;
}

/** How a mentioned agent hears a comment: interrupted or woken now, or at its next pause. */
type ReachChoice = "now" | "send";
/** A comment's judged reach choices, by mentioned account, in mention order (issues-reach.ts). */
type ReachChoices = ReadonlyMap<Repo.AccountId, ReachChoice>;

/** An agent a comment mentions, and when it heard it: null until its session took the mention in. */
interface MentionHeard {
  readonly accountId: Repo.AccountId;
  readonly heard: {
    readonly at: Repo.Millis;
    readonly session: string | null;
  } | null;
}

/** An agent a comment asked to look now, as its reads show it. */
interface ReachMark {
  readonly accountId: Repo.AccountId;
  readonly act: "now";
}

interface CommentVal extends CommentRef, CommentDef, Repo.Versioned {
  /** Absent for a comment that isn't a file. */
  readonly file?: IssueFile | undefined;
  /** Absent for a comment that wasn't imported. */
  readonly importedFrom?: IssueImportedFrom | undefined;
  readonly authorRelation: IssueAuthorRelation;
  readonly reactions: IssueReactionCounts;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis | null;
  /** The agents it asked to look now; absent when it asked none. */
  readonly reach?: readonly ReachMark[];
  /**
   * The agents it mentions, in mention order, and when each heard it (program#379); absent when it
   * mentions none. The API shows them to the comment's author, and each to its agent's owner.
   */
  readonly mentioned?: readonly MentionHeard[];
}

interface LabelRef extends Repo.Ref {
  readonly labelId: number;
}

interface LabelDef {
  readonly name: string;
  /** Six lowercase hex digits, no `#`. */
  readonly color: string;
  readonly description: string | null;
}

interface LabelVal extends LabelRef, LabelDef {
  readonly isDefault: boolean;
}

/** PUT /labels/:name (create or edit). A rename gives `newName`. */
interface LabelSave {
  readonly name: string;
  readonly newName?: string | undefined;
  readonly color?: string | undefined;
  readonly description?: string | null | undefined;
}

interface MilestoneRef extends Repo.Ref {
  readonly number: number;
}

interface MilestoneDef {
  readonly title: string;
  readonly description: string | null;
  readonly dueOn: Repo.Millis | null;
}

interface MilestoneVal extends MilestoneRef, MilestoneDef {
  readonly state: IssueState;
  readonly creator: Repo.Actor;
  readonly openIssues: number;
  readonly closedIssues: number;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
  readonly closedAt: Repo.Millis | null;
}

/** POST /milestones (no number) or PATCH /milestones/:n. */
interface MilestoneSave {
  readonly number?: number | undefined;
  readonly title?: string | undefined;
  readonly description?: string | null | undefined;
  readonly dueOn?: Repo.Millis | null | undefined;
  readonly state?: IssueState | undefined;
}

/**
 * Set when a retired agent's work was handed back: the agent it came from, which the page names
 * ("handed back from X, who was retired"). A Repo.Actor, written as a type literal so it stays
 * assignable to an event's JSON.
 */
type IssueHandedFrom = {
  readonly accountId: Repo.AccountId;
  readonly ownerId: Repo.AccountId | null;
};

/**
 * Whose stop put down a merge they had arranged: the agent, and the login of who stopped it, or null
 * when it was revoked or retired. A type, so it's assignable to an event's JSON.
 */
type IssueStoppedAgent = {
  readonly accountId: Repo.AccountId;
  readonly ownerId: Repo.AccountId | null;
  readonly by: string | null;
};

/**
 * What a merge skipped of its base's rule (bypass): the rule's pattern; each blocker the merge box
 * would have listed for anyone else, by GitHub's rule name and the box's short reason; and the
 * required checks that hadn't passed at the head. A type literal, so it stays assignable to an
 * event's JSON.
 */
type IssueBypass = {
  readonly pattern: string | null;
  readonly skipped: readonly {
    readonly rule: string;
    readonly reason: string;
  }[];
  readonly checks: readonly {
    readonly context: string;
    readonly state: "pending" | "failure" | "reported";
  }[];
};

/**
 * A timeline event and its facts, one shape per event, so readers (github-shapes, the pages) switch
 * on `event` and know each key. Accounts are ids.
 */
type IssueEventData =
  | {
      readonly event: "closed";
      readonly stateReason: IssueStateReason | null;
      /** The commit or pull request that closed it, if one did. */
      readonly commitOid: Repo.Oid | null;
      readonly pull: number | null;
    }
  | { readonly event: "reopened" }
  | {
      /** Moved on the repository's board, GitHub's project card event: from a column (null: none the board had) to another. */
      readonly event: "moved_columns_in_project";
      readonly column: string;
      readonly from: string | null;
    }
  | {
      readonly event: "labeled" | "unlabeled";
      readonly label: { readonly name: string; readonly color: string };
    }
  | {
      readonly event: "assigned" | "unassigned";
      readonly assignee: Repo.AccountId;
      readonly handedFrom?: IssueHandedFrom;
    }
  | {
      readonly event: "milestoned" | "demilestoned";
      readonly milestone: { readonly number: number; readonly title: string };
    }
  | {
      readonly event: "renamed";
      readonly from: string;
      readonly to: string;
    }
  | { readonly event: "locked"; readonly lockReason: IssueLockReason | null }
  | { readonly event: "unlocked" }
  | {
      readonly event: "referenced";
      readonly commitOid: Repo.Oid;
      /**
       * The commit closes it by its words, and githost left it open: why (the closer's paths don't
       * cover a folder whose Project it's an item of, or they couldn't be known). Ours; absent else.
       */
      readonly heldOpen?: string;
    }
  | {
      readonly event: "cross-referenced";
      /** The issue or pull request that mentioned this one, here or in another repository. */
      readonly sourceRepoId: number;
      readonly sourceNumber: number;
      /**
       * Another repository's source as it was when it mentioned this one (issues-xref.ts): the
       * front shows it only to a viewer who reads that repository. Absent for one here.
       */
      readonly sourceTitle?: string;
      readonly sourceIsPull?: boolean;
      /**
       * The comment here that named this one; absent when the source's own body did, and for a source
       * elsewhere. Its words are read from it (IssueSource.sentence), never kept.
       */
      readonly sourceComment?: number | null;
    }
  | {
      readonly event: "merged";
      readonly commitOid: Repo.Oid;
      /** Merged past its base's rule; absent when nothing was skipped (and before this was kept). */
      readonly bypass?: IssueBypass;
    }
  | {
      /** New commits on a pull request's head; pushed past what was there, it's force_pushed. Ours. */
      readonly event: "head_ref_pushed" | "head_ref_force_pushed";
      readonly before: Repo.Oid;
      readonly after: Repo.Oid;
    }
  | { readonly event: "head_ref_deleted" | "head_ref_restored" }
  | {
      /** A review thread settled or reopened (PullsOps.resolveThread), by the event's actor. */
      readonly event: "review_thread_resolved" | "review_thread_unresolved";
      /** The thread: its first comment's id, as the threads routes name it. */
      readonly threadId: number;
    }
  | {
      readonly event: "review_requested" | "review_request_removed";
      /** A person or agent, or a team: exactly one is set. */
      readonly reviewer: Repo.AccountId | null;
      readonly team: number | null;
      readonly handedFrom?: IssueHandedFrom;
    }
  | {
      readonly event: "review_dismissed";
      readonly reviewId: number;
      readonly message: string;
    }
  | {
      readonly event: "base_ref_changed";
      readonly from: string;
      readonly to: string;
    }
  | { readonly event: "ready_for_review" | "convert_to_draft" }
  | {
      readonly event: "auto_merge_enabled";
      readonly reason: string | null;
    }
  | {
      readonly event: "auto_merge_disabled";
      readonly reason: string | null;
      readonly handedFrom?: IssueHandedFrom;
      /** Who turned it on was stopped: githost turned it off. */
      readonly stopped?: IssueStoppedAgent;
    }
  | {
      /** A push hook refused auto-merge; the page shows the hook's reason. */
      readonly event: "auto_merge_refused";
      readonly reason: string | null;
    }
  | { readonly event: "added_to_merge_queue" }
  | {
      readonly event: "removed_from_merge_queue";
      readonly code: QueueRemoval;
      /** The hook's lines for BRANCH_PROTECTIONS, else null. */
      readonly detail: string | null;
      /** Who entered it was stopped: githost took it out. */
      readonly stopped?: IssueStoppedAgent;
    }
  | {
      /** A review was submitted: the pulls aspect's review, read by id. */
      readonly event: "reviewed";
      readonly reviewId: number;
      readonly state: "COMMENTED" | "APPROVED" | "CHANGES_REQUESTED";
    }
  | {
      /**
       * A decision on it moved (the decisions aspect's, read by id for its chain): asked of its
       * holder, handed on (`from` gave it to `holder`), taken back, decided, reopened by a new head,
       * or withdrawn by its flow (the review request removed, the item closed).
       */
      readonly event: "decision";
      readonly decision: number;
      readonly action:
        | "asked"
        | "delegated"
        | "taken_back"
        | "decided"
        | "reopened"
        | "withdrawn"
        | "restored";
      readonly kind: "review" | "merge" | "run_approval" | "ask";
      readonly holder: Repo.AccountId;
      readonly from: Repo.AccountId | null;
      readonly outcome: "approved" | "feedback" | null;
    }
  | {
      /** Its type set, changed or taken off (GitHub's issue_type_added, _changed, _removed): by name, as it was. */
      readonly event:
        | "issue_type_added"
        | "issue_type_changed"
        | "issue_type_removed";
      readonly typeName: string | null;
      readonly fromName: string | null;
    }
  | {
      /**
       * Sub-issues (GitHub's timeline events of the same names): on the parent, `sub_issue_added` or
       * `_removed` naming the sub-issue; on the sub-issue, `parent_issue_added` or `_removed` naming
       * the parent.
       */
      readonly event:
        | "sub_issue_added"
        | "sub_issue_removed"
        | "parent_issue_added"
        | "parent_issue_removed";
      readonly issue: number;
      /** The other issue's repository, when it's another (issues-subs.ts): only readers who can open it see which. */
      readonly repoId?: number;
    }
  | {
      /**
       * Issue dependencies (GitHub's BlockedByAddedEvent and the rest): on the blocked issue,
       * `blocked_by_added` or `_removed` naming the issue that blocks it; on that one,
       * `blocking_added` or `_removed` naming the blocked issue.
       */
      readonly event:
        | "blocked_by_added"
        | "blocked_by_removed"
        | "blocking_added"
        | "blocking_removed";
      readonly issue: number;
      /** The other issue's repository, when it's another (issues-deps-away.ts): only readers who can open it see which. */
      readonly repoId?: number;
    }
  | {
      /** A prior version was restored from the history (undo). */
      readonly event: "restored";
      readonly thing: string;
      readonly version: number;
    };

type IssueEventName = IssueEventData["event"];

/** Why a pull left the merge queue: GitHub's MergeQueueEntry removal reasons. */
type QueueRemoval =
  | "UNKNOWN_REMOVAL_REASON"
  | "MANUAL"
  | "MERGE_CONFLICT"
  | "CI_FAILURE"
  | "CI_TIMEOUT"
  | "ALREADY_MERGED"
  | "QUEUE_CLEARED"
  | "BRANCH_PROTECTIONS";

/**
 * A cross-reference's source as the page shows it. One here is read in the same object (title,
 * whether it's a pull, state, draft, mergedAt). One in another repository carries its title and
 * whether it's a pull as it was when it mentioned this one (state, draft and mergedAt null): the
 * front names it, and shows it at all, only when its one readable read says the viewer reads that
 * repository (cross-repo-titles).
 */
interface IssueSource {
  readonly repoId: number;
  readonly number: number;
  readonly title: string | null;
  readonly isPull: boolean | null;
  readonly state: IssueState | null;
  readonly draft: boolean | null;
  readonly mergedAt: Repo.Millis | null;
  /** When it was closed; null while open, or when it's another repository's. */
  readonly closedAt: Repo.Millis | null;
  /**
   * The sentence that names this one, as a source here says it now: null once it no longer does, and
   * for a source in another repository, where it's read.
   */
  readonly sentence: string | null;
}

interface IssueEventVal {
  readonly eventId: number;
  readonly issue: number;
  readonly actor: Repo.Actor | null;
  readonly at: Repo.Millis;
  readonly data: IssueEventData;
  /** A cross-referenced event's source, read with the event; null for every other event. */
  readonly source: IssueSource | null;
}

/**
 * One entry of the timeline, in time order: a comment or an event. A submitted review is a
 * `reviewed` event naming it, so the whole timeline lives in this aspect's tables and an offset into
 * it is stable; the pull page reads the reviews in its window by id.
 */
type IssueTimelineItem =
  | { readonly kind: "comment"; readonly comment: CommentVal }
  | { readonly kind: "event"; readonly event: IssueEventVal };

/** How many items a timeline window's head, tail and middle slice hold. */
const TIMELINE_HEAD = 20;
const TIMELINE_TAIL = 20;
const TIMELINE_SLICE = 50;
/**
 * The most a timeline read carries in comment bodies and event facts, in characters: a window, or
 * a page of /timeline. 90 bodies at GitHub's 65,536 each would be 5.9 M; this keeps the issue page
 * (and the pull page, beside its threads' own MAX_THREAD_BYTES) a few MiB whatever is written.
 */
const TIMELINE_BYTES = 4 * 1024 * 1024;

/**
 * A place in an issue's timeline: just after the item with key (at, kind, id), which has `offset`
 * items before it and itself (so `offset` is where the next item sits). Reads resume from the key,
 * an index seek wherever it is; the offset only says where that is, for a page's counts. On the
 * wire it's `<at>.<c|e>.<id>.<offset>`, a window's or page's `next`.
 */
interface IssueTimelineCursor {
  readonly at: number;
  readonly kind: "comment" | "event";
  readonly id: number;
  readonly offset: number;
}

/** A cursor read back from its wire form; undefined when it isn't one. */
function parseTimelineCursor(text: string): IssueTimelineCursor | undefined {
  const m = /^(\d{1,16})\.([ce])\.(\d{1,16})\.(\d{1,16})$/.exec(text);
  if (m === null) return undefined;
  return {
    at: Number(m[1]),
    kind: m[2] === "c" ? "comment" : "event",
    id: Number(m[3]),
    offset: Number(m[4]),
  };
}

/**
 * A page's view of a long timeline (plat-web's window): its head, its tail, and optionally a middle
 * slice (Load more). Offsets count items from the start, in time order; `head` holds items
 * [0, head.length), `tail` items [tailFrom, total), and they never overlap.
 */
interface IssueTimelineWindow {
  readonly total: number;
  readonly head: readonly IssueTimelineItem[];
  /** Where a slice after the head starts (`timelineAfter`); null when the head reaches the tail. */
  readonly headNext: string | null;
  /** null unless the read asked for a slice (`timelineAfter`, or the older `timelineFrom`). */
  readonly middle: {
    readonly from: number;
    readonly items: readonly IssueTimelineItem[];
    /** Where the next slice starts; null when this one reaches the tail. */
    readonly next: string | null;
  } | null;
  readonly tailFrom: number;
  readonly tail: readonly IssueTimelineItem[];
}

/** What a caller may do on an issue or pull page, and if not, why (the page's disabled controls). */
type IssueViewerAction =
  | "comment"
  | "edit"
  | "close"
  | "triage"
  | "lock"
  | "react";

interface IssueAllowance {
  readonly allowed: boolean;
  /** Why not, in a sentence the page shows; null when allowed. */
  readonly reason: string | null;
  /** What would let them, if anything ("Sign in to comment."). */
  readonly hint: string | null;
}

/** A reaction the caller left on something a page carries. */
interface IssueReacted {
  readonly subject: IssueReactionSubject;
  readonly subjectId: number;
  readonly content: IssueReaction;
}

interface IssueViewer {
  /** null for an anonymous caller. */
  readonly account: Repo.AccountId | null;
  readonly role: Role | null;
  readonly can: Readonly<Record<IssueViewerAction, IssueAllowance>>;
  /** The caller's own reactions on the issue (none for an anonymous caller). */
  readonly reactions: readonly IssueReaction[];
  /** The caller's own reactions on the comments this page carries, so a second press takes one back. */
  readonly reacted?: readonly IssueReacted[];
  /**
   * The caller's subscription to it, as `GET /issues/:n/subscription` answers it: subscribed or
   * not, and what subscribed it; null for an anonymous caller or one who never was.
   */
  readonly subscription: Subscription | null;
}

/** A picker's first page and how many there are in all (filter with the list route's `q`). */
interface IssuePicker<T> {
  readonly items: readonly T[];
  readonly total: number;
}

/** GET /issues/:n/page: everything the issue page reads, in one call. */
interface IssuePageRead {
  readonly issue: IssueVal;
  readonly viewer: IssueViewer;
  readonly timeline: IssueTimelineWindow;
  /** The label and milestone pickers (assignee candidates are the Tenant's collaborators). */
  readonly labels: IssuePicker<LabelVal>;
  readonly milestones: IssuePicker<MilestoneVal>;
  /** The owner's issue types that can be set, oldest first: [] for a person's repository. */
  readonly types: readonly IssueTypeVal[];
  /** What blocks it and what it blocks, at most MAX_DEPENDENCIES each. */
  readonly dependencies: IssueDependencies;
}

/**
 * GET /issues/:n/lists: the triage pickers narrowed by `q`, with what the issue has picked now.
 * Assignee candidates aren't here: who may be assigned is the Tenant's (its collaborators).
 */
interface IssueLists {
  readonly labels: IssuePicker<LabelVal>;
  readonly milestones: IssuePicker<MilestoneVal>;
  readonly picked: {
    readonly labels: readonly string[];
    readonly milestone: number | null;
    readonly assignees: readonly Repo.AccountId[];
  };
}

/** A page of a subject's reactions, oldest first; with `content`, only that one's. */
interface IssueReactionsQuery extends Repo.PageParams {
  readonly content?: IssueReaction | undefined;
}

/** GET /issues/:n/page's parameters. */
interface IssuePageParams {
  /** A middle slice of the timeline from this cursor (a window's `headNext` or a slice's `next`). */
  readonly timelineAfter?: string | undefined;
  /**
   * A middle slice from this offset: reads walk the offset, so a deep one costs the issue's length.
   * Kept while the pages move to `timelineAfter`; it goes after.
   */
  readonly timelineFrom?: number | undefined;
}

/** How many numbers one link-facts read takes: a page's bodies' `#n` candidates. */
const MAX_LINK_NUMBERS = 2000;

/** How many issues one texts read takes: a page of a Project's items. */
const MAX_TEXTS = 100;

/** GET /issues/texts: the text of each asked for that's here, for a page that shows several. */
interface IssueTexts {
  readonly texts: readonly { readonly number: number; readonly body: string }[];
}

/**
 * GET /issues/link-facts: which of a page's `#n` references exist here, and which are pull
 * requests, so a body's autolinks render in one read (with the directory's and the engine's).
 */
interface IssueLinkFacts {
  readonly issues: readonly {
    readonly number: number;
    readonly pull: boolean;
  }[];
}

/** Open and closed counts under a list's other filters: a list page's tabs. */
interface IssueCounts {
  readonly open: number;
  readonly closed: number;
}

/** A list answer: a page, and the tab counts under the same filters but state. */
interface IssueList<T> extends Repo.Page<T> {
  readonly counts: IssueCounts;
}

/** POST …/versions/:v/restore: which prior version to bring back. */
interface IssueRestore {
  readonly thingId: string;
  readonly version: number;
}

/** Where a page of reactions resumes: after the reaction left at `at` by `account` with `content`. */
interface ReactionCursor {
  readonly at: number;
  readonly account: number;
  readonly content: string;
}

/**
 * What subscribed an account to an issue: the first thing it did, or its own watch (`manual`).
 * `review` is a pull request's reviewer: asked for a review, or giving one, as on GitHub.
 */
type SubscribedBy =
  | "author"
  | "comment"
  | "assign"
  | "mention"
  | "review"
  | "status"
  | "manual";
const SUBSCRIBED_BY: readonly SubscribedBy[] = [
  "author",
  "comment",
  "assign",
  "mention",
  "review",
  "status",
  "manual",
];

/** An account's subscription to an issue or pull request; `subscribed` false: it unsubscribed. */
interface Subscription {
  readonly number: number;
  readonly subscribed: boolean;
  readonly reason: SubscribedBy;
  readonly at: number;
}

/** GET /issues/similar: possible duplicates, the most alike first. */
interface Similar {
  readonly items: readonly {
    readonly number: number;
    readonly title: string;
    readonly isPull: boolean;
  }[];
}

export type {
  IssueTexts as Texts,
  Similar,
  MentionHeard,
  SubscribedBy,
  Subscription,
  ReachChoice,
  ReachChoices,
  ReachMark,
  ReactionCursor,
  IssueReaction as Reaction,
  IssueReactionCounts as ReactionCounts,
  IssueReactionSubject as ReactionSubject,
  IssueReacted as Reacted,
  IssueReactionVal as ReactionVal,
  IssueReactionMade as ReactionMade,
  IssueState as State,
  IssueStateReason as StateReason,
  IssueLockReason as LockReason,
  IssueAuthorRelation as AuthorRelation,
  IssueNumberKind as NumberKind,
  IssueActing as Acting,
  IssueActingFacts as ActingFacts,
  IssueRef as Ref,
  IssueDef as Def,
  IssueFile as File,
  IssueImportedFrom as ImportedFrom,
  IssueVal as Val,
  IssueSubIssues as SubIssues,
  IssueDependencyCounts as DependencyCounts,
  IssueDependency as Dependency,
  IssueDependencies as Dependencies,
  BlockedByChange,
  IssueTypeVal as TypeVal,
  IssueTypeRef as TypeRef,
  IssueHead as Head,
  IssueFamily as Family,
  SubIssueAdd,
  SubIssueMove,
  SubIssueKey,
  SubIssuePage,
  ParentElsewhereTake,
  SubIssueElsewhereAdd,
  DependencySide,
  DependencyElsewhereAdd,
  DependencyTell,
  DependencyPage,
  IssueElsewhere as Elsewhere,
  IssueKept as Kept,
  IssueOpened as Opened,
  IssueCreate as Create,
  IssuePatch as Patch,
  IssuePromotion as Promotion,
  IssuePromoted as Promoted,
  IssueLock as Lock,
  IssueQuery as Query,
  CommentRef,
  CommentDef,
  CommentVal,
  LabelRef,
  LabelDef,
  LabelVal,
  LabelSave,
  MilestoneRef,
  MilestoneDef,
  MilestoneVal,
  MilestoneSave,
  IssueEventData as EventData,
  IssueEventName as EventName,
  IssueEventVal as EventVal,
  IssueSource as Source,
  IssueHandedFrom as HandedFrom,
  IssueStoppedAgent as StoppedAgent,
  IssueBypass as Bypass,
  QueueRemoval,
  IssueTimelineItem as TimelineItem,
  IssueTimelineCursor as TimelineCursor,
  IssueTimelineWindow as TimelineWindow,
  IssueViewerAction as ViewerAction,
  IssueAllowance as Allowance,
  IssueViewer as Viewer,
  IssuePicker as Picker,
  IssuePageRead as PageRead,
  IssueLists as Lists,
  IssuePageParams as PageParams,
  IssueReactionsQuery as ReactionsQuery,
  IssueCounts as Counts,
  IssueList as List,
  IssueLinkFacts as LinkFacts,
  IssueRestore as Restore,
};
export {
  SUBSCRIBED_BY,
  NOBODY,
  MAX_ASSIGNEES,
  MAX_BODY,
  MAX_ITEM,
  MAX_LABELS,
  MAX_LINK_NUMBERS,
  MAX_TEXTS,
  MAX_SUB_DEPTH,
  TYPES_HELD_MS,
  MAX_SUB_ISSUES,
  MAX_DEPENDENCIES,
  MAX_LOOP_WALK,
  NO_DEPENDENCIES,
  MAX_TITLE,
  REACTIONS,
  SIMILAR_MAX,
  SIMILAR_READ,
  SIMILAR_AMONG,
  TIMELINE_BYTES,
  parseTimelineCursor,
  TIMELINE_HEAD,
  TIMELINE_SLICE,
  TIMELINE_TAIL,
};
