// The issues and pulls aspects' contract fixtures: one per kind of caller and answer the fronts rely
// on. The world is repo.ts's: personRepo (`r501`) public and owned by person, with main at MAIN.
// Its replay seeds issue 1 (person's, labeled bug) and pull 2 (agent's, wrap-header into main).
import type { VersionSummary } from "@githost/lib/versions";
import type * as Issues from "../../src/issues/issues.ts";
import type * as Merge from "../../src/merge/merge.ts";
import type * as Pulls from "../../src/pulls/pulls.ts";
import type * as Repo from "../../src/repo/repo.ts";
import { ACCOUNTS, REPOS, type Fixture } from "./fixture.ts";

const personRepo = {
  class: "RepoDomain",
  name: "r" + String(REPOS.personRepo),
};

const MAIN = "a".repeat(40);
const HEAD = "d".repeat(40);
const FOOTER = "e".repeat(40);

const none: Issues.ReactionCounts = {
  total: 0,
  counts: {
    "+1": 0,
    "-1": 0,
    laugh: 0,
    confused: 0,
    heart: 0,
    hooray: 0,
    rocket: 0,
    eyes: 0,
  },
};

const signIn: Issues.Allowance = {
  allowed: false,
  reason: "You're not signed in.",
  hint: "Sign in to take part.",
};

const person: Repo.Actor = { accountId: ACCOUNTS.person, ownerId: null };
const agent: Repo.Actor = {
  accountId: ACCOUNTS.agent,
  ownerId: ACCOUNTS.person,
};

const bug: Issues.LabelVal = {
  repoId: REPOS.personRepo,
  labelId: 1,
  name: "bug",
  color: "ededed",
  description: null,
  isDefault: false,
};

const issueOne: Issues.Val = {
  repoId: REPOS.personRepo,
  number: 1,
  title: "The header overlaps on narrow screens",
  body: "",
  author: person,
  isPull: false,
  authorRelation: "owner",
  state: "open",
  stateReason: null,
  locked: false,
  lockReason: null,
  labels: [bug],
  assignees: [],
  milestone: null,
  comments: 0,
  reactions: none,
  createdAt: 0,
  updatedAt: 0,
  closedAt: null,
  closedBy: null,
  mergedAt: null,
  version: "1",
};

const pullTwoStored: Pulls.Stored = {
  repoId: REPOS.personRepo,
  number: 2,
  head: {
    ref: "wrap-header",
    oid: HEAD,
    repoId: REPOS.personRepo,
    goneAt: null,
  },
  base: { ref: "main", oid: MAIN, repoId: REPOS.personRepo },
  draft: false,
  maintainerCanModify: false,
  issue: {
    ...issueOne,
    number: 2,
    title: "Wrap the header",
    author: agent,
    isPull: true,
    authorRelation: "collaborator",
    labels: [],
  },
  merged: null,
  mergeable: "unknown",
  rebaseable: null,
  reviewState: "none",
  waitingOn: { kind: "reviewers", accounts: [] },
  requestedReviewers: [],
  requestedTeams: [],
  authorRelation: "collaborator",
  commits: 0,
  additions: 0,
  deletions: 0,
  changedFiles: 0,
  reviewComments: 0,
  sessions: [],
  version: "1.1",
};

