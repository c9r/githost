// Repo's values as its routes answer them: one per type, with the edge cases a mapper has to
// handle (a draft pull, a merged one, one whose fork was deleted, a run with jobs, a release with
// assets, a delivery that was cut). @githost/github-shapes codes against these, and they're the
// response half of the contract fixtures. Typed, so a change to a type fails here first.
import type * as Ci from "../../src/ci/ci.ts";
import type * as Events from "../../src/events/events.ts";
import type * as Issues from "../../src/issues/issues.ts";
import type * as Pulls from "../../src/pulls/pulls.ts";
import type * as Releases from "../../src/releases/releases.ts";
import type * as Repo from "../../src/repo/repo.ts";
import type * as Webhooks from "../../src/webhooks/webhooks.ts";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const OWNER: Repo.Actor = { accountId: 11, ownerId: null };
const AGENT: Repo.Actor = { accountId: 44, ownerId: 11 };
const CONTRIBUTOR: Repo.Actor = { accountId: 22, ownerId: null };
const OID_A = "a".repeat(40);
const OID_B = "b".repeat(40);
const OID_M = "c".repeat(40);

const repo: Repo.Val = {
  repoId: 1001,
  ownerId: 11,
  tenantId: 11,
  name: "web",
  description: "The website",
  homepage: null,
  visibility: "public",
  defaultBranch: "main",
  state: "live",
  generation: 0,
  parentId: null,
  settings: {
    hasIssues: true,
    hasProjects: true,
    hasWiki: false,
    archived: false,
    allowMergeCommit: true,
    allowSquashMerge: true,
    allowRebaseMerge: true,
    allowAutoMerge: false,
    deleteBranchOnMerge: false,
    publicStatuses: false,
    secretScanningPushProtection: true,
  },
  version: "7",
  createdAt: T0,
  updatedAt: T0 + 1000,
  pushedAt: T0 + 2000,
  wikiOf: null,
  wikiId: null,
};

const fork: Repo.Val = {
  ...repo,
  repoId: 1002,
  ownerId: 22,
  tenantId: 22,
  parentId: 1001,
  version: "1",
};

const bug: Issues.LabelVal = {
  repoId: 1001,
  labelId: 1,
  name: "bug",
  color: "d73a4a",
  description: "Something isn't working",
  isDefault: true,
};

const milestone: Issues.MilestoneVal = {
  repoId: 1001,
  number: 1,
  title: "v1",
  description: null,
  dueOn: null,
  state: "open",
  creator: OWNER,
  openIssues: 1,
  closedIssues: 0,
  createdAt: T0,
  updatedAt: T0,
  closedAt: null,
};

const issue: Issues.Val = {
  repoId: 1001,
  number: 1,
  title: "The header overlaps on narrow screens",
  body: "Steps: open on a phone.",
  author: CONTRIBUTOR,
  authorRelation: "contributor",
  isPull: false,
  state: "open",
  stateReason: null,
  locked: false,
  lockReason: null,
  labels: [bug],
  assignees: [11],
  milestone,
  comments: 1,
  reactions: {
    total: 1,
    counts: {
      "+1": 1,
      "-1": 0,
      laugh: 0,
      confused: 0,
      heart: 0,
      hooray: 0,
      rocket: 0,
      eyes: 0,
    },
  },
  createdAt: T0,
  updatedAt: T0 + 500,
  closedAt: null,
  closedBy: null,
  mergedAt: null,
  parent: null,
  parentElsewhere: null,
  subIssues: { total: 0, completed: 0 },
  dependencies: {
    blockedBy: 0,
    blocking: 0,
    totalBlockedBy: 0,
    totalBlocking: 0,
  },
  type: null,
  version: "3",
};

const comment: Issues.CommentVal = {
  repoId: 1001,
  commentId: 1,
  issue: 1,
  author: AGENT,
  authorRelation: "collaborator",
  body: "Reproduced on 390 px.",
  reactions: {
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
  },
  createdAt: T0 + 100,
  updatedAt: null,
  version: "1",
};

const pullIssue = (
  number: number,
  state: Issues.State,
  author: Repo.Actor,
): Issues.Val => ({
  ...issue,
  number,
  isPull: true,
  title: "Wrap the header",
  author,
  state,
  labels: [],
  assignees: [],
  milestone: null,
  comments: 0,
  closedAt: state === "closed" ? T0 + 3000 : null,
  closedBy: state === "closed" ? OWNER : null,
  authorRelation: "owner",
});

const draftPull: Pulls.Val = {
  repoId: 1001,
  number: 2,
  head: { ref: "wrap-header", oid: OID_B, repoId: 1001, goneAt: null },
  headCopy: null,
  base: { ref: "main", oid: OID_A, repoId: 1001 },
  draft: true,
  maintainerCanModify: false,
  issue: pullIssue(2, "open", AGENT),
  merged: null,
  mergeable: "clean",
  rebaseable: true,
  reviewState: "none",
  waitingOn: { kind: "author", accounts: [44] },
  requestedReviewers: [],
  requestedTeams: [],
  autoMerge: null,
  authorRelation: "owner",
  commits: null,
  additions: 12,
  deletions: 3,
  changedFiles: 2,
  reviewComments: 0,
  revision: 1,
  queue: null,
  queueEntry: null,
  queueRequired: false,
  sessions: [{ sessionId: "s-1", agentId: 44, attachedAt: T0 }],
  sessionsTotal: 1,
  version: "2",
};

const mergedPull: Pulls.Val = {
  ...draftPull,
  number: 3,
  draft: false,
  issue: { ...pullIssue(3, "closed", AGENT), mergedAt: T0 + 3000 },
  merged: { at: T0 + 3000, by: OWNER, oid: OID_M, method: "squash" },
  reviewState: "approved",
  waitingOn: { kind: "nobody", accounts: [] },
  sessions: null,
  sessionsTotal: null,
};

/** A pull from a fork whose repository was deleted under it: head.goneAt set, still open. */
const deletedHeadPull: Pulls.Val = {
  ...draftPull,
  number: 4,
  draft: false,
  head: { ref: "patch-1", oid: OID_B, repoId: 1002, goneAt: T0 + 4000 },
  headCopy: { oid: OID_B, missing: null },
  issue: pullIssue(4, "open", CONTRIBUTOR),
  mergeable: "unknown",
  reviewState: "changes_requested",
  waitingOn: { kind: "author", accounts: [22] },
  authorRelation: "first-time",
  sessions: null,
  sessionsTotal: null,
};

const review: Pulls.ReviewVal = {
  repoId: 1001,
  reviewId: 1,
  pull: 4,
  author: OWNER,
  authorRelation: "owner",
  state: "CHANGES_REQUESTED",
  body: "Please add a test.",
  commitOid: OID_B,
  revision: 1,
  submittedAt: T0 + 3500,
  delegatedBy: [],
  version: "1",
};

const run: Ci.RunVal = {
  repoId: 1001,
  runId: 1,
  workflowId: 1,
  workflowPath: ".githost/workflows/ci.yml",
  workflowName: "CI",
  workflowState: "active",
  runNumber: 12,
  attempt: 1,
  title: "Wrap the header",
  event: "pull_request",
  headOid: OID_B,
  headBranch: "wrap-header",
  actor: AGENT,
  triggeringActor: AGENT,
  status: "completed",
  conclusion: "failure",
  suiteId: 1,
  cancelRequested: false,
  canceled: null,
  approved: null,
  noSecrets: null,
  dispatch: null,
  pulls: [2],
  createdAt: T0,
  updatedAt: T0 + 60_000,
  startedAt: T0 + 1000,
  version: "9",
};