const COLLAB_FIXTURES = {
  anyoneListsOpenIssues: {
    name: "anyone lists a public repository's open issues",
    method: "GET",
    route: "/issues",
    path: "/issues?state=open&limit=30",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: { items: [issueOne], next: null, counts: { open: 1, closed: 0 } },
    match: ["next", "counts"],
  } satisfies Fixture<null, Issues.List<Issues.Val>>,
  anyoneReadsAnIssuePage: {
    name: "anyone reads an issue page, with a middle slice of its timeline, and is told to sign in",
    method: "GET",
    route: "/issues/:number(\\d+)/page",
    path: "/issues/1/page?timeline_from=20",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: {
      issue: issueOne,
      viewer: {
        account: null,
        role: null,
        can: {
          comment: signIn,
          edit: signIn,
          close: signIn,
          triage: signIn,
          lock: signIn,
          react: signIn,
        },
        reactions: [],
      },
      timeline: {
        total: 0,
        head: [],
        middle: { from: 0, items: [] },
        tailFrom: 0,
        tail: [],
      },
      labels: { items: [bug], total: 1 },
      milestones: { items: [], total: 0 },
    },
    // The issue's times and the timeline's events are the Domain's own: checked by shape.
    match: ["viewer", "labels", "milestones"],
  } satisfies Fixture<null, Issues.PageRead>,
  anyoneAsksForLinkFacts: {
    name: "anyone asks which of a page's #n references exist and which are pulls",
    method: "GET",
    route: "/issues/link-facts",
    path: "/issues/link-facts?numbers=1%2C2%2C99",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: {
      issues: [
        { number: 1, pull: false },
        { number: 2, pull: true },
      ],
    },
    match: ["issues"],
  } satisfies Fixture<null, Issues.LinkFacts>,
  theOwnerListsBodyVersions: {
    name: "the owner lists an issue body's prior versions: a literal beside /issues/:number",
    method: "GET",
    route: "/issues/versions",
    path: "/issues/versions?thing=issue%2F1%2Fbody",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 200,
    answer: {
      items: [
        { version: 1, actor: ACCOUNTS.person, reason: "edit", at: 0, bytes: 2 },
      ],
    },
    // A version's time is the Domain's: checked by shape.
    match: [],
  } satisfies Fixture<null, { items: readonly VersionSummary[] }>,
  aPersonOpensAnIssue: {
    name: "a person opens an issue with a label, as its owner",
    method: "POST",
    route: "/issues",
    path: "/issues",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: { title: "The header overlaps on narrow screens", labels: ["bug"] },
    status: 201,
    answer: issueOne,
    match: ["title", "authorRelation", "state", "isPull"],
  } satisfies Fixture<Issues.Create, Issues.Val>,
  aStrangerCantLabel: {
    name: "a stranger's labels are dropped when they open an issue, as GitHub does",
    method: "POST",
    route: "/issues",
    path: "/issues",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: { title: "Typo in README", labels: ["bug"] },
    status: 201,
    answer: {
      ...issueOne,
      number: 3,
      title: "Typo in README",
      author: { accountId: ACCOUNTS.stranger, ownerId: null },
      authorRelation: "none",
      labels: [],
    },
    match: ["labels", "authorRelation"],
  } satisfies Fixture<Issues.Create, Issues.Val>,
  anAgentComments: {
    name: "an agent comments on an issue",
    method: "POST",
    route: "/issues/:number(\\d+)/comments",
    path: "/issues/1/comments",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: { body: "Reproduced on 390 px.", mentions: [] },
    status: 201,
    answer: {
      repoId: REPOS.personRepo,
      commentId: 1,
      issue: 1,
      author: agent,
      authorRelation: "collaborator",
      body: "Reproduced on 390 px.",
      reactions: none,
      createdAt: 0,
      updatedAt: null,
      version: "1",
    },
    match: ["issue", "author", "body"],
  } satisfies Fixture<
    { body: string; mentions: readonly number[] },
    Issues.CommentVal
  >,
  aReaderCantReadAnothersCommentHistory: {
    name: "a reader asks for another person's comment history and finds nothing",
    method: "GET",
    route: "/issues/versions",
    path: "/issues/versions?thing=comment%2F1",
    object: personRepo,
    caller: { kind: "seal", as: "stranger" },
    body: null,
    status: 404,
    answer: { type: "not-found", message: "no such thing comment/1" },
    match: [],
  } satisfies Fixture<null, { items: readonly VersionSummary[] }>,
  theOwnerRestoresABody: {
    name: "the owner restores an issue body's prior version",
    method: "POST",
    route: "/issues/versions/restore",
    path: "/issues/versions/restore",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: { thingId: "issue/1/body", version: 1 },
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<Issues.Restore, null>,
  anAgentOpensAPull: {
    name: "an agent opens a pull request: its issue part takes the next number",
    method: "POST",
    route: "/pulls",
    path: "/pulls",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: {
      title: "Trim the footer",
      head: { ref: "trim-footer", oid: FOOTER, repoId: REPOS.personRepo },
      base: { ref: "main", oid: MAIN, repoId: REPOS.personRepo },
    },
    status: 201,
    answer: {
      ...pullTwoStored,
      number: 5,
      head: { ...pullTwoStored.head, ref: "trim-footer", oid: FOOTER },
      issue: { ...pullTwoStored.issue, number: 5, title: "Trim the footer" },
    },
    // Its number is the next of the one sequence, whatever the fixtures before it opened.
    match: ["draft", "waitingOn", "head"],
  } satisfies Fixture<Pulls.Create, Pulls.Stored>,
  theOwnerApproves: {
    name: "the owner approves an agent's pull request",
    method: "POST",
    route: "/pulls/:number(\\d+)/reviews",
    path: "/pulls/2/reviews",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: { event: "APPROVE" },
    status: 201,
    answer: {
      repoId: REPOS.personRepo,
      reviewId: 1,
      pull: 2,
      author: person,
      authorRelation: "owner",
      state: "APPROVED",
      body: "",
      commitOid: HEAD,
      submittedAt: 0,
      delegatedBy: [],
      version: "1",
    },
    match: ["state", "commitOid"],
  } satisfies Fixture<Pulls.ReviewCreate, Pulls.ReviewVal>,
  theAuthorCantApprove: {
    name: "an agent can't approve its own pull request",
    method: "POST",
    route: "/pulls/:number(\\d+)/reviews",
    path: "/pulls/2/reviews",
    object: personRepo,
    caller: { kind: "seal", as: "agent" },
    body: { event: "APPROVE" },
    status: 422,
    answer: {
      type: "validation",
      message: "you can't approve or request changes on your own pull request",
    },
    match: ["type"],
  } satisfies Fixture<Pulls.ReviewCreate, Pulls.ReviewVal>,
  aCommitsPulls: {
    name: "a commit's pull requests, for the commit page",
    method: "GET",
    route: "/commits/:oid/pulls",
    path: "/commits/" + HEAD + "/pulls",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: { items: [pullTwoStored] },
    // The pull's times and versions are the Domain's: checked by shape.
    match: [],
  } satisfies Fixture<null, { items: readonly Pulls.Stored[] }>,
  anyoneReadsTheMergeBox: {
    name: "anyone reads a pull's merge box: the gate, with nothing they may do",
    method: "GET",
    route: "/pulls/:number(\\d+)/merge",
    path: "/pulls/2/merge",
    object: personRepo,
    caller: { kind: "anonymous" },
    body: null,
    status: 200,
    answer: {
      gate: {
        number: 2,
        pattern: null,
        approvals: [],
        required: 0,
        strict: false,
        checked: false,
        head: HEAD,
        tip: null,
        bypassed: [],
        blockers: [],
        failing: [],
        mergeableState: "unknown",
        methods: null,
      },
      allowed: ["merge", "squash", "rebase"],
      autoMerge: null,
      canMerge: false,
      canAutoMerge: false,
    },
    // The gate is the world's (its approvals, its tip): checked by shape.
    match: ["allowed", "autoMerge", "canMerge", "canAutoMerge"],
  } satisfies Fixture<null, Merge.MergeBox>,
  autoMergeIsOffHere: {
    name: "auto-merge can't be turned on where the repository doesn't allow it",
    method: "PUT",
    route: "/pulls/:number(\\d+)/auto-merge",
    path: "/pulls/2/auto-merge",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: { method: "squash" },
    status: 422,
    answer: {
      type: "validation",
      message: "auto-merge is turned off for this repository",
    },
    match: ["type", "message"],
  } satisfies Fixture<Merge.AutoMergeEnable, Pulls.AutoMerge>,
  theOwnerTurnsOffAutoMerge: {
    name: "turning auto-merge off when it's off is a no-op",
    method: "DELETE",
    route: "/pulls/:number(\\d+)/auto-merge",
    path: "/pulls/2/auto-merge",
    object: personRepo,
    caller: { kind: "seal", as: "person" },
    body: null,
    status: 204,
    answer: null,
    match: [],
  } satisfies Fixture<null, null>,
};

export { COLLAB_FIXTURES };