const job = (
  checkId: number,
  name: string,
  conclusion: Ci.Conclusion,
): Ci.CheckVal => ({
  repoId: 1001,
  checkId,
  kind: "job",
  runId: 1,
  attempt: 1,
  suiteId: 1,
  key: name,
  needs: name === "test" ? ["lint"] : [],
  headOid: OID_B,
  headBranch: "wrap-header",
  name,
  status: "completed",
  conclusion,
  steps: [
    {
      number: 1,
      name: "Set up job",
      status: "completed",
      conclusion: "success",
      startedAt: T0 + 1000,
      completedAt: T0 + 2000,
    },
    {
      number: 2,
      name: "Run tests",
      status: "completed",
      conclusion,
      startedAt: T0 + 2000,
      completedAt: T0 + 50_000,
    },
  ],
  startedAt: T0 + 1000,
  completedAt: T0 + 50_000,
  creator: AGENT,
  detailsUrl: null,
  externalId: null,
  output: {
    title: null,
    summary: null,
    text: null,
    annotations: conclusion === "failure" ? 2 : 0,
    annotationsDropped: 0,
  },
  log: "stored",
  annotationsExpiredAt: null,
  logExpiresAt: T0 + 90 * 86_400_000,
  logParts: 0,
  workflowName: "CI",
  runEvent: "pull_request",
  summaryBytes: null,
  cause: null,
  waitsFor: null,
  createdAt: T0,
  updatedAt: T0 + 50_000,
  version: "4",
});

/** A run with its jobs: one passed, one failed. */
const runJobs: readonly Ci.CheckVal[] = [
  job(1, "lint", "success"),
  job(2, "test", "failure"),
];

const status: Ci.StatusVal = {
  repoId: 1001,
  statusId: 1,
  oid: OID_B,
  context: "deploy/preview",
  state: "success",
  description: "Preview ready",
  targetUrl: "https://preview.example/2",
  creator: AGENT,
  createdAt: T0,
  updatedAt: T0,
};

const release: Releases.Val = {
  repoId: 1001,
  releaseId: 1,
  tag: "v1.0.0",
  target: "main",
  name: "v1.0.0",
  body: "First release.",
  draft: false,
  prerelease: false,
  author: OWNER,
  assets: [
    {
      repoId: 1001,
      assetId: 1,
      releaseId: 1,
      name: "web-1.0.0.tar.gz",
      label: null,
      contentType: "application/gzip",
      bytes: 123_456,
      state: "uploaded",
      uploader: OWNER,
      downloads: 3,
      createdAt: T0,
      updatedAt: T0,
    },
    {
      repoId: 1001,
      assetId: 2,
      releaseId: 1,
      name: "checksums.txt",
      label: "Checksums",
      contentType: "text/plain",
      bytes: 0,
      state: "uploading",
      uploader: OWNER,
      downloads: 0,
      createdAt: T0,
      updatedAt: T0,
    },
  ],
  createdAt: T0,
  publishedAt: T0 + 100,
  neverLatest: false,
  version: "2",
};

const webhook: Webhooks.Val = {
  repoId: 1001,
  webhookId: 1,
  name: "web",
  active: true,
  events: ["push", "pull_request"],
  config: {
    url: "https://hooks.example/githost",
    contentType: "json",
    insecureSsl: false,
    hasSecret: true,
  },
  lastResponse: { code: 200, status: "active", message: "OK" },
  createdAt: T0,
  updatedAt: T0,
  version: "1",
};

/** A delivery whose request body was longer than what's stored: cut, and not redeliverable. */
const delivery: Webhooks.DeliveryVal = {
  repoId: 1001,
  deliveryId: 1,
  guid: "0b1c2d3e-0000-4000-8000-000000000001",
  webhookId: 1,
  event: "push",
  action: null,
  eventSeq: 42,
  redelivery: false,
  statusCode: 200,
  status: "OK",
  durationMs: 87,
  deliveredAt: T0 + 5000,
  attempt: 1,
  request: {
    headers: { "X-GitHub-Event": "push" },
    payload: '{"ref":"refs/heads/main"',
    cut: 2_000_000,
  },
  response: {
    headers: { "content-type": "text/plain" },
    payload: "ok",
    cut: null,
  },
  redeliverable: false,
};

const event: Events.Val = {
  seq: 42,
  type: "refs.pushed",
  actor: OWNER,
  subject: { kind: "ref", id: "refs/heads/main" },
  payload: { ref: "refs/heads/main", old: OID_A, new: OID_M, forced: false },
  mentions: [44],
  at: T0 + 3000,
};

export {
  repo,
  fork,
  bug,
  milestone,
  issue,
  comment,
  draftPull,
  mergedPull,
  deletedHeadPull,
  review,
  run,
  runJobs,
  status,
  release,
  webhook,
  delivery,
  event,
};
