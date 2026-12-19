// The tool table (design/mcp.md, "Tools"): every tool declares a purpose and a bound of at most MAX_TOOL_BOUND,
// a call makes at most its bound in client calls (counted by the fakes), tools/list lists only the
// registered tools a caller's kind sees, and each registered tool against fakes of its clients:
// what it sends, with which claims, and what it answers.
import { describe, expect, it } from "vitest";
import { MAX_TOOL_BOUND } from "../src/routes.ts";
import {
  AGENT_TOOLS,
  ALL_TOOLS,
  CONNECTOR_TOOLS,
  PLUGIN_ONLY,
  SUPERVISOR_TOOLS,
  VIEW_TOOLS,
} from "../src/tools/tools.ts";
import { type Tool, named, object } from "../src/tools/tool.ts";
import type * as Account from "@githost/auth/account";
import type { CodeActions, CodeDiffFile } from "@githost/engine/contract";
import type * as Agents from "@githost/auth/agents";
import type * as Budget from "@githost/auth/budget";
import { CREDENTIAL_FIXTURES } from "@githost/auth/fixtures/credential";
import type * as Goal from "@githost/auth/goal";
import type * as Session from "@githost/auth/session";
import type * as Commits from "@githost/repo/commits";
import type * as Inbox from "@githost/repo/inbox";
import type * as Issues from "@githost/repo/issues";
import type * as Merge from "@githost/repo/merge";
import type * as MergeQueue from "@githost/repo/merge-queue";
import type * as Overlaps from "@githost/repo/overlaps";
import type * as Projects from "@githost/repo/projects";
import type { CodeAnswered, Refused } from "@githost/repo/packs";
import type * as Pulls from "@githost/repo/pulls";
import type * as Reads from "@githost/repo/reads";
import type * as Record_ from "@githost/repo/record";
import type * as Refs from "@githost/repo/refs";
import type * as Repo from "@githost/repo/repo";
import type * as Said from "@githost/repo/said";
import type * as Tenant from "@githost/repo/tenant";
import type * as Watches from "@githost/repo/watches";
import { parseDelivery } from "../../../plugins/githost/hooks/register.ts";
import {
  AGENT,
  claimAt,
  DIRECTORY,
  NO_CONTENT,
  fakeWorld,
  PERSON,
  type Answer,
  type Sent,
} from "./fakes.ts";
import { at, callTool, rpc } from "./rpc.ts";
import { reads } from "@githost/directory/read";
import type { Principal } from "@githost/lib/claims";
import { around, aroundView } from "../src/tools/around-kit.ts";
import { matchRoute } from "../../repo/src/route-guard.ts";
import { OBJECT_ROUTES, SERVICE_ROUTES } from "../../repo/src/routes.ts";
import { ACCOUNT_ROUTES } from "../../auth/src/routes.ts";

/** The readable read when every owner answered. */
const ALL_READ = { asOf: 0, unread: { names: [], ids: [] } };

/** Each route table mcp calls, by the fakes' name for it, and who opens its claims. */
const CALLED: Readonly<
  Record<
    string,
    {
      readonly opens: "repo" | "auth";
      readonly routes: typeof SERVICE_ROUTES;
    }
  >
> = {
  repo: { opens: "repo", routes: OBJECT_ROUTES["RepoDomain"] ?? [] },
  tenant: { opens: "repo", routes: OBJECT_ROUTES["TenantDomain"] ?? [] },
  inbox: { opens: "repo", routes: OBJECT_ROUTES["InboxDomain"] ?? [] },
  project: { opens: "repo", routes: OBJECT_ROUTES["ProjectDomain"] ?? [] },
  reads: { opens: "repo", routes: SERVICE_ROUTES },
  account: { opens: "auth", routes: ACCOUNT_ROUTES },
};

/**
 * Which of `calls` the route they reach would refuse for their claim's purpose, and the purposes
 * checked: the fakes answer whatever the claim.
 */
async function refusedOf(
  tool: string,
  calls: readonly Sent[],
): Promise<{ readonly refused: string[]; readonly checked: Set<string> }> {
  const refused: string[] = [];
  const checked = new Set<string>();
  for (const c of calls) {
    const called = CALLED[c.to];
    if (called === undefined) continue;
    const { purpose } = await claimAt(c, called.opens);
    const [path = ""] = c.path.split("?");
    const { route } = matchRoute(called.routes, c.method, path);
    checked.add(c.to);
    if (
      !route.accepts.some(
        (a) =>
          a.kind === "service" &&
          a.iss.includes("mcp") &&
          a.purpose === purpose,
      )
    )
      refused.push(`${tool}: ${route.method} ${route.path} as ${purpose}`);
  }
  return { refused, checked };
}

/** Arguments each registered tool can run with. */
const VALID_ARGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
  {
    repos: { limit: 30 },
    create_repository: { name: "atlas", owner: "hubot" },
    // A #7 alone: the goal's repository's, so every call it may make.
    status: { text: "Moving the carriers (#7)" },
    statuses: { agent: "mona/scout" },
    timeline: {},
    remove_status: { id: 4, agent: "mona/scout", repo: "mona/kiosk" },
    record: { repo: "mona/kiosk" },
    project: { repo: "mona/kiosk", path: "web" },
    projects: { owner: "mona" },
    project_view: { owner: "mona", number: 1, view: 1 },
    project_archived: { owner: "mona", number: 1, query: "plan" },
    project_add_item: {
      owner: "mona",
      number: 1,
      repo: "mona/kiosk",
      issue: 7,
    },
    project_set_item: {
      owner: "mona",
      number: 1,
      item: 3,
      values: { Status: "Done", Points: 3 },
    },
    project_add_field: {
      owner: "mona",
      number: 1,
      name: "Target date",
      type: "date",
    },
    project_save_view: {
      owner: "mona",
      number: 1,
      view: 1,
      layout: "board",
      group_by: "Status",
      sort: [{ field: "Points", direction: "desc" }],
      slice_by: null,
      sums: { fields: ["Points"], count: true },
      after: 0,
    },
    notifications: { reason: "watch", all: true },
    read_notification: { id: "7" },
    ack_delivery: { id: "d-1" },
    take_delivery: {},
    waiting_delivery: {},
    send: { to: ["hubot", "mona/scout"], text: "the build is green" },
    receipts: { messages: [{ to: "mona/scout", id: "m-1" }] },
    whoami: {},
    report_usage: { session: "0123456789abcdef0123", turns: [] },
    begin_session: {
      native_id: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
      machine_id: "0b5e2a4c-6f1d-4e8a",
      machine_name: "laptop",
    },
    end_session: { session: "0123456789abcdef0123", how: "away" },
    append_transcript: { session: "0123456789abcdef0123", offset: 0, text: "" },
    status_since: {},
    turn_end: {},
    turn_rest: { version: 1, as: "idle" },
    watches: {},
    watch: { repo: "mona/kiosk", id: "agents", paths: ["**/AGENTS.md"] },
    unwatch: { repo: "mona/kiosk", id: "agents" },
    issues: { repo: "mona/kiosk", assignee: "hubot", labels: ["bug"] },
    issue: { repo: "mona/kiosk", number: 7 },
    open_issue: { repo: "mona/kiosk", title: "Flaky", assignees: ["hubot"] },
    update_issue: { repo: "mona/kiosk", number: 7, state: "closed" },
    comment: { repo: "mona/kiosk", number: 7, markdown: "on it" },
    edit_comment: { repo: "mona/kiosk", comment: 9, markdown: "done" },
    delete_comment: { repo: "mona/kiosk", comment: 9 },
    pull_request: { repo: "mona/kiosk", number: 7 },
    open_pull_request: {
      repo: "mona/kiosk",
      head: "hubot:fix",
      base: "main",
      title: "Fix",
    },
    update_pull_request: { repo: "mona/kiosk", number: 7, base: "next" },
    review_pull_request: {
      repo: "mona/kiosk",
      number: 7,
      event: "APPROVE",
    },
    merge_pull_request: { repo: "mona/kiosk", number: 7, sha: "a".repeat(40) },
    cancel_merge: { repo: "mona/kiosk", number: 7 },
    start_agent: {
      agent: "scout",
      goal: { repo: "mona/kiosk", number: 7 },
      message: "go",
    },
    agents: {},
    agent: { agent: "mona/scout" },
    set_goal: { agent: "scout", goal: null },
    goal_done: { evidence: [{ kind: "pull_request", ref: "mona/kiosk#8" }] },
    answer_goal: { agent: "scout", answer: "not_yet", reason: "It's slow." },
    cancel_session: { agent: "scout" },
    suspend_agent: { agent: "scout", reason: "looping" },
    unsuspend_agent: { agent: "scout" },
    remove_folder: { agent: "scout", path: "program/.git" },
    set_grant: {
      agent: "scout",
      grant: { permissions: { issues: "write" }, repositories: "all" },
    },
    renew_agent: { agent: "scout" },
    retire_agent: { agent: "scout" },
    reassign: { agent: "scout", to: "mona/lookout" },
    adopt: { agent: "scout" },
    transcript: { agent: "scout" },
    budget: { agent: "scout" },
    fund: { agent: "scout", amount_usd: 2 },
    set_budget: { agent: "scout", budget_usd: 3, was_usd: 5 },
    read_file: { repo: "mona/kiosk", path: "README.md" },
    list_tree: { repo: "mona/kiosk", path: "src", limit: 10 },
    log: { repo: "mona/kiosk", path: "src", limit: 5 },
    compare: { repo: "mona/kiosk", base: "main", head: "fix" },
    search: { repo: "mona/kiosk", query: "kiosk" },
    pull_files: { repo: "mona/kiosk", number: 7 },
    board: { repo: "mona/kiosk", path: "projects/web" },
    schema: { repo: "mona/kiosk" },
    promote: { repo: "mona/kiosk", number: 7, item: "Do it" },
    overlaps: { repo: "mona/kiosk", ref: "fix" },
    session: {},
    program_status: { repo: "mona/kiosk" },
    show_project: { repo: "mona/kiosk", project: "app" },
    show_open: {},
    view_mark_seen: { thing: "record:501/app", at: 1 },
    commit_files: {
      repo: "mona/kiosk",
      message: "Note",
      edits: [{ path: "NOTES.md", content: "hi", base: null }],
    },
    save_wiki_page: {
      repo: "mona/kiosk",
      page: "Home",
      content: "# Kiosk",
      base: null,
    },
    wiki_pages: { repo: "mona/kiosk" },
    archived_refs: { repo: "mona/kiosk", ref: "refs/heads/scratch" },
    remove_archived: {
      repo: "mona/kiosk",
      archive: "refs/archive/heads/scratch/20261216T200000Z-7",
    },
  };

/** The connector's own `record`: an agent has another tool of that name. */
const CONNECTOR_ARGS: typeof VALID_ARGS = {
  record: { repo: "mona/kiosk", read: "file", path: "README.md" },
};
const onlyConnectors = (t: Tool): boolean =>
  CONNECTOR_TOOLS.includes(t) &&
  !AGENT_TOOLS.includes(t) &&
  !SUPERVISOR_TOOLS.includes(t);
const argsFor = (t: Tool) =>
  (onlyConnectors(t) ? CONNECTOR_ARGS[t.name] : undefined) ??
  VALID_ARGS[t.name] ??
  {};

const SCOUT = DIRECTORY.agents[0].id;

/** An index file at the root, as the record answers it: what `f` says, and nothing else known. */
const recordFile = (
  f: Pick<Record_.File, "path" | "kind" | "title"> & Partial<Record_.File>,
): Record_.File => ({
  oid: null,
  project: "",
  number: null,
  id: null,
  issue: null,
  front: {},
  state: null,
  branch: null,
  diverged: false,
  added: null,
  changed: null,
  edited: false,
  ...f,
});

/** The record's read of `file`: no comments, history, parent or children; a viewer who may do all. */
const conversation = (file: Record_.FileFull): Record_.Conversation => ({
  file,
  comments: [],
  commentsMore: false,
  commentsTotal: 0,
  history: [],
  parent: null,
  children: null,
  schema: null,
  viewer: { admin: true, write: true, comment: true, triage: true },
});

/** Issue 7 of mona/kiosk, as the Repo answers it: by mona, assigned to her agent scout. */
const ISSUE: Issues.Val = {
  repoId: 501,
  number: 7,
  title: "Flaky",
  body: "It fails on Tuesdays.",
  author: { accountId: 101, ownerId: null },
  version: "v1",
  isPull: false,
  authorRelation: "owner",
  state: "open",
  stateReason: null,
  locked: false,
  lockReason: null,
  labels: [],
  assignees: [SCOUT],
  milestone: null,
  comments: 1,
  reactions: {
    total: 0,
    counts: {
      "+1": 0,
      "-1": 0,
      laugh: 0,
      hooray: 0,
      confused: 0,
      heart: 0,
      rocket: 0,
      eyes: 0,
    },
  },
  createdAt: Date.UTC(2026, 11, 1),
  updatedAt: Date.UTC(2026, 11, 2),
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
};

const COMMENT: Issues.CommentVal = {
  repoId: 501,
  commentId: 9,
  issue: 7,
  author: { accountId: 102, ownerId: null },
  body: "Seen it too.",
  version: "v1",
  authorRelation: "none",
  reactions: ISSUE.reactions,
  createdAt: Date.UTC(2026, 11, 2),
  updatedAt: null,
};

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

/** Pull request 7 of mona/kiosk: scout's branch `fix`, waiting on hubot's review. */
const PULL: Pulls.Stored = {
  repoId: 501,
  number: 7,
  head: { ref: "fix", oid: HEAD, repoId: 501, goneAt: null },
  headCopy: null,
  base: { ref: "main", oid: BASE, repoId: 501 },
  draft: false,
  version: "v1",
  issue: { ...ISSUE, isPull: true, author: { accountId: SCOUT, ownerId: 101 } },
  maintainerCanModify: true,
  merged: null,
  mergeable: "clean",
  rebaseable: true,
  reviewState: "none",
  waitingOn: { kind: "reviewers", accounts: [102] },
  requestedReviewers: [102],
  requestedTeams: [],
  authorRelation: "owner",
  commits: 1,
  additions: 3,
  deletions: 1,
  changedFiles: 1,
  reviewComments: 0,
  revision: 1,
  sessions: null,
  sessionsTotal: null,
};

/** hubot's review of #7, given on an older head, and the line comment it carried. */
const SENT_BACK: Pulls.ReviewVal = {
  repoId: 501,
  reviewId: 3,
  pull: 7,
  author: { accountId: 102, ownerId: null },
  authorRelation: "member",
  state: "CHANGES_REQUESTED",
  body: "Keep the old name as an alias.",
  commitOid: BASE,
  revision: 1,
  submittedAt: Date.UTC(2026, 11, 3),
  delegatedBy: [],
  version: "v1",
};
const lineComment = (
  commentId: number,
  accountId: number,
  body: string,
): Pulls.ReviewCommentVal => ({
  repoId: 501,
  commentId,
  pull: 7,
  threadResolved: false,
  reviewId: commentId === 1 ? 3 : null,
  author: { accountId, ownerId: null },
  authorRelation: "member",
  body,
  path: "src/name.ts",
  line: null,
  side: "RIGHT",
  startLine: null,
  startSide: null,
  commitOid: BASE,
  originalCommitOid: BASE,
  originalLine: 12,
  originalStartLine: null,
  diffHunk: "@@ -1 +1 @@",
  inReplyTo: commentId === 1 ? null : 1,
  reactions: ISSUE.reactions,
  createdAt: Date.UTC(2026, 11, 3),
  updatedAt: null,
  version: "v1",
});
/** A thread longer than one answer shows: its first comment and twelve replies. */
const THREAD: Pulls.ReviewThreadVal = {
  threadId: 1,
  pull: 7,
  path: "src/name.ts",
  resolved: {
    at: Date.UTC(2026, 11, 4),
    by: { accountId: 101, ownerId: null },
  },
  outdated: true,
  comments: [
    lineComment(1, 102, "This breaks callers."),
    ...Array.from({ length: 12 }, (_, i) =>
      lineComment(i + 2, SCOUT, "Reply " + String(i + 1)),
    ),
  ],
  more: false,
  replies: 12,
};

/** What auth's Account answers scout's whoami: its row, a live session on issue 7, its budget. */
const WHO: Account.WhoAmI = {
  account: {
    accountId: SCOUT,
    login: "mona/scout",
    name: "Scout",
    siteAdmin: false,
    type: "Bot",
    ownerId: 101,
    bio: "",
    createdAt: 1,
    revokedAt: null,
    retiredAt: null,
    placeholder: false,
  },
  session: {
    id: "0123456789abcdef0123",
    runner: "laptop",
    runnerOwnerId: 101,
    harness: "claude-code",
    state: "running",
    since: Date.UTC(2026, 11, 3),
    startedAt: Date.UTC(2026, 11, 3),
    startedBy: 101,
    goal: { repo: "mona/kiosk", number: 7 },
    message: "Fix the flaky test.",
    renews: null,
    resumes: null,
    resumed: null,
    freshWhy: null,
    nativeId: null,
    workdir: null,
    endedAt: null,
    endedWhy: null,
    unheardAt: null,
    wakeRefused: null,
    waitsUntil: null,
    remoteControl: false,
    remoteControlUrl: null,
    model: null,
    effort: null,
    modelFrom: null,
    effortFrom: null,
    ran: null,
    failed: null,
    goalSetAt: Date.UTC(2026, 11, 3),
    goalSetBy: 101,
    goalVersion: 0,
    endedBy: null,
    cause: null,
    wokenBy: null,
    wokenAt: null,
    wokenFrom: null,
    kept: null,
    guide: null,
  },
  budget: {
    budget: 10_000_000,
    spent: 2_500_000,
    allotted: 1_000_000,
    unpriced: [],
    exhaustedAt: null,
  },
  grant: {
    version: 3,
    grant: {
      scopes: { contents: "write", issues: "write" },
      repos: "all",
      refs: ["refs/heads/scout/**"],
      paths: null,
      expiresAt: null,
      makesRepos: false,
    },
  },
};

/** auth's Account: whoami, and usage recorded against a spent budget. */
/** scout's live session, as its Account answers it: started by mona. */
const SCOUT_SESSION: Session.View = {
  id: "0123456789abcdef0123",
  runner: "r-1",
  runnerOwnerId: 101,
  harness: "claude-code",
  state: "running",
  since: Date.UTC(2026, 11, 3),
  startedAt: Date.UTC(2026, 11, 3),
  startedBy: 101,
  goal: { repo: "mona/kiosk", number: 7 },
  message: "go",
  renews: null,
  resumes: null,
  resumed: null,
  freshWhy: null,
  nativeId: null,
  workdir: null,
  endedAt: null,
  endedWhy: null,
  unheardAt: null,
  wakeRefused: null,
  waitsUntil: null,
  remoteControl: false,
  remoteControlUrl: null,
  model: null,
  effort: null,
  modelFrom: null,
  effortFrom: null,
  ran: null,
  failed: null,
  goalSetAt: Date.UTC(2026, 11, 3),
  goalSetBy: 101,
  goalVersion: 1,
  endedBy: null,
  cause: null,
  wokenBy: null,
  wokenAt: null,
  wokenFrom: null,
  kept: null,
  guide: null,
};

/** A budget of $5, $1 spent. */
const FIVE_DOLLARS = {
  budget: 5_000_000,
  spent: 1_000_000,
  allotted: 0,
  unpriced: [],
  exhaustedAt: null,
};

/** PUT /grant's grant, as auth stores it: null is none; anything else is read field by field. */
function grantOf(v: unknown): Agents.Grant | null {
  if (typeof v !== "object" || v === null) return null;
  const strings = (x: unknown): string[] | null =>
    Array.isArray(x) && x.every((e) => typeof e === "string") ? x : null;
  const scopes = at(v, "scopes");
  const repos = at(v, "repos");
  const expiresAt = at(v, "expiresAt");
  return {
    scopes:
      typeof scopes === "object" && scopes !== null
        ? Object.fromEntries(
            Object.entries(scopes).filter(
              (e): e is [string, "read" | "write"] =>
                e[1] === "read" || e[1] === "write",
            ),
          )
        : {},
    repos:
      repos === "all"
        ? "all"
        : Array.isArray(repos) && repos.every((e) => typeof e === "number")
          ? repos
          : [],
    refs: strings(at(v, "refs")),
    paths: strings(at(v, "paths")),
    expiresAt: typeof expiresAt === "number" ? expiresAt : null,
    makesRepos: at(v, "makesRepos") === true,
  };
}

/** An agent's goal as its Account answers a set, a claim or a call on it. */
function goalAnswer(s: Sent): Goal.View {
  const cleared = s.path === "/goal" && at(s.body, "goal") === null;
  const called = at(s.body, "verdict") === "done";
  const sentence = at(s.body, "goal", "sentence");
  return {
    goal:
      cleared || called
        ? null
        : {
            sentence: typeof sentence === "string" ? sentence : "Tills open",
            body: "",
            issue: null,
            state: s.path === "/goal/claim" ? "says_done" : "working",
            stateAt: 0,
            setBy: 101,
            setAt: 0,
            version: 2,
            claim: null,
          },
    lastCall: null,
    mayCall: false,
  };
}

/** scout as its owner's Account lists it in the tree: running, on issue 7, with $5. */
const SCOUT_IN_TREE: Agents.TreePage["agents"][number] = {
  key: {
    accountId: SCOUT,
    ownerId: 101,
    name: "scout",
    login: "mona/scout",
    revoked: false,
  },
  displayName: "Scout",
  createdAt: 0,
  creatorId: 101,
  creatorLeft: false,
  session: {
    state: "running",
    since: Date.UTC(2026, 11, 3),
    session: SCOUT_SESSION.id,
  },
  usage: null,
  budget: FIVE_DOLLARS,
  goal: "mona/kiosk#7",
  stop: null,
  changedAt: 0,
  readyForYou: false,
  path: "",
  created: 0,
  depth: 1,
  children: 0,
  mayStart: true,
};

function accountAnswer(s: Sent): Answer {
  if (s.path === "/goal/turn")
    return {
      status: 200,
      body: {
        goal: {
          sentence: "Index the field notes",
          issue: null,
          version: 1,
          state: "working",
        },
      },
    };
  if (s.path === "/goal/rest") return { status: 204, body: null };
  if (s.path === "/whoami") return { status: 200, body: WHO };
  if (s.path === "/session/machine")
    return {
      status: 200,
      body: {
        session: "0123456789abcdef0123",
        transcripts: "unasked",
        again: false,
      },
    };
  if (s.method === "PUT" && s.path.startsWith("/transcripts/"))
    return { status: 200, body: { ok: true } };
  if (s.path === "/session/machine/end") return { status: 204, body: null };
  if (s.path.endsWith("/reassign"))
    return { status: 202, body: { agent: SCOUT, to: SCOUT + 1 } };
  if (s.path === "/creator")
    return {
      status: 200,
      body: {
        accountId: SCOUT,
        creatorId: SCOUT + 1,
        chain: [SCOUT + 1],
      } satisfies Agents.Adopted,
    };
  if (s.path.startsWith("/agents?"))
    return {
      status: 200,
      body: {
        agents: [SCOUT_IN_TREE],
        next: null,
      } satisfies Agents.TreePage,
    };
  if (s.path.startsWith("/session/list"))
    return {
      status: 200,
      body: {
        sessions: [{ ...SCOUT_SESSION, usage: null, renewedBy: null }],
        next: null,
        chosen: { model: null, effort: null },
        prunedBefore: null,
      } satisfies Session.List,
    };
  if (s.path === "/session" && s.method === "DELETE")
    return { status: 204, body: null };
  if (s.path === "/remove" && s.method === "POST")
    return { status: 202, body: { job: "j1" } };
  if (s.path === "/stop" && s.method === "DELETE")
    return { status: 204, body: null };
  if (s.path === "/stop" && s.method === "PUT")
    return {
      status: 200,
      body: {
        stopped: { at: 1_700_000_000_000, by: "mona", why: "" },
        session: null,
      } satisfies Session.Stopped,
    };
  if (s.path === "/retire" && s.method === "POST")
    return { status: 202, body: null };
  if (s.path === "/grant")
    return {
      status: 200,
      body:
        s.method === "PUT"
          ? ({
              grant: grantOf(at(s.body, "grant")),
              version: 3,
            } satisfies Agents.GrantView)
          : ({
              grant: null,
              version: 2,
              covers: null,
              chosen: null,
            } satisfies Agents.GrantAnswer),
    };
  if (s.path.startsWith("/goal"))
    return {
      status: s.path === "/goal/calls" ? 201 : 200,
      body: goalAnswer(s),
    };
  if (s.path === "/session")
    return {
      status: s.method === "POST" ? 201 : 200,
      body: {
        ...SCOUT_SESSION,
      } satisfies Session.View,
    };
  if (s.path.startsWith("/transcripts/"))
    return {
      status: 200,
      body: {
        from: 0,
        text: '{"type":"user"}\n',
        next: null,
        final: false,
      } satisfies Session.TranscriptPage,
    };
  if (s.path.startsWith("/budget?"))
    return {
      status: 200,
      body: {
        state: FIVE_DOLLARS,
        pace: { perHour: 0, lastDay: 0 },
        lowAt: null,
        ledger: [
          {
            id: "fund:3",
            at: Date.UTC(2026, 11, 3),
            kind: "fund",
            amount: 5_000_000,
            by: 101,
            other: null,
            session: null,
            uncached: 0,
            cached: 0,
            output: 0,
            budget: 5_000_000,
            spent: 0,
            allotted: 0,
            before: null,
          },
          {
            id: "spend:2",
            at: Date.UTC(2026, 11, 2),
            kind: "spend",
            amount: 1_000_000,
            by: null,
            other: 102,
            session: "0123456789abcdef0123",
            uncached: 10,
            cached: 20,
            output: 30,
            budget: 5_000_000,
            spent: 1_000_000,
            allotted: 0,
            before: null,
          },
        ],
        next: null,
        funded: [{ by: 101, part: 5_000_000 }],
        spendsFrom: 101,
      } satisfies Budget.View,
    };
  if (s.path === "/budget" && s.method === "PUT")
    return at(s.body, "was") === 5_000_000
      ? {
          status: 200,
          body: {
            set: true,
            state: { ...FIVE_DOLLARS, budget: Number(at(s.body, "budget")) },
            floor: false,
            back: 1_000_000,
            resumed: false,
          } satisfies Budget.SetAnswer,
        }
      : {
          status: 200,
          body: {
            set: false,
            state: FIVE_DOLLARS,
          } satisfies Budget.SetAnswer,
        };
  if (s.path === "/budget/fund")
    return {
      status: 200,
      body: {
        state: {
          ...FIVE_DOLLARS,
          budget: 5_000_000 + Number(at(s.body, "amount")),
        },
        resumed: true,
      } satisfies Budget.Funded,
    };
  if (s.path === "/session/usage")
    return {
      status: 200,
      body: {
        budget: {
          budget: 1_000_000,
          spent: 1_000_000,
          allotted: 0,
          unpriced: [],
          exhaustedAt: 5,
        },
        lowered: { by: 101, at: Date.UTC(2026, 11, 3) },
      } satisfies Session.UsageRecorded,
    };
  return { status: 404, body: { type: "not-found", message: "Not Found" } };
}

/** A head the fake Repo's gate refuses to merge. */
const BLOCKED = "b".repeat(40);
/** The base's tip after the fake Repo merges. */
const MERGED = "c".repeat(40);

/** The gate's one blocker, as the merge box says it. */
const REVIEWS_BLOCKER: Merge.Blocker = {
  rule: "required_pull_request_reviews",
  reason: "1 approving review is required",
  hint: "Ask someone with write access to review it",
  scope: "pull",
};

/** The Repo's answers to the issue, pull and merge tools' calls. */
/** A root record page, as the repository object answers it (one branch past the list). */
const RECORD_COMMIT: Record_.Commit = {
  sha: HEAD,
  subject: "Wrap the header",
  at: Date.UTC(2026, 11, 3),
  author: { accountId: 101, name: "Mona" },
};
const RECORD_PROJECT: Record_.ProjectPage = {
  path: "web",
  name: "web",
  title: null,
  parent: "",
  statusPath: "web/STATUS.md",
  statusLine: "Shipping the header.",
  plan: null,
  last: RECORD_COMMIT,
  authors: [{ accountId: 101, name: "Mona" }],
  branch: null,
  below: 2,
};
const RECORD_STATUS: Record_.Doc = {
  path: "STATUS.md",
  branch: "refs/heads/main",
  markdown: "# Kiosk",
  html: "<h1>Kiosk</h1>",
  truncated: false,
  tooLarge: null,
  last: RECORD_COMMIT,
};
const RECORD: Record_.Summary = {
  pending: false,
  computedAt: Date.UTC(2026, 11, 3),
  config: {
    status: ["STATUS.md"],
    plan: ["PLAN.md"],
    include: [],
    exclude: [],
    branch: "project/{name}",
    issues: "issues",
  },
  ref: "refs/heads/main",
  builtFrom: HEAD,
  configError: null,
  configWarnings: [],
  status: RECORD_STATUS,
  plan: null,
  projectsTruncated: false,
  notes: [],
  branches: [
    {
      name: "refs/heads/wrap",
      sha: HEAD,
      ahead: 2,
      behind: 1000,
      capped: true,
      aheadCapped: false,
      behindCapped: true,
      last: RECORD_COMMIT,
    },
  ],
  branchesTotal: 3,
  branchesTruncated: true,
  activity: [{ ...RECORD_COMMIT, branch: "refs/heads/main", project: "web" }],
  project: null,
  projects: [RECORD_PROJECT],
  projectsTotal: 1,
  projectActivity: [],
  activityMore: false,
  workers: [],
  issues: { assigned: [], assignedMore: false },
};

/** A board's card, as the Repo answers it: an open issue file at the root, with what `c` says. */
const card = (
  c: Pick<Record_.Card, "path" | "title"> & Partial<Record_.Card>,
): Record_.Card => ({
  project: "",
  number: null,
  column: null,
  state: null,
  rank: null,
  assignees: [],
  labels: [],
  changedAt: null,
  branch: null,
  diverged: false,
  comments: 0,
  due: null,
  pastDue: false,
  start: null,
  fields: {},
  parent: null,
  children: null,
  movable: true,
  held: null,
  schema: null,
  ...c,
});

/** A board's column of `count` cards, the first `cards` of them, as the schema lists it. */
const column = (
  value: string,
  count: number,
  cards: readonly Record_.Card[],
): Record_.Column => ({
  value,
  count,
  cards,
  unlisted: false,
  color: null,
  description: null,
  limit: null,
  sums: {},
});

/** A board read whole from a built index, with `b`'s project, columns and the rest it says. */
const board = (
  b: Pick<Record_.Board, "project" | "columns"> & Partial<Record_.Board>,
): Record_.Board => ({
  schema: null,
  due: null,
  pending: false,
  builtFrom: null,
  outside: [],
  outsideMore: false,
  truncated: false,
  query: null,
  description: null,
  columnsEditable: false,
  ...b,
});

/** Status 4 of mona/scout's, as mona/kiosk keeps it: about issue 7 there. */
const SCOUT_STATUS: Said.Val = {
  homeId: 101,
  statusId: 4,
  agentId: 2 ** 40 + 1,
  at: Date.UTC(2026, 11, 3),
  text: "Moving the carriers",
  issue: { number: 7 },
  first: null,
  removed: null,
};

/** A body's string, or `or` for anything else. */
const textOr = <T>(v: unknown, or: T): string | T =>
  typeof v === "string" ? v : or;

/** A body's number, or `or` for anything else. */
const numberOr = (v: unknown, or: number): number =>
  typeof v === "number" ? v : or;

/** A body's strings, or none for anything else. */
const stringsOf = (v: unknown): readonly string[] =>
  Array.isArray(v) ? v.filter((e) => typeof e === "string") : [];

/** A merge method as asked: squash or rebase, or merge for anything else. */
const methodOf = (v: unknown): Pulls.MergeMethod =>
  v === "squash" || v === "rebase" ? v : "merge";

/** A watched thing as asked (`issue/7`); `issue/0` for anything else. */
function thingOf(v: unknown): Watches.Thing {
  const [kind = "", id = ""] = typeof v === "string" ? v.split("/", 2) : [];
  return (kind === "run" ||
    kind === "commit" ||
    kind === "issue" ||
    kind === "pull") &&
    id !== ""
    ? `${kind}/${id}`
    : "issue/0";
}

/** What a viewer may do with an issue, allowed. */
const ALLOWED = { allowed: true, reason: null, hint: null };

/** Issue 7's page, as the Repo answers mona: its one comment, and pickers with nothing in them. */
function issuePage(path: string): Issues.PageRead {
  return {
    issue: ISSUE,
    viewer: {
      account: PERSON.id,
      role: "admin",
      can: {
        comment: ALLOWED,
        edit: ALLOWED,
        close: ALLOWED,
        triage: ALLOWED,
        lock: ALLOWED,
        react: ALLOWED,
      },
      reactions: [],
      subscription: null,
    },
    timeline: {
      total: 1,
      head: [{ kind: "comment", comment: COMMENT }],
      headNext: null,
      // As the Repo answers an offset into a timeline that fits whole: the slice lies between
      // the head and the tail, so it's empty, and the items are the head's.
      middle: path.includes("timeline_from=")
        ? { from: 1, items: [], next: null }
        : null,
      tailFrom: 1,
      tail: [],
    },
    labels: { items: [], total: 0 },
    milestones: { items: [], total: 0 },
    types: [],
    dependencies: { blockedBy: [], blocking: [] },
  };
}

function repoAnswer(s: Sent): Answer {
  // Whether the caller reads the repository, asked when a call ends in an error: they do here.
  if (s.path === "/" && s.method === "GET") return { status: 200, body: {} };
  if (s.path.startsWith("/refs/kept"))
    return s.method === "DELETE"
      ? { status: 202, body: { removed: 1 } satisfies Refs.KeptRemoved }
      : {
          status: 200,
          body: { items: [], next: null } satisfies Repo.Page<Refs.KeptVal>,
        };
  if (s.path === "/statuses/101/4" && s.method === "GET")
    return { status: 200, body: SCOUT_STATUS };
  if (s.path.startsWith("/statuses"))
    return s.method === "POST"
      ? {
          status: 201,
          body: {
            visibility: "private",
            open: false,
            shown: true,
          } satisfies Said.Readers,
        }
      : s.method === "DELETE"
        ? { status: 204, body: null }
        : {
            status: 200,
            body: { statuses: [], next: null } satisfies Said.List,
          };
  if (s.path === "/record/board?project=app")
    return {
      status: 200,
      body: board({
        project: "app",
        columns: [
          column("todo", 4, []),
          column("doing", 7, [
            card({
              title: "Wrap",
              path: "issues/wrap.md",
              assignees: ["mona"],
            }),
          ]),
        ],
      }),
    };
  if (s.path.startsWith("/record/board?layout=list"))
    return {
      status: 200,
      body: {
        project: "",
        layout: "list",
        schema: null,
        pending: false,
        builtFrom: null,
        cards: [
          {
            path: "issues/ship.md",
            project: "",
            number: 4,
            title: "Ship it",
            state: "doing",
            column: "doing",
            start: "2026-12-01",
            due: "2026-12-10",
            pastDue: true,
            rank: null,
            parent: { path: "issues/epic.md", title: "The epic" },
            children: { total: 0, closed: 0, late: 0 },
            assignees: ["mona"],
            labels: [],
            movable: true,
            held: null,
          },
          {
            path: "#12",
            project: "",
            number: 12,
            title: "Reported by someone",
            state: "open",
            column: null,
            start: null,
            due: null,
            pastDue: false,
            rank: null,
            parent: null,
            children: { total: 0, closed: 0, late: 0 },
            assignees: ["mona"],
            labels: ["bug"],
            movable: false,
            held: null,
          },
        ],
        next: '[1,"","","#12"]',
        query: {
          text: "assignee:mona",
          errors: [],
          strange: [],
          matched: 2,
          read: 30,
        },
        truncated: false,
      } satisfies Record_.BoardList,
    };
  if (s.path.startsWith("/record/board"))
    return {
      status: 200,
      body: board({
        project: "projects/web",
        pending: true,
        query: s.path.includes("q=")
          ? {
              text: "is:open bogus:",
              errors: [
                {
                  start: 8,
                  end: 14,
                  token: "bogus:",
                  message: "bogus: takes a value",
                },
              ],
              strange: [],
              matched: 9,
              read: 9,
            }
          : null,
        columns: [
          column(
            "todo",
            9,
            Array.from({ length: 9 }, (_, i) =>
              card({
                path: `issues/a${String(i)}.md`,
                number: i + 1,
                title: `Card ${String(i)}`,
                due: i === 1 ? "2026-01-01" : null,
                pastDue: i === 1,
                children: i === 1 ? { total: 2, closed: 0, late: 1 } : null,
                branch: i === 1 ? "plan" : null,
                diverged: i === 1,
              }),
            ),
          ),
          column("done", 0, []),
        ],
      }),
    };
  if (s.path.startsWith("/record/schema"))
    return {
      status: 200,
      body: {
        project: "",
        source: "default",
        text: "type: object\n",
        writeTo: "issues/schema.yaml",
        state: { key: "state", values: ["todo", "done"], closed: "done" },
        rank: "rank",
        parent: "parent",
        due: "due",
        start: "start",
        sums: [],
        warnings: [],
      } satisfies Record_.Schema,
    };
  if (s.path.startsWith("/record/file?"))
    return {
      status: 200,
      body: conversation({
        ...recordFile({
          path: "issues/a.md",
          oid: "f".repeat(40),
          kind: "issue",
          title: "A",
          number: 8,
        }),
        body: "",
        bodyTruncated: false,
      }),
    };
  if (s.path === "/issues/7/promote")
    return {
      status: 201,
      body: {
        number: 12,
        path: null,
        commit: null,
        parentRefused: null,
      } satisfies Issues.Promoted,
    };
  if (s.path === "/issues/8/promote")
    return {
      status: 201,
      body: {
        number: 13,
        path: "issues/do-it.md",
        commit: "c".repeat(40),
        parentRefused: null,
      } satisfies Issues.Promoted,
    };
  if (s.path === "/issues/9/promote")
    return {
      status: 201,
      body: {
        number: 14,
        path: null,
        commit: null,
        parentRefused: "#9 has 100 sub-issues, the most an issue can have",
      } satisfies Issues.Promoted,
    };
  if (s.path.startsWith("/overlaps?"))
    return {
      status: 200,
      body: {
        hits: [
          {
            path: "src/a.ts",
            ref: "refs/heads/other",
            pull: 9,
            agentId: SCOUT,
            ownerId: 101,
            pushedAt: Date.UTC(2026, 11, 3),
          },
        ],
        more: true,
        older: true,
      } satisfies Overlaps.Page,
    };
  if (s.path === "/wiki" && s.method === "POST")
    return {
      status: 200,
      body: { wikiId: 502, name: "kiosk.wiki", created: true },
    };
  if (s.path === "/wiki/pages" && s.method === "POST")
    return {
      status: 200,
      body: {
        saved: true,
        path: "Home.md",
        commit: "c".repeat(40),
        blob: "e".repeat(40),
        merged: false,
        unchanged: false,
      },
    };
  if (s.path === "/commits" && s.method === "POST")
    return {
      status: 201,
      body: {
        commit: "c".repeat(40),
        tree: "d".repeat(40),
        old: HEAD,
        blobs: { "NOTES.md": "e".repeat(40) },
      } satisfies Commits.Committed,
    };
  if (s.path === "/pulls/7/merge" && s.method === "PUT")
    return at(s.body, "sha") === BLOCKED
      ? {
          status: 405,
          body: {
            type: "not-mergeable",
            message: "protected branch",
            blockers: [REVIEWS_BLOCKER],
          },
        }
      : {
          status: 200,
          body: {
            ok: true,
            oid: MERGED,
            method: "merge",
            merged: true,
            bypass: null,
          } satisfies Merge.Done,
        };
  if (s.path === "/pulls/7/merge")
    return {
      status: 200,
      body: {
        gate: {
          number: 7,
          pattern: "main",
          approvals: [],
          required: 1,
          strict: false,
          checked: true,
          head: HEAD,
          code: null,
          tip: BASE,
          bypassed: [],
          blockers: [REVIEWS_BLOCKER],
          failing: [],
          requiredChecks: [],
          mergeableState: "blocked",
          methods: null,
        },
        allowed: ["merge", "squash"],
        autoMerge: null,
        canMerge: false,
        canAutoMerge: false,
        codeOwners: null,
      } satisfies Merge.MergeBox,
    };
  if (s.path === "/pulls/7/queue" && s.method === "PUT")
    return {
      status: 200,
      body: {
        number: 7,
        title: PULL.issue.title,
        author: PULL.issue.author,
        base: "main",
        position: 2,
        state: "QUEUED",
        enqueuer: { accountId: 101, ownerId: null },
        jump: false,
        enqueuedAt: Date.UTC(2026, 11, 3),
        head: textOr(at(s.body, "expectedHead"), HEAD),
        group: null,
        checks: null,
        waitingAhead: false,
      } satisfies MergeQueue.EntryVal,
    };
  if (
    (s.path === "/pulls/7/auto-merge" || s.path === "/pulls/7/queue") &&
    s.method === "DELETE"
  )
    return { status: 204, body: null };
  if (s.path === "/pulls/7/auto-merge" && s.method === "PUT")
    return {
      status: 200,
      body: {
        enabledBy: { accountId: 101, ownerId: null },
        method: methodOf(at(s.body, "method")),
        commitTitle: textOr(at(s.body, "commitTitle"), null),
        commitMessage: null,
      } satisfies Pulls.AutoMerge,
    };
  if (s.path.startsWith("/refs?")) {
    const prefix = new URLSearchParams(s.path.slice(6)).get("prefix") ?? "";
    const known = ["refs/heads/fix", "refs/heads/main", "refs/heads/next"];
    return {
      status: 200,
      body: {
        items: known
          .filter((n) => n.startsWith(prefix))
          .slice(0, 1)
          .map((name) => ({ name, oid: HEAD, peeled: null })),
        next: null,
      } satisfies Repo.Page<Refs.Val>,
    };
  }
  if (
    s.path === "/pulls" ||
    s.path === "/pulls/7" ||
    s.path === "/pulls/7/requested_reviewers"
  )
    return { status: s.method === "POST" ? 201 : 200, body: PULL };
  if (s.method === "GET" && s.path.startsWith("/pulls/7/reviews?"))
    return {
      status: 200,
      body: {
        items: [SENT_BACK],
        next: "3",
      } satisfies Repo.Page<Pulls.ReviewVal>,
    };
  if (s.method === "GET" && s.path.startsWith("/pulls/7/threads?"))
    return {
      status: 200,
      body: {
        items: [THREAD],
        next: null,
      } satisfies Repo.Page<Pulls.ReviewThreadVal>,
    };
  if (s.method === "POST" && s.path === "/pulls/7/comments")
    return {
      status: 201,
      body: {
        ...lineComment(12, PERSON.id, textOr(at(s.body, "body"), "")),
        reviewId: null,
        inReplyTo: null,
        path: "src/a.ts",
        line: 4,
        commitOid: HEAD,
        createdAt: Date.UTC(2026, 11, 3),
      } satisfies Pulls.ReviewCommentVal,
    };
  if (s.path === "/pulls/comments/11/resolution")
    return { status: 204, body: null };
  if (s.method === "GET" && s.path === "/pulls/comments/11")
    return {
      status: 200,
      body: lineComment(11, 102, "This breaks callers."),
    };
  if (s.path === "/pulls/comments/14/resolution")
    return { status: 503, body: { type: "unavailable", message: "later" } };
  if (s.path === "/pulls/comments/13/resolution")
    return {
      status: 403,
      body: { type: "forbidden", message: "this conversation is locked" },
    };
  if (s.path === "/pulls/7/reviews")
    return {
      status: 200,
      body: {
        repoId: 501,
        reviewId: 3,
        pull: 7,
        author: { accountId: 101, ownerId: null },
        authorRelation: "owner",
        state: "APPROVED",
        body: "",
        commitOid: HEAD,
        revision: 1,
        submittedAt: Date.UTC(2026, 11, 3),
        delegatedBy: [],
        version: "v1",
      } satisfies Pulls.ReviewVal,
    };
  if (s.path === "/record?project=app")
    return {
      status: 200,
      body: {
        ...RECORD,
        project: {
          ...RECORD_PROJECT,
          path: "app",
          plan: { path: "app/PLAN.md", heading: "Plan" },
        },
        status: { ...RECORD_STATUS, markdown: "# App\n\nShipping the app.\n" },
        projectActivity: [
          {
            ...RECORD_COMMIT,
            subject: "Old",
            at: Date.UTC(2026, 11, 2),
            branch: "refs/heads/main",
            project: "app",
          },
          {
            ...RECORD_COMMIT,
            subject: "New",
            at: Date.UTC(2026, 11, 4),
            branch: "refs/heads/main",
            project: "app",
          },
        ],
      } satisfies Record_.Summary,
    };
  if (s.path === "/record" || s.path.startsWith("/record?"))
    return { status: 200, body: RECORD };
  if (s.path.startsWith("/issues/similar?"))
    return {
      status: 200,
      body: {
        items: [
          { number: 6, title: "Flaky login test", isPull: false },
          { number: 5, title: "Fix the flaky login", isPull: true },
        ],
      } satisfies Issues.Similar,
    };
  if (s.path.startsWith("/issues?"))
    return {
      status: 200,
      body: {
        items: [ISSUE],
        next: null,
        counts: { open: 1, closed: 0 },
      } satisfies Issues.List<Issues.Val>,
    };
  if (s.path.startsWith("/issues/7/page"))
    return { status: 200, body: issuePage(s.path) };
  if (s.path.startsWith("/issues/comments/9"))
    return s.method === "DELETE"
      ? { status: 204, body: null }
      : { status: 200, body: COMMENT };
  if (s.path === "/issues/7/comments") return { status: 201, body: COMMENT };
  if (s.path === "/issues")
    return {
      status: 201,
      body: {
        ...ISSUE,
        number: 8,
        kept: "no-files",
        refused: null,
      } satisfies Issues.Opened,
    };
  if (s.path === "/issues/7") return { status: 200, body: ISSUE };
  if (s.path === "/issues/9" && s.method === "GET")
    return {
      status: 200,
      body: { ...ISSUE, number: 9, parent: 3 } satisfies Issues.Val,
    };
  if (s.path === "/issues/4/sub_issues" && s.method === "POST")
    return at(s.body, "sub_issue_id") === 8
      ? {
          status: 422,
          body: {
            type: "validation",
            message: "#4 has 100 sub-issues, the most an issue can have",
          },
        }
      : { status: 201, body: { ...ISSUE, number: 4 } satisfies Issues.Val };
  if (/^\/issues\/\d+\/sub_issues?$/.test(s.path))
    return { status: s.method === "POST" ? 201 : 200, body: ISSUE };
  if (/^\/issues\/\d+\/dependencies\/blocked_by$/.test(s.path))
    return {
      status: 200,
      body: {
        ...ISSUE,
        dependencies: {
          blockedBy: 1,
          blocking: 0,
          totalBlockedBy: 2,
          totalBlocking: 0,
        },
      } satisfies Issues.Val,
    };
  if (s.path === "/watches/fix/once")
    return at(s.body, "thing") === "issue/7"
      ? {
          status: 200,
          body: {
            done: { what: "closed as completed", how: "", by: null },
          } satisfies Watches.OnceAnswer,
        }
      : {
          status: 201,
          body: {
            watch: {
              accountId: PERSON.id,
              watchId: "fix",
              ref: null,
              paths: [],
              once: {
                thing: thingOf(at(s.body, "thing")),
                why: textOr(at(s.body, "why"), ""),
                expiresAt: 0,
              },
              createdAt: 0,
              updatedAt: 0,
            },
            waitsFor: "2 builds of the commit to finish",
          } satisfies Watches.OnceAnswer,
        };
  if (s.path === "/watches/agents")
    return s.method === "DELETE"
      ? { status: 204, body: null }
      : {
          status: 201,
          body: {
            watch: {
              accountId: PERSON.id,
              watchId: "agents",
              ref: null,
              paths: stringsOf(at(s.body, "paths")),
              createdAt: 0,
              updatedAt: 0,
            },
            created: true,
          } satisfies Watches.PutAnswer,
        };
  return { status: 404, body: { type: "not-found", message: "Not Found" } };
}

/** Answers a Domain gives each tool's call, as its client decodes them. */
/** What an agent said, as its home Tenant keeps it. */
const SAID: Tenant.Status.Val = {
  id: 4,
  at: Date.UTC(2026, 11, 3),
  agentId: SCOUT,
  session: null,
  text: "Moving the carriers",
  issue: { repoId: 501, repo: "mona/kiosk", number: 7 },
  removed: null,
  sessionNow: null,
  agentNow: null,
};

/** What the home answers `status_since`: the status above, and a push and an issue opened since. */
const SINCE: Tenant.Status.Since = {
  own: SAID,
  acted: [
    {
      at: Date.UTC(2026, 11, 3, 1),
      repoId: 501,
      kind: "refs.pushed",
      subject: { kind: "ref", id: "refs/heads/carriers" },
      title: null,
      head: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
    },
    {
      at: Date.UTC(2026, 11, 3, 2),
      repoId: 501,
      kind: "issues.opened",
      subject: { kind: "issue", id: "9" },
      title: "Carriers drop on retry",
      head: null,
    },
    {
      at: Date.UTC(2026, 11, 3, 3),
      repoId: 501,
      kind: "releases.published",
      subject: { kind: "release", id: "12" },
      title: null,
      head: null,
    },
  ],
  more: false,
  retainedSince: 0,
};

/** Scout's newest session, failed at its start clone, as its owner's Tenant has it. */
const SCOUT_FAILED: Tenant.Feed.AgentStats = {
  agentId: 2 ** 40 + 1,
  events: 0,
  lastAt: null,
  lastPushAt: null,
  repos: 0,
  shared: [],
  sharedMore: false,
  now: {
    session: "0123456789abcdef0123",
    moment: "failed",
    why: "start",
    until: null,
    detail: "git clone: could not read from remote repository",
    by: null,
    at: Date.UTC(2026, 11, 16, 9),
  },
};

/** A status's issue as sent: by number or by path in a repository found by id; null for anything else. */
function statusIssueOf(v: unknown): Tenant.Status.Val["issue"] {
  const repoId = at(v, "repoId");
  const repo = at(v, "repo");
  const number = at(v, "number");
  const path = at(v, "path");
  if (typeof repoId !== "number" || typeof repo !== "string") return null;
  if (typeof number === "number") return { repoId, repo, number };
  if (typeof path === "string") return { repoId, repo, path };
  return null;
}

function tenantAnswer(s: Sent): Answer {
  if (s.method === "DELETE") return { status: 204, body: null };
  if (s.path === "/projects/standing")
    return { status: 200, body: { standing: "owner", cap: null, repos: [] } };
  if (s.path === "/waiting")
    return { status: 200, body: { waiting: [{ on: "check", person: false }] } };
  if (s.path.startsWith("/feed/agents/now?"))
    return {
      status: 200,
      body: {
        agents: [{ agentId: SCOUT_FAILED.agentId, now: SCOUT_FAILED.now }],
        refused: [],
      } satisfies Tenant.Feed.AgentsNowAnswer,
    };
  if (s.path.startsWith("/feed/agents"))
    return {
      status: 200,
      body: { agents: [SCOUT_FAILED] } satisfies Tenant.Feed.AgentsAnswer,
    };
  if (s.path === "/statuses/since") return { status: 200, body: SINCE };
  return s.method === "POST"
    ? {
        status: 201,
        body: {
          ...SAID,
          issue: statusIssueOf(at(s.body, "issue")),
        } satisfies Tenant.Status.Val,
      }
    : {
        status: 200,
        body: { statuses: [SAID], next: 4 } satisfies Tenant.Status.List,
      };
}

/** mona/kiosk, as the merged reads answer it to mona. */
const KIOSK: Reads.ReposAnswer["repos"][number] = {
  repoId: 501,
  name: "kiosk",
  ownerId: 101,
  ownerLogin: "mona",
  visibility: "public",
  createdAt: 0,
  description: null,
  defaultBranch: "main",
  parentId: null,
  updatedAt: 0,
  pushedAt: null,
  lastPush: null,
  refs: 1,
  openPulls: 0,
  role: "admin",
};

/** A thread on the caller's Inbox, as the Inbox lists it: read, with nothing more said of it. */
const inboxThread = (
  t: Pick<Inbox.Thread, "threadId" | "reason"> & Partial<Inbox.Thread>,
): Inbox.Thread => ({
  repo: null,
  subject: { type: "Issue", number: 1, title: "", url: "" },
  unread: false,
  updatedAt: 0,
  lastReadAt: null,
  actor: null,
  relation: null,
  role: null,
  retiredMentionId: null,
  watch: null,
  reach: null,
  change: null,
  text: null,
  ...t,
});

/** The caller's Inbox's threads: a watch's, a mention off any repository, and two in mona/kiosk. */
const THREADS: readonly Inbox.Thread[] = [
  inboxThread({
    threadId: 1,
    reason: "watch",
    repo: { repoId: 501, tenantId: 1, visibility: "public" },
    watch: {
      watchId: "agents-md",
      ref: "refs/heads/main",
      before: "a".repeat(40),
      after: "b".repeat(40),
      paths: ["AGENTS.md"],
      total: 1,
    },
    updatedAt: Date.UTC(2026, 11, 3),
  }),
  inboxThread({ threadId: 2, reason: "mention" }),
  inboxThread({
    threadId: 3,
    reason: "goal_closed",
    repo: { repoId: 501, tenantId: 1, visibility: "public" },
    subject: { type: "Issue", number: 9, title: "Ship 1.0", url: "" },
    updatedAt: Date.UTC(2026, 11, 1),
  }),
  inboxThread({
    threadId: 4,
    reason: "mention",
    repo: { repoId: 501, tenantId: 1, visibility: "public" },
    subject: { type: "Issue", number: 12, title: "Which font?", url: "" },
    updatedAt: Date.UTC(2026, 11, 2),
  }),
];

/** An open pull request of scout's in mona/kiosk, as the merged reads list it to mona. */
const reviewListed = (
  number: number,
  title: string,
  updatedAt: number,
  waitingOn: Pulls.Stored["waitingOn"],
): Reads.ReviewsAnswer["reviews"][number] => ({
  repoId: 501,
  number,
  kind: "pull",
  state: "open",
  title,
  authorId: SCOUT,
  involved: [],
  createdAt: updatedAt,
  updatedAt,
  closedAt: null,
  mergedAt: null,
  comments: 0,
  pull: {
    baseRef: "main",
    draft: false,
    reviewState: "none",
    mergeable: "clean",
    waitingOn,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    revision: 1,
    failingRequired: [],
    failingUrls: [],
    checks: null,
    myVerdict: null,
  },
  queue: null,
  labels: [],
  role: "admin",
  waitingSince: updatedAt,
});

function answerFor(s: Sent): Answer {
  if (s.method === "POST" && s.path === "/repos")
    return {
      status: 201,
      body: {
        repoId: 503,
        name: textOr(at(s.body, "name"), ""),
        owner: { id: numberOr(at(s.body, "owner", "id"), 0) },
      } satisfies Repo.Created,
    };
  if (s.path === "/reads/readable")
    return {
      status: 200,
      body: {
        ...ALL_READ,
        found: [{ asked: "mona/kiosk", repo: KIOSK }],
      } satisfies Reads.ReadableAnswer,
    };
  const code = /^\/code\/(\w+)$/.exec(s.path)?.[1];
  if (code !== undefined && at(s.body, "params", "path") === "app/PLAN.md")
    return {
      status: 200,
      body: new TextEncoder().encode("# Plan\n\n## First\n\n## Second\n"),
      headers: { "x-githost-oid": "f".repeat(40) },
    };
  if (s.path.startsWith("/marks/"))
    return {
      status: 200,
      body: { previous: Date.UTC(2026, 11, 3) } satisfies Inbox.MarkAnswer,
    };
  if (code !== undefined) return codeAnswer(code);
  if (s.path.startsWith("/reads/repos"))
    return {
      status: 200,
      body: {
        repos: [KIOSK],
        cursor: "c1",
      } satisfies Reads.ReposAnswer,
    };
  if (s.path.startsWith("/threads?"))
    return {
      status: 200,
      body: {
        threads: THREADS,
        next: "n",
      } satisfies Inbox.ThreadsAnswer,
    };
  if (s.path.startsWith("/reads/reviews"))
    return {
      status: 200,
      body: {
        reviews: [
          reviewListed(7, "Fix", Date.UTC(2026, 11, 3), {
            kind: "reviewers",
            accounts: [PERSON.id],
          }),
          reviewListed(8, "Not yours", Date.UTC(2026, 11, 6), {
            kind: "author",
            accounts: [SCOUT],
          }),
        ],
        cursor: null,
      } satisfies Reads.ReviewsAnswer,
    };
  if (s.path.startsWith("/watches"))
    return {
      status: 200,
      body: {
        watches: [
          {
            repoId: 501,
            watchId: "agents-md",
            ref: null,
            paths: ["AGENTS.md"],
            createdAt: Date.UTC(2026, 11, 1),
            updatedAt: Date.UTC(2026, 11, 2),
            lastRangAt: Date.UTC(2026, 11, 3),
          },
        ],
        next: null,
      } satisfies Inbox.WatchesAnswer,
    };
  if (s.path === "/deliveries/take" || s.path === "/deliveries/waiting")
    return {
      status: 200,
      body: { delivery: null } satisfies Inbox.TakeAnswer,
    };
  if (s.path === "/messages")
    return {
      status: 200,
      body: { messageId: "m-" + s.name } satisfies Inbox.MessageAnswer,
    };
  return { status: 204, body: null };
}

/** A diff's file, its patch over main's 8,000 characters. */
const LONG_FILE: CodeDiffFile = {
  path: "src/a.ts",
  oldPath: null,
  status: "modified",
  additions: 9000,
  deletions: 0,
  changes: 9000,
  binary: false,
  patch: "+".repeat(9000),
  sha: "b".repeat(40),
  hl: [],
};

/** RepoService's code surface, by action, for mona/kiosk. */
function codeAnswer(action: string): Answer {
  const ok = <A extends keyof CodeActions>(
    _action: A,
    value: CodeActions[A]["answer"],
  ): Answer => ({
    status: 200,
    body: { ok: true, value } satisfies CodeAnswered<CodeActions[A]["answer"]>,
  });
  switch (action) {
    case "blob":
      return {
        status: 200,
        body: "# kiosk",
        headers: { "x-githost-oid": "c".repeat(40), "x-githost-size": "9" },
      };
    case "tree":
      return ok("tree", {
        ref: "main",
        commit: "a".repeat(40),
        path: "src",
        entries: [],
        truncated: false,
        total: 0,
      });
    case "history":
      return ok("history", { commits: [], next: "k2", scanned: 3 });
    case "log":
      return ok("log", []);
    case "compare":
    case "diff":
      return ok(action, {
        base: "a",
        head: "b",
        mergeBase: null,
        files: [LONG_FILE],
        totalFiles: 1,
        commits: [],
        filesTruncated: false,
      });
    case "search":
      return ok("search", {
        total_count: 1,
        incomplete_results: false,
        items: [
          {
            repo: "mona/kiosk",
            path: "src/a.ts",
            sha: "d".repeat(40),
            language: "TypeScript",
            score: 1,
            matches: Array.from({ length: 7 }, (_, i) => ({
              line: i + 1,
              text: "kiosk ".repeat(100),
              ranges: [[0, 5]],
            })),
            match_lines: 7,
          },
        ],
        indexed: "a".repeat(40),
        behind: false,
      });
    default:
      return {
        status: 200,
        body: { refused: "not-found", message: "Not Found" } satisfies Refused,
      };
  }
}

/** Whose token a tool runs with here: only an agent says what it's on. */
function callerOf(t: (typeof ALL_TOOLS)[number]) {
  if (CONNECTOR_TOOLS.includes(t) || VIEW_TOOLS.includes(t)) return "connector";
  return t.name === "status" ||
    t.name === "status_since" ||
    t.name === "turn_end" ||
    t.name === "turn_rest" ||
    t.name === "goal_done"
    ? "agent"
    : "person";
}

/**
 * What a tool asked of a Repo, without the read of the repository itself that follows an error (it
 * says whether the caller may be told the error: transport-ops.ts `unreadable`).
 */
const repoWork = (w: ReturnType<typeof fakeWorld>): readonly Sent[] =>
  w
    .repoCalls()
    .filter((c) => c.to === "repo" && !(c.method === "GET" && c.path === "/"));

/** A session of a client that draws views, which the views' tools are called in. */
async function viewSession(
  w: ReturnType<typeof fakeWorld>,
  token: string,
): Promise<string> {
  const r = await rpc(w, {
    token,
    method: "initialize",
    modern: false,
    params: {
      protocolVersion: "2025-06-18",
      clientInfo: { name: "x" },
      capabilities: { "io.modelcontextprotocol/ui": {} },
    },
  });
  return String(r.headers.get("mcp-session-id"));
}

describe("the tool table", () => {
  it("gives every tool a purpose and a bound of 1 to MAX_TOOL_BOUND, and a name no other tool its callers see has", () => {
    for (const t of ALL_TOOLS) {
      expect(t.purpose, t.name).toMatch(/^[a-z][a-z-]*$/);
      expect(t.bound, t.name).toBeGreaterThanOrEqual(1);
      expect(t.bound, t.name).toBeLessThanOrEqual(MAX_TOOL_BOUND);
      expect(t.description, t.name).not.toBe("");
    }
    for (const seen of [
      [...AGENT_TOOLS, ...SUPERVISOR_TOOLS],
      [...CONNECTOR_TOOLS, ...VIEW_TOOLS],
    ])
      expect(new Set(seen.map((t) => t.name)).size).toBe(seen.length);
    expect(Object.keys(VALID_ARGS).sort()).toEqual(
      [...new Set(ALL_TOOLS.map((t) => t.name))].sort(),
    );
  });

  it("makes at most a tool's bound in client calls, each with S(mcp, its purpose) on the caller's seal", async () => {
    // The views' tools need a connection that draws views, and a session: "the view tools" below.
    for (const t of ALL_TOOLS.filter((x) => !VIEW_TOOLS.includes(x))) {
      const w = fakeWorld({
        inbox: answerFor,
        reads: answerFor,
        repo: repoAnswer,
        tenant: tenantAnswer,
        project: projectAnswer,
        account: accountAnswer,
      });
      const { token } = w.accounts[callerOf(t)];
      const r = await callTool(w, token, t.name, argsFor(t));
      expect(at(r.body, "result", "isError"), t.name).toBeUndefined();
      const calls = w.repoCalls();
      expect(calls.length, t.name).toBeGreaterThanOrEqual(1);
      expect(calls.length, t.name).toBeLessThanOrEqual(t.bound);
      for (const c of calls.filter((x) => x.to !== "directory")) {
        const claim = await claimAt(c, c.to === "account" ? "auth" : "repo");
        expect([claim.iss, claim.on.id], t.name).toEqual([
          "mcp",
          callerOf(t) === "agent" ? SCOUT : PERSON.id,
        ]);
        expect([t.purpose, ...(t.otherPurposes ?? [])], t.name).toContain(
          claim.purpose,
        );
      }
    }
  });

  it("calls only routes that accept mcp's claim for that purpose, repo's and auth's", async () => {
    const refused: string[] = [];
    const checked = new Set<string>();
    for (const t of ALL_TOOLS.filter((x) => !VIEW_TOOLS.includes(x))) {
      const w = fakeWorld({
        inbox: answerFor,
        reads: answerFor,
        repo: repoAnswer,
        tenant: tenantAnswer,
        project: projectAnswer,
        account: accountAnswer,
      });
      const { connector, person, agent } = w.accounts;
      // Some tools call elsewhere for an agent than for a person, or for a person's connection.
      const ofAgents = AGENT_TOOLS.includes(t) || SUPERVISOR_TOOLS.includes(t);
      for (const { token } of [
        ...(CONNECTOR_TOOLS.includes(t) || PLUGIN_ONLY.includes(t)
          ? [connector]
          : []),
        ...(ofAgents ? [person, agent] : []),
      ])
        await callTool(w, token, t.name, argsFor(t));
      const r = await refusedOf(t.name, w.repoCalls());
      // Each call's rate charge at the caller's Account, too.
      const charges = w.authCalls().filter((c) => c.to === "account");
      const charged = await refusedOf(t.name, charges);
      refused.push(...r.refused, ...charged.refused);
      for (const to of r.checked) checked.add(to);
    }
    expect(refused).toEqual([]);
    expect([...checked].toSorted()).toEqual([
      "account",
      "inbox",
      "project",
      "reads",
      "repo",
      "tenant",
    ]);
  });

  it("gives one answer, in every tool that takes a repository, when there's none to answer about", async () => {
    // Every tool that takes `repo`, a new one too: as it's called above, then with each argument
    // that names an account naming nobody, which a tool may answer without asking the Repo.
    const propertiesOf = (t: Tool): readonly (readonly [string, unknown])[] => {
      const p = t.inputSchema["properties"];
      return typeof p === "object" && p !== null ? Object.entries(p) : [];
    };
    const asked = ALL_TOOLS.filter((t) =>
      propertiesOf(t).some(([k]) => k === "repo"),
    );
    // These take `repo` instead of what argsFor gives.
    const instead: Readonly<Record<string, Readonly<Record<string, unknown>>>> =
      { projects: {}, statuses: {} };
    const gone: Answer = {
      status: 404,
      body: { type: "not-found", message: "Not Found" },
    };
    const refusedCode: Answer = {
      status: 200,
      body: { refused: "not-found", message: "Not Found" } satisfies Refused,
    };
    const differ: string[] = [];
    const answered: string[] = [];
    for (const t of asked) {
      const base = { ...(instead[t.name] ?? argsFor(t)), repo: "mona/kiosk" };
      const naming = propertiesOf(t).filter(
        ([k, p]) => k !== "repo" && JSON.stringify(p).includes("login"),
      );
      const variants = [
        base,
        ...naming.map(([k, p]) => ({
          ...base,
          [k]: at(p, "type") === "array" ? ["nobody"] : "nobody",
        })),
      ];
      for (const args of variants)
        // The Repo may refuse what it's sent before it looks at who's asking.
        for (const early of [false, true]) {
          const w = fakeWorld({
            inbox: answerFor,
            reads: (x) =>
              x.path.startsWith("/code/") ? refusedCode : answerFor(x),
            repo: (x) =>
              early && !(x.path === "/" && x.method === "GET")
                ? { status: 422, body: { message: "Validation Failed" } }
                : gone,
            tenant: tenantAnswer,
            // A Project adds an issue its Repo answers the caller for, and no other.
            project: (x) =>
              x.path === "/items" && x.method === "POST"
                ? gone
                : projectAnswer(x),
            account: accountAnswer,
          });
          const { token } = w.accounts[callerOf(t)];
          const sessionId = VIEW_TOOLS.includes(t)
            ? await viewSession(w, token)
            : undefined;
          const say = async (repo: string) => {
            const r = await callTool(
              w,
              token,
              t.name,
              { ...args, repo },
              sessionId === undefined ? {} : { sessionId, modern: false },
            );
            return JSON.stringify(r.body).replaceAll(repo, "<repo>");
          };
          const hidden = await say("mona/kiosk");
          const missing = await say("mona/nowhere");
          const which = t.name + " " + JSON.stringify(args);
          if (hidden !== missing)
            differ.push(which + "\n  " + hidden + "\n  " + missing);
          if (!missing.includes('"isError":true'))
            answered.push(which + "\n  " + missing);
        }
    }
    expect(asked.length).toBeGreaterThan(30);
    expect(differ).toEqual([]);
    expect(answered).toEqual([]);
  });

  it("keeps a tool's error back while the Repo can't say who reads it", async () => {
    const w = fakeWorld({
      repo: (x) =>
        x.path === "/" && x.method === "GET"
          ? { status: 503, body: { message: "Service Unavailable" } }
          : { status: 422, body: { message: "what only a reader is told" } },
    });
    const { token } = w.accounts.person;
    const r = await callTool(w, token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const said = JSON.stringify(r.body);
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(said).toContain("couldn't check that repository just now");
    expect(said).not.toContain("what only a reader is told");
    expect(said).not.toContain("no repository");
  });

  it("says a wiki has no page yet only to who reads its repository", async () => {
    const w = fakeWorld({
      repo: (x) => (x.path === "/" ? { status: 200, body: {} } : repoAnswer(x)),
    });
    const r = await callTool(w, w.accounts.person.token, "wiki_pages", {
      repo: "mona/kiosk",
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "content", 0, "text")).toContain("no page yet");
  });

  it("keeps a Repo's own refusal for who reads the repository", async () => {
    const w = fakeWorld({
      repo: (x) =>
        x.path === "/"
          ? { status: 200, body: {} }
          : { status: 404, body: { type: "not-found", message: "Not Found" } },
    });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 99,
    });
    expect(at(r.body, "result", "content", 0, "text")).toContain(
      "issue: 404 Not Found",
    );
  });

  it("lists only the registered tools a caller's kind sees", async () => {
    const w = fakeWorld();
    const names = async (token: string) => {
      const r = await rpc(w, { token, method: "tools/list" });
      const tools = at(r.body, "result", "tools");
      return Array.isArray(tools) ? tools.map((t) => at(t, "name")) : [];
    };
    // An agent's token, or a person's own: the agents' tools, then a supervisor's.
    const both = [...AGENT_TOOLS, ...SUPERVISOR_TOOLS].map((t) => t.name);
    expect(await names(w.accounts.agent.token)).toEqual(both);
    expect(await names(w.accounts.person.token)).toEqual(both);
    expect(await names(w.accounts.connector.token)).toEqual([
      "repos",
      "program_status",
      "record",
      "project",
      "board",
      "projects",
      "project_view",
      "search",
      "issue",
      "comment",
      "agents",
      "agent",
      "statuses",
      "timeline",
      "send",
      "receipts",
      "start_agent",
    ]);
    // The connector's tool set has no Inbox tools: calling one is an unknown tool.
    const r = await callTool(
      w,
      w.accounts.connector.token,
      "notifications",
      {},
    );
    expect(at(r.body, "error", "code")).toBe(-32602);
    // But githost's plugin, signed in as the person, takes and acknowledges their deliveries
    // (githost#287), with neither in the list above.
    const answered = fakeWorld({ inbox: answerFor });
    for (const name of ["take_delivery", "waiting_delivery", "ack_delivery"]) {
      const t = PLUGIN_ONLY.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      const c = await callTool(
        answered,
        answered.accounts.connector.token,
        name,
        t === undefined ? {} : argsFor(t),
      );
      expect(at(c.body, "error"), name).toBeUndefined();
      expect(at(c.body, "result", "isError"), name).toBeUndefined();
    }
  });
});

describe("each tool", () => {
  it("repos reads the merged reads and names each repository owner/name", async () => {
    const w = fakeWorld({ reads: answerFor });
    const r = await callTool(w, w.accounts.person.token, "repos", {
      limit: 500,
      after: "c0",
    });
    expect(w.repoCalls().map((s) => s.path)).toEqual([
      "/reads/repos?cursor=c0&limit=100",
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      repositories: [{ full_name: "mona/kiosk", ...KIOSK }],
      next_after: "c1",
    });
    const bad = await callTool(w, w.accounts.person.token, "repos", {
      limit: 501,
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toHaveLength(1);
  });

  it("status says it at the agent's home, indexed by the first issue its words name, as the agent reads it", async () => {
    const w = fakeWorld({
      reads: answerFor,
      tenant: tenantAnswer,
      repo: repoAnswer,
    });
    const agent = w.accounts.agent.token;
    const r = await callTool(w, agent, "status", {
      text: "Moving the carriers for mona/kiosk#7, then #9",
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      id: 4,
      at: "2026-12-03T00:00:00.000Z",
      readers: "People with access to mona/kiosk can read this.",
    });
    expect(
      w.repoCalls().map((s) => [s.name, s.method, s.path, s.body]),
    ).toEqual([
      [
        "",
        "POST",
        "/reads/readable",
        { names: [{ owner: "mona", name: "kiosk" }] },
      ],
      [
        "t101",
        "POST",
        "/statuses",
        {
          text: "Moving the carriers for mona/kiosk#7, then #9",
          issue: { repoId: 501, repo: "mona/kiosk", number: 7 },
          copies: [],
        },
      ],
      [
        "r501",
        "POST",
        "/statuses",
        {
          homeId: 101,
          statusId: 4,
          at: Date.UTC(2026, 11, 3),
          text: "Moving the carriers",
          issue: { number: 7 },
          first: null,
        },
      ],
    ]);
    // The sentence is enough: one call.
    await callTool(w, agent, "status", { text: "On it" });
    expect(w.repoCalls()).toHaveLength(4);
    expect(w.repoCalls().at(-1)?.body).toEqual({
      text: "On it",
      issue: null,
      copies: [],
    });
  });

  it("status gives a copy to every repository its words name that the agent reads, 5 in all, and says who reads it in each", async () => {
    // mona/r1 to mona/r6 are readable, beside mona/kiosk; mona/hidden isn't, so nothing is said of it.
    const repos = [
      KIOSK,
      ...[1, 2, 3, 4, 5, 6].map((n) => ({
        ...KIOSK,
        repoId: 600 + n,
        name: "r" + String(n),
      })),
    ];
    const readers: Record<string, Answer> = {
      r501: {
        status: 201,
        body: {
          visibility: "private",
          open: false,
          shown: true,
        } satisfies Said.Readers,
      },
      r601: {
        status: 201,
        body: {
          visibility: "public",
          open: true,
          shown: true,
        } satisfies Said.Readers,
      },
      r602: { status: 403, body: { type: "no-role", message: "no" } },
      r603: {
        status: 201,
        body: {
          visibility: "private",
          open: false,
          shown: false,
        } satisfies Said.Readers,
      },
      r604: { status: 503, body: {} },
    };
    const text =
      "On mona/kiosk#8, for mona/hidden, mona/R1#2, mona/r2, mona/r3, mona/r4:issues/x.md, mona/r5 and mona/r6";
    const w = fakeWorld({
      reads: () => ({
        status: 200,
        body: {
          ...ALL_READ,
          found: repos.map((repo) => ({ asked: "mona/" + repo.name, repo })),
        } satisfies Reads.ReadableAnswer,
      }),
      tenant: tenantAnswer,
      repo: (x) => readers[x.name] ?? repoAnswer(x),
    });
    const r = await callTool(w, w.accounts.agent.token, "status", {
      text,
    });
    expect(at(r.body, "result", "structuredContent", "readers")).toBe(
      "People with access to mona/kiosk can read this. It's shown to everyone who can read mona/r1 too. mona/r4 didn't answer, so take it that whoever can read it can read this.",
    );
    const first = { repoId: 501, repo: "mona/kiosk", number: 8 };
    expect(w.repoCalls().find((x) => x.name === "t101")?.body).toMatchObject({
      issue: first,
      copies: [601, 602, 603, 604],
    });
    expect(
      w
        .repoCalls()
        .filter((x) => x.name.startsWith("r"))
        .map((x) => [x.name, at(x.body, "issue"), at(x.body, "first")]),
    ).toEqual([
      ["r501", { number: 8 }, null],
      ["r601", { number: 2 }, first],
      ["r602", null, first],
      ["r603", null, first],
      ["r604", { path: "issues/x.md" }, first],
    ]);
  });

  it("status says in its words what a session started before it was just text sends beside them", async () => {
    const w = fakeWorld({
      reads: answerFor,
      tenant: tenantAnswer,
      repo: repoAnswer,
    });
    const agent = w.accounts.agent.token;
    const r = await callTool(w, agent, "status", {
      text: "Moving the carriers",
      issue: "mona/kiosk#7",
      assuming: ["One server runs it", "Nobody calls v1."],
      answers: [{ status: 3, n: 1 }],
    });
    expect(at(r.body, "result", "isError")).not.toBe(true);
    expect(w.repoCalls().find((s) => s.name === "t101")?.body).toEqual({
      text: "Moving the carriers (mona/kiosk#7). One server runs it. Nobody calls v1.",
      issue: { repoId: 501, repo: "mona/kiosk", number: 7 },
      copies: [],
    });
    // Anything else it doesn't take is still refused, and nothing more is said.
    const calls = w.repoCalls().length;
    const bad = await callTool(w, agent, "status", {
      text: "On it",
      mood: "ok",
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toHaveLength(calls);
  });

  it("status says who reads it where the repository refuses the copy, and never that it's private where it didn't answer", async () => {
    const readers = async (answer: Answer): Promise<unknown> => {
      const w = fakeWorld({
        reads: answerFor,
        tenant: tenantAnswer,
        repo: () => answer,
      });
      const r = await callTool(w, w.accounts.agent.token, "status", {
        text: "On mona/kiosk#7",
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
      return at(r.body, "result", "structuredContent", "readers");
    };
    const refused = (type: string): Answer => ({
      status: 403,
      body: { type, message: "no" },
    });
    expect(await readers(refused("no-role"))).toBe(
      "Those you answer to can read it, and so can the agents beside you and the ones you made that can read mona/kiosk. It isn't on the issue: you have no role in mona/kiosk.",
    );
    expect(await readers(refused("forbidden"))).toBe(
      "Those you answer to can read it, and so can the agents beside you and the ones you made that can read mona/kiosk. It isn't on the issue: you can't comment in mona/kiosk.",
    );
    expect(await readers({ status: 503, body: {} })).toBe(
      "mona/kiosk didn't answer, so take it that whoever can read mona/kiosk can read this.",
    );
  });

  it("remove_status asks the agent's home, or the repository when one is named", async () => {
    const w = fakeWorld({ tenant: tenantAnswer, repo: repoAnswer });
    const { agent, person } = w.accounts;
    await callTool(w, agent.token, "remove_status", { id: 4 });
    await callTool(w, person.token, "remove_status", {
      id: 4,
      agent: "mona/scout",
    });
    await callTool(w, person.token, "remove_status", {
      id: 4,
      agent: "mona/scout",
      repo: "mona/kiosk",
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to !== "directory")
        .map((s) => [s.name, s.method, s.path]),
    ).toEqual([
      ["t101", "DELETE", "/statuses/4"],
      ["t101", "DELETE", "/statuses/4"],
      ["r501", "DELETE", "/statuses/101/4"],
    ]);
    const nobody = await callTool(w, person.token, "remove_status", { id: 4 });
    expect(at(nobody.body, "result", "isError")).toBe(true);
  });

  it("status reads a #12 alone as the goal's repository's, one unseen indexes nothing, and a person is refused", async () => {
    const w = fakeWorld({
      account: accountAnswer,
      // Only mona/kiosk is seen.
      reads: (c) =>
        c.path === "/reads/readable" &&
        JSON.stringify(c.body).includes('"kiosk"')
          ? answerFor(c)
          : {
              status: 200,
              body: { ...ALL_READ, found: [] } satisfies Reads.ReadableAnswer,
            },
      tenant: tenantAnswer,
      repo: repoAnswer,
    });
    const said = async (
      args: Record<string, unknown>,
      who: "agent" | "person" = "agent",
    ) => (await callTool(w, w.accounts[who].token, "status", args)).body;
    expect(
      at(await said({ text: "On it" }, "person"), "result", "isError"),
    ).toBe(true);
    expect(w.repoCalls()).toEqual([]);
    // #7 alone: the session's goal is mona/kiosk#7, so it's mona/kiosk's.
    await said({ text: "Retrying the carriers (#7)" });
    const saidTo = () =>
      w
        .repoCalls()
        .filter((c) => c.name === "t101")
        .at(-1)?.body;
    expect(
      w.repoCalls().some((c) => c.path === "/session" && c.method === "GET"),
    ).toBe(true);
    expect(saidTo()).toEqual({
      text: "Retrying the carriers (#7)",
      issue: { repoId: 501, repo: "mona/kiosk", number: 7 },
      copies: [],
    });
    // A repository it can't see: the words stand, indexed by nothing.
    await said({ text: "Reading mona/secret#2" });
    expect(saidTo()).toEqual({
      text: "Reading mona/secret#2",
      issue: null,
      copies: [],
    });
    // Not a reference: inside a word, a path or a URL.
    await said({
      text: "Fixed the C# build at https://x.dev/a#3 and in a/b/c#4",
    });
    expect(saidTo()).toMatchObject({ issue: null });
  });

  it("statuses reads the caller's own agents', one agent's, or those under an account", async () => {
    const w = fakeWorld({ tenant: tenantAnswer });
    const { agent, person } = w.accounts;
    const r = await callTool(w, person.token, "statuses", {
      agent: "mona/scout",
      before: 9,
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      statuses: [
        {
          id: 4,
          at: "2026-12-03T00:00:00.000Z",
          agent: "mona/scout",
          text: "Moving the carriers",
          issue: "mona/kiosk#7",
          session: null,
          session_now: null,
        },
      ],
      next: 4,
    });
    await callTool(w, agent.token, "statuses", {});
    await callTool(w, person.token, "statuses", {});
    await callTool(w, person.token, "statuses", { under: "mona/scout" });
    await callTool(w, person.token, "statuses", { under: "mona" });
    const id = String(SCOUT);
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "tenant")
        .map((s) => [s.name, s.path]),
    ).toEqual([
      ["t101", "/statuses?accountId=" + id + "&before=9&limit=30"],
      ["t101", "/statuses?creatorId=" + id + "&limit=30"],
      ["t101", "/statuses?limit=30"],
      ["t101", "/statuses?creatorId=" + id + "&limit=30"],
      ["t101", "/statuses?limit=30"],
    ]);
  });

  it("statuses under an agent's own maker reads those beside it, without what it can't read", async () => {
    const w = fakeWorld({
      reads: answerFor,
      tenant: () => ({
        status: 200,
        body: {
          statuses: [
            SAID,
            {
              ...SAID,
              id: 3,
              text: "A secret",
              issue: { repoId: 900, repo: "hubot/den", number: 1 },
            },
          ],
          next: 3,
          readsIssues: true,
        } satisfies Tenant.Status.Beside,
      }),
    });
    const r = await callTool(w, w.accounts.agent.token, "statuses", {
      under: "mona",
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to !== "directory")
        .map((s) => [s.name, s.path]),
    ).toEqual([
      ["t101", "/statuses/beside?limit=30"],
      ["", "/reads/readable"],
    ]);
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      statuses: [{ text: "Moving the carriers" }],
      next: 3,
    });
    expect(JSON.stringify(r.body)).not.toContain("A secret");
  });

  it("statuses with a repository reads what each agent last said there, for whoever reads it", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path.startsWith("/statuses")
          ? {
              status: 200,
              body: {
                statuses: [
                  {
                    homeId: 101,
                    statusId: 4,
                    agentId: SCOUT,
                    at: Date.UTC(2026, 11, 3),
                    text: "Moving the carriers",
                    issue: { number: 7 },
                    first: null,
                    removed: null,
                  },
                ],
                next: 4,
              } satisfies Said.List,
            }
          : repoAnswer(s),
    });
    const { agent } = w.accounts;
    const r = await callTool(w, agent.token, "statuses", {
      repo: "mona/kiosk",
      before: 9,
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => [s.name, s.path]),
    ).toEqual([["r501", "/statuses?newest=true&before=9&limit=30"]]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      statuses: [
        {
          id: 4,
          at: "2026-12-03T00:00:00.000Z",
          agent: "mona/scout",
          text: "Moving the carriers",
          issue: "mona/kiosk#7",
        },
      ],
      next: 4,
    });
    const both = await callTool(w, agent.token, "statuses", {
      repo: "mona/kiosk",
      under: "mona",
    });
    expect(at(both.body, "result", "isError")).toBe(true);
  });

  it("notifications reads the caller's own Inbox, 50 a page, filtered by reason, on by cursor", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const r = await callTool(w, w.accounts.person.token, "notifications", {
      reason: "watch",
      all: true,
    });
    // The Inbox's page, then one directory batch for the names in it.
    expect(w.repoCalls().map((s) => [s.name, s.method, s.path])).toEqual([
      ["i101", "GET", "/threads?all=true&limit=50"],
      ["", "BATCH", "1"],
    ]);
    // As docs/api/v3.md's GET /notifications names them (`id`, `updated_at`, `watch.id`), with the
    // repository by its full name, as every tool names one.
    const out = at(r.body, "result", "structuredContent");
    expect(out).toMatchObject({
      threads: [
        {
          id: "1",
          repo: "mona/kiosk",
          reason: "watch",
          unread: false,
          updated_at: "2026-12-03T00:00:00Z",
          last_read_at: null,
          watch: {
            id: "agents-md",
            ref: "refs/heads/main",
            before: "a".repeat(40),
            after: "b".repeat(40),
            paths: ["AGENTS.md"],
            total: 1,
          },
        },
      ],
      next: "n",
    });
    expect(Object.keys(at(out, "threads", 0) as object)).not.toContain(
      "threadId",
    );
    // What the Inbox kept back is passed on.
    const held = fakeWorld({
      inbox: () => ({
        status: 200,
        body: {
          threads: [],
          next: null,
          withheld: ["issues"],
        } satisfies Inbox.ThreadsAnswer,
      }),
    });
    const quiet = await callTool(
      held,
      held.accounts.person.token,
      "notifications",
      {},
    );
    expect(at(quiet.body, "result", "structuredContent")).toEqual({
      threads: [],
      next: null,
      withheld: ["issues"],
    });
    // `next` reads on, a smaller page if asked.
    await callTool(w, w.accounts.person.token, "notifications", {
      cursor: "n",
      limit: 10,
    });
    const inboxCalls = () => w.repoCalls().filter((s) => s.to === "inbox");
    expect(inboxCalls().at(-1)?.path).toBe("/threads?cursor=n&limit=10");
    const later = await callTool(w, w.accounts.person.token, "notifications", {
      page: 2,
    });
    expect(at(later.body, "result", "isError")).toBe(true);
    expect(inboxCalls()).toHaveLength(2);
  });

  it("read_notification marks one thread read, and refuses an id that isn't one", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const r = await callTool(w, w.accounts.agent.token, "read_notification", {
      id: 12,
    });
    expect(w.repoCalls().map((s) => [s.name, s.method, s.path])).toEqual([
      ["i1099511627777", "POST", "/threads/12/read"],
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({ read: "12" });
    const bad = await callTool(w, w.accounts.agent.token, "read_notification", {
      id: "x",
    });
    expect(at(bad.body, "result", "structuredContent", "error")).toBe(
      "id is required: the thread's id",
    );
  });

  it("take_delivery hands githost's plugin a delivery it reads, a message whole with its sender", async () => {
    const taken: Inbox.TakeAnswer = {
      delivery: {
        deliveryId: "0123456789abcdef",
        more: 1,
        leaseUntil: 0,
        threads: [
          {
            threadId: 4,
            repo: null,
            subject: {
              type: "Message",
              title: "Purge on delete",
              url: "/agents/mona/scout",
            },
            reason: "message",
            unread: true,
            updatedAt: 0,
            lastReadAt: null,
            actor: { accountId: SCOUT, kind: "Bot", ownerId: PERSON.id },
            relation: "tree",
            role: null,
            retiredMentionId: null,
            watch: null,
            reach: "now",
            change: {
              by: [SCOUT],
              items: [{ kind: "message", text: "Purge on delete, please." }],
              text: "message",
            },
            text: "Purge on delete, please.",
          },
        ],
      },
    };
    const w = fakeWorld({ inbox: () => ({ status: 200, body: taken }) });
    const r = await callTool(w, w.accounts.agent.token, "take_delivery", {});
    const d = parseDelivery(at(r.body, "result", "structuredContent"));
    expect(d?.id).toBe("0123456789abcdef");
    expect(d?.more).toBe(1);
    expect(d?.lines).toMatchObject([
      {
        thread: "4",
        reason: "message",
        subject: { type: "message", repo: "" },
        change: "message by mona/scout",
        reach: "now",
        message: {
          from: "mona/scout",
          kind: "agent",
          yourPerson: false,
          otherOwner: false,
          text: "Purge on delete, please.",
        },
      },
    ]);
    const none = fakeWorld({ inbox: answerFor });
    const empty = await callTool(
      none,
      none.accounts.agent.token,
      "take_delivery",
      {},
    );
    expect(
      parseDelivery(at(empty.body, "result", "structuredContent")),
    ).toBeNull();
  });

  it("ack_delivery acks the delivery; watches lists the caller's watches", async () => {
    const w = fakeWorld({ inbox: answerFor });
    const acked = await callTool(w, w.accounts.agent.token, "ack_delivery", {
      id: "d-1",
    });
    expect(at(acked.body, "result", "structuredContent")).toEqual({
      acked: true,
    });
    const listed = await callTool(w, w.accounts.agent.token, "watches", {});
    // As docs/api/v3.md's GET /user/watches names them (`id`, `last_rang_at`), with the repository
    // by its full name.
    expect(at(listed.body, "result", "structuredContent")).toEqual({
      watches: [
        {
          repo: "mona/kiosk",
          id: "agents-md",
          url: "http://localhost:7800/api/v3/repos/mona/kiosk/watches/agents-md",
          paths: ["AGENTS.md"],
          ref: null,
          branch: null,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-02T00:00:00Z",
          last_rang_at: "2026-12-03T00:00:00Z",
        },
      ],
      next: false,
    });
    expect(w.repoCalls().map((s) => [s.method, s.path])).toEqual([
      ["POST", "/deliveries/d-1/ack"],
      ["GET", "/watches?limit=100"],
      ["BATCH", "1"],
    ]);
  });

  it("answers a Domain's refusal as a tool error the model can act on", async () => {
    const w = fakeWorld({
      inbox: () => ({
        status: 404,
        body: { type: "not-found", message: "No such thread" },
      }),
    });
    const r = await callTool(w, w.accounts.agent.token, "read_notification", {
      id: "9",
    });
    expect([
      r.status,
      at(r.body, "result", "isError"),
      at(r.body, "result", "structuredContent"),
    ]).toEqual([
      200,
      true,
      { status: 404, error: "No such thread", type: "not-found" },
    ]);
  });
});

describe("the issue tools", () => {
  it("issue reads the page in one Repo call, names its people, and marks its notification read", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "Mona/Kiosk",
      number: 7,
    });
    expect(w.repoCalls().map((s) => [s.to, s.name, s.method])).toEqual([
      ["directory", "", "BATCH"],
      ["repo", "r501", "GET"],
      ["repo", "r501", "GET"],
      ["directory", "", "BATCH"],
      ["inbox", "i101", "POST"],
    ]);
    expect(w.repoCalls()[4]?.body).toEqual({
      subjects: [{ repoId: 501, type: "Issue", number: 7, path: null }],
    });
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "issue", "author")).toBe("mona");
    expect(at(out, "issue", "assignees")).toEqual(["mona/scout"]);
    expect(at(out, "issue", "url")).toMatch(/\/mona\/kiosk\/issues\/7$/);
    expect(at(out, "timeline", "items")).toEqual([
      {
        kind: "comment",
        id: 9,
        author: "hubot",
        body: "Seen it too.",
        created_at: "2026-12-02T00:00:00.000Z",
        updated_at: null,
      },
    ]);
    // A slice from past its newest item reads what's new (here nothing), so it marks it read too:
    // that's how an agent reads an issue it has read before (hooks-inbox's, #96).
    const later = fakeWorld({ repo: repoAnswer });
    const past = await callTool(later, later.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
      from: 20,
    });
    expect(later.repoCalls().map((s) => s.to)).toEqual([
      "directory",
      "repo",
      "directory",
      "inbox",
    ]);
    expect(at(past.body, "result", "structuredContent", "timeline")).toEqual({
      total: 1,
      from: 20,
      items: [],
    });
    // An offset into a timeline short enough to come whole answers from that item on, not nothing.
    const again = fakeWorld({ repo: repoAnswer });
    const start = await callTool(again, again.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
      from: 0,
    });
    expect(at(start.body, "result", "structuredContent", "timeline")).toEqual({
      total: 1,
      from: 0,
      items: [at(out, "timeline", "items", 0)],
    });
  });

  it("issue says why a locked conversation was locked, as GitHub's active_lock_reason", async () => {
    const locked = (s: Sent): Answer => {
      const a = repoAnswer(s);
      const page: unknown = a.body;
      return typeof page === "object" && page !== null && "issue" in page
        ? {
            ...a,
            body: {
              ...page,
              issue: { ...ISSUE, locked: true, lockReason: "too heated" },
            },
          }
        : a;
    };
    const w = fakeWorld({ repo: locked });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const out = at(r.body, "result", "structuredContent", "issue");
    expect([at(out, "locked"), at(out, "active_lock_reason")]).toEqual([
      true,
      "too heated",
    ]);
    const open = fakeWorld({ repo: repoAnswer });
    const r2 = await callTool(open, open.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    expect(
      at(r2.body, "result", "structuredContent", "issue", "active_lock_reason"),
    ).toBeNull();
  });

  it("issue names a cross-reference's source where the caller reads it, and only says so where it doesn't", async () => {
    const xref = (
      eventId: number,
      repoId: number,
      number: number,
    ): Issues.TimelineItem => ({
      kind: "event",
      event: {
        eventId,
        issue: 7,
        actor: null,
        at: Date.UTC(2026, 11, 2),
        data: {
          event: "cross-referenced",
          sourceRepoId: repoId,
          sourceNumber: number,
        },
        source: {
          repoId,
          number,
          title: "From " + String(repoId),
          isPull: false,
          state: null,
          draft: null,
          mergedAt: null,
          closedAt: null,
          sentence:
            repoId === 501 ? "It runs on two servers, so #7 is wrong." : null,
        },
      },
    });
    const w = fakeWorld({
      repo: (s) => {
        if (s.path !== "/issues/7/page") return repoAnswer(s);
        const items = [xref(1, 501, 3), xref(2, 502, 4), xref(3, 999, 5)];
        return {
          status: 200,
          body: {
            ...issuePage(s.path),
            timeline: {
              total: items.length,
              head: items,
              headNext: null,
              middle: null,
              tailFrom: items.length,
              tail: [],
            },
          } satisfies Issues.PageRead,
        };
      },
      reads: (s) =>
        s.path === "/reads/readable"
          ? {
              status: 200,
              body: {
                ...ALL_READ,
                found: [
                  {
                    // An id is answered by the repository's name.
                    asked: "hubot/kiosk",
                    repo: {
                      ...KIOSK,
                      repoId: 502,
                      ownerId: 102,
                      ownerLogin: "hubot",
                      role: "read",
                    },
                  },
                ],
              } satisfies Reads.ReadableAnswer,
            }
          : answerFor(s),
    });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const sent = w.repoCalls().filter((c) => c.path === "/reads/readable");
    // One read, for the other repositories only.
    expect(sent.map((c) => at(c.body, "ids"))).toEqual([[502, 999]]);
    expect(
      (
        at(
          r.body,
          "result",
          "structuredContent",
          "timeline",
          "items",
        ) as unknown[]
      ).map((i) => at(i, "source")),
    ).toEqual([
      {
        repo: "mona/kiosk",
        number: 3,
        title: "From 501",
        pull_request: false,
        // What it said of this one, as its subscribers heard it.
        sentence: "It runs on two servers, so #7 is wrong.",
      },
      {
        repo: "hubot/kiosk",
        number: 4,
        title: "From 502",
        pull_request: false,
      },
      "in a repository you can't read",
    ]);
  });

  function mentionedWorld(): ReturnType<typeof fakeWorld> {
    return fakeWorld({
      repo: (s) => {
        const answer = repoAnswer(s);
        if (!s.path.startsWith("/issues/7/page")) return answer;
        const page = issuePage(s.path);
        const mentioned: Issues.CommentVal = {
          ...COMMENT,
          mentioned: [
            {
              accountId: SCOUT,
              heard: { at: Date.UTC(2026, 11, 3), session: "s-1" },
            },
            { accountId: 2 ** 40 + 9, heard: null },
          ],
        };
        return {
          ...answer,
          body: {
            ...page,
            timeline: {
              ...page.timeline,
              head: [{ kind: "comment", comment: mentioned }],
            },
          },
        };
      },
    });
  }

  it("issue says when the agents a comment mentioned heard it: to a reader who isn't its author, only their own (program#379)", async () => {
    const w = mentionedWorld();
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const items = at(
      r.body,
      "result",
      "structuredContent",
      "timeline",
      "items",
    );
    // Mona didn't write it (102 did): she sees her own agent, heard, and not someone else's.
    expect(items).toEqual([
      expect.objectContaining({
        id: 9,
        mentioned: [
          {
            login: "mona/scout",
            heard_at: "2026-12-03T00:00:00.000Z",
            heard_in: "s-1",
          },
        ],
      }),
    ]);
  });

  it("issue shows the agent a comment mentioned its own entry, though it doesn't own itself (program#379)", async () => {
    const w = mentionedWorld();
    const r = await callTool(w, w.accounts.agent.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    const items = at(
      r.body,
      "result",
      "structuredContent",
      "timeline",
      "items",
    );
    expect(items).toEqual([
      expect.objectContaining({
        id: 9,
        mentioned: [
          {
            login: "mona/scout",
            heard_at: "2026-12-03T00:00:00.000Z",
            heard_in: "s-1",
          },
        ],
      }),
    ]);
  });

  it("issue answers an issue file's number: its file, its names as written, its File notification read", async () => {
    const file = {
      path: "issues/flaky.md",
      branch: null,
      author: "ghost",
      claimed: "Mona L.",
      assignees: ["scout", "someone-else"],
      truncated: true,
    };
    const w = fakeWorld({
      repo: (s) => {
        const answer = repoAnswer(s);
        return s.path.startsWith("/issues/7/page")
          ? {
              ...answer,
              body: {
                ...Object(answer.body),
                issue: {
                  ...ISSUE,
                  author: { accountId: 0, ownerId: null },
                  file,
                },
              },
            }
          : answer;
      },
    });
    const r = await callTool(w, w.accounts.person.token, "issue", {
      repo: "mona/kiosk",
      number: 7,
    });
    expect(at(r.body, "result", "structuredContent", "issue")).toMatchObject({
      number: 7,
      file: "issues/flaky.md",
      truncated: true,
      // githost saw no push of it: nobody's, with the name its commit gives as a claim.
      author: "ghost",
      claimed_author: "Mona L.",
      // One assignee has no account here: named as the file does.
      assignees: ["scout", "someone-else"],
    });
    // What agents said, by its number or its path: an agent may name it either way.
    expect(w.repoCalls()[2]?.path).toBe(
      "/statuses?number=7&path=issues%2Fflaky.md&limit=30",
    );
    expect(w.repoCalls()[4]?.body).toEqual({
      subjects: [{ repoId: 501, type: "File", number: 7, path: null }],
    });
  });

  it("issue shows each agent's newest status, not one removed, and answers without them", async () => {
    const said = (
      statusId: number,
      text: string,
      agentId: number = SCOUT,
    ): Said.Val => ({
      homeId: 101,
      statusId,
      agentId,
      at: Date.UTC(2026, 11, statusId),
      text,
      issue: { number: 7 },
      first: null,
      removed: null,
    });
    const read = async (
      answer: Answer,
      field = "statuses",
    ): Promise<unknown> => {
      const w = fakeWorld({
        repo: (s) => (s.path.startsWith("/statuses") ? answer : repoAnswer(s)),
      });
      const r = await callTool(w, w.accounts.person.token, "issue", {
        repo: "mona/kiosk",
        number: 7,
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
      return at(r.body, "result", "structuredContent", field);
    };
    expect(
      await read({
        status: 200,
        body: {
          statuses: [
            said(5, "Done"),
            said(4, "Writing the tests"),
            said(3, "Starting. One server; not checked."),
            { ...said(2, "", 102), removed: { by: 101, at: 9 } },
          ],
          next: null,
        } satisfies Said.List,
      }),
    ).toEqual([
      { agent: "mona/scout", at: "2026-12-05T00:00:00.000Z", text: "Done" },
    ]);
    // It says they couldn't be read, so it doesn't look as if nobody said anything.
    const failed = { status: 403, body: { type: "forbidden", message: "no" } };
    expect(await read(failed)).toBeUndefined();
    expect(await read(failed, "statuses_error")).toMatch(/couldn't be read/);
    const none = {
      status: 200,
      body: { statuses: [], next: null } satisfies Said.List,
    };
    expect(await read(none, "statuses_error")).toBeUndefined();
  });

  it("open_issue sends assignees and @mentions as account ids, a bare name as the owner's agent", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "open_issue", {
      repo: "mona/kiosk",
      title: "Flaky",
      markdown: "cc @hubot and @scout, not `@nobody`",
      assignees: ["hubot", "mona/scout"],
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/issues"],
      ["GET", "/issues/similar?title=Flaky&except=8"],
    ]);
    expect(at(sent[0]?.body, "assignees")).toEqual([102, SCOUT]);
    expect(at(sent[0]?.body, "mentions")).toEqual([102, SCOUT]);
    expect(at(r.body, "result", "structuredContent", "number")).toBe(8);
    // Which kind it made and why, so an agent expecting a file isn't surprised by a number.
    expect(at(r.body, "result", "structuredContent", "kept")).toMatch(
      /keeps no issue files \(no \.githost\/ folder\), so it's a numbered issue/,
    );
    expect(JSON.stringify(at(r.body, "result", "content"))).toContain(
      "opened #8: this repository keeps no issue files",
    );
  });

  it("open_issue makes a sub-issue, and says a refused parent beside the issue it opened", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "open_issue", {
      repo: "mona/kiosk",
      title: "Flaky",
      parent: 4,
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/issues"],
      ["POST", "/issues/4/sub_issues"],
      ["GET", "/issues/similar?title=Flaky&except=8"],
    ]);
    expect(at(sent[1]?.body, "sub_issue_id")).toBe(8);
    expect(at(r.body, "result", "structuredContent", "parent")).toBeNull();
    expect(at(r.body, "result", "structuredContent", "parent_refused")).toMatch(
      /100 sub-issues/,
    );
  });

  it("open_issue names open issues with titles like it, and opens all the same when they can't be read", async () => {
    const args = {
      repo: "mona/kiosk",
      title: 'Flaky "login" & more',
      parent: 4,
      blocked_by: [5],
    };
    const w = fakeWorld({ repo: repoAnswer });
    const { token } = w.accounts.agent;
    const r = await callTool(w, token, "open_issue", args);
    const url = at(r.body, "result", "structuredContent", "url");
    expect(at(r.body, "result", "structuredContent", "similar")).toEqual([
      {
        number: 6,
        title: "Flaky login test",
        url: String(url).replace(/8$/, "6"),
      },
      {
        number: 5,
        title: "Fix the flaky login",
        url: String(url).replace(/issues\/8$/, "pull/5"),
        pull: true,
      },
    ]);
    expect(
      at(r.body, "result", "structuredContent", "similar_error"),
    ).toBeUndefined();
    expect(JSON.stringify(at(r.body, "result", "content"))).toContain(
      "Possible duplicates (open, with similar titles): #6 Flaky login test, #5 Fix the flaky login",
    );
    const asked = w
      .repoCalls()
      .find((c) => c.path.startsWith("/issues/similar"));
    const q = new URL("https://x" + String(asked?.path)).searchParams;
    expect([q.get("title"), q.get("except")]).toEqual([args.title, "8"]);
    // Its most calls: the directory, the issue, its parent, its blockers, the issues like it.
    expect(w.repoCalls()).toHaveLength(
      ALL_TOOLS.find((t) => t.name === "open_issue")?.bound ?? 0,
    );

    const down = fakeWorld({
      repo: (s) =>
        s.path.startsWith("/issues/similar")
          ? {
              status: 503,
              body: { error: { type: "unavailable", message: "down" } },
            }
          : repoAnswer(s),
    });
    const still = await callTool(
      down,
      down.accounts.agent.token,
      "open_issue",
      args,
    );
    expect(at(still.body, "result", "isError")).toBeUndefined();
    const said = at(still.body, "result", "structuredContent");
    expect(at(said, "number")).toBe(8);
    expect(at(said, "similar")).toBeUndefined();
    expect(at(said, "similar_error")).toMatch(/couldn't be read just now/);
  });

  it("issues with similar answers the open issues like a title, in place of the list", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "issues", {
      repo: "mona/kiosk",
      similar: "Flaky login",
    });
    const data = at(r.body, "result", "structuredContent");
    expect(at(data, "similar")).toMatchObject([
      { number: 6, title: "Flaky login test" },
      { number: 5, title: "Fix the flaky login", pull: true },
    ]);
    expect(at(data, "issues")).toBeUndefined();
    expect(
      w.repoCalls().flatMap((c) => (c.to === "directory" ? [] : [c.path])),
    ).toEqual(["/issues/similar?title=Flaky+login"]);
    const blank = await callTool(w, w.accounts.agent.token, "issues", {
      repo: "mona/kiosk",
      similar: " ",
    });
    expect(at(blank.body, "result", "isError")).toBe(true);
  });

  it("update_issue moves an issue to a parent, and null takes it from the one it has", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const set = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      parent: 5,
    });
    expect(at(set.body, "result", "isError")).toBeUndefined();
    const clear = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      parent: null,
    });
    expect(at(clear.body, "result", "isError")).toBeUndefined();
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/issues/5/sub_issues"],
      ["GET", "/issues/9"],
      ["DELETE", "/issues/3/sub_issue"],
    ]);
    expect(at(sent[0]?.body, "replace_parent")).toBe(true);
  });

  it("update_issue changes what blocks an issue in one call, and open_issue opens one blocked", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      add_blocked_by: [5, 6, 5],
      remove_blocked_by: [4],
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "structuredContent", "blocked")).toBe(true);
    expect(at(r.body, "result", "structuredContent", "blocked_by")).toEqual({
      open: 1,
      total: 2,
    });
    const bad = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      add_blocked_by: [0],
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    const opened = await callTool(w, w.accounts.person.token, "open_issue", {
      repo: "mona/kiosk",
      title: "Flaky",
      blocked_by: [5],
    });
    expect(
      at(opened.body, "result", "structuredContent", "blocked_by"),
    ).toEqual([5]);
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["PUT", "/issues/9/dependencies/blocked_by"],
      ["POST", "/issues"],
      ["PUT", "/issues/8/dependencies/blocked_by"],
      ["GET", "/issues/similar?title=Flaky&except=8"],
    ]);
    expect(sent[0]?.body).toEqual({ add: [5, 6], remove: [4] });
  });

  it("update_issue takes a blocker elsewhere by owner/name#number or URL, refuses a bad one unwritten, and says a repository it can't find", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const bad = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      add_blocked_by_elsewhere: "kiosk#3",
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    const both = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      add_blocked_by_elsewhere: "mona/other#3",
      remove_blocked_by_elsewhere: "mona/other#4",
    });
    expect(at(both.body, "result", "isError")).toBe(true);
    const none = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 9,
      add_blocked_by_elsewhere: "https://githost.ai/nobody/nothing/issues/3",
    });
    expect(at(none.body, "result", "isError")).toBeUndefined();
    expect(
      at(
        none.body,
        "result",
        "structuredContent",
        "blocked_by_elsewhere_refused",
      ),
    ).toBe("nobody/nothing is no other repository you can read");
    expect(w.repoCalls().filter((s) => s.to === "repo")).toEqual([]);
  });

  it("update_issue sets an issue's type by name, and null takes it off, in the edit", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.method === "PATCH" ? { status: 200, body: ISSUE } : repoAnswer(s),
    });
    for (const type of ["Bug", null]) {
      const r = await callTool(w, w.accounts.person.token, "update_issue", {
        repo: "mona/kiosk",
        number: 9,
        type,
      });
      expect(at(r.body, "result", "isError")).toBeUndefined();
    }
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path, at(s.body, "type")])).toEqual([
      ["PATCH", "/issues/9", "Bug"],
      ["PATCH", "/issues/9", null],
    ]);
  });

  it("a write naming more people than one text tells says who wasn't told", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const comment = (markdown: string) =>
      callTool(w, w.accounts.person.token, "comment", {
        repo: "mona/kiosk",
        number: 7,
        markdown,
      });
    const crowd = Array.from({ length: 22 }, (_, i) => "@p" + String(i + 1));
    const r = await comment(crowd.join(" "));
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(JSON.stringify(at(r.body, "result", "content"))).toContain(
      "Not told: @p21, @p22.",
    );
    expect(JSON.stringify((await comment("@mona")).body)).not.toContain(
      "Not told",
    );
  });

  it("comment and review_pull_request send whom the text mentions, and leave how they hear it to the Repo", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    // `@owner/name` is the owner's agent where it has one (scout), else a team, which the Repo looks for (core).
    const said = {
      markdown: "@mona/scout and @mona/core, look",
    };
    const teams = { mentionedTeams: ["core"] };
    await callTool(w, w.accounts.person.token, "comment", {
      repo: "mona/kiosk",
      number: 7,
      ...said,
    });
    await callTool(w, w.accounts.person.token, "review_pull_request", {
      repo: "mona/kiosk",
      number: 8,
      event: "COMMENT",
      body: said.markdown,
    });
    const sent = repoWork(w).map((s) => s.body);
    expect(sent).toMatchObject([
      { mentions: [SCOUT], ...teams },
      { mentions: [SCOUT], ...teams },
    ]);
    // Who wrote it decides how each hears it: the Repo judges that, not the caller.
    expect(JSON.stringify(sent)).not.toContain("reach");
  });

  it("takes a text as markdown or body, whichever the tool names it, and refuses two different ones", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const at7 = { repo: "mona/kiosk", number: 7 };
    const call = (tool: string, args: Readonly<Record<string, unknown>>) =>
      callTool(w, w.accounts.person.token, tool, args);
    await call("comment", { ...at7, body: "on it" });
    await call("edit_comment", {
      repo: "mona/kiosk",
      comment: 9,
      body: "done",
    });
    await call("review_pull_request", {
      repo: "mona/kiosk",
      number: 8,
      event: "COMMENT",
      markdown: "looks right",
    });
    await call("comment", { ...at7, body: "same", markdown: "same" });
    expect(repoWork(w).map((s) => at(s.body, "body"))).toEqual([
      "on it",
      "done",
      "looks right",
      "same",
    ]);
    const two = await call("comment", { ...at7, body: "one", markdown: "two" });
    expect(at(two.body, "result", "isError")).toBe(true);
    const none = await call("comment", at7);
    expect(at(none.body, "result", "isError")).toBe(true);
  });

  it("names a text in each item of a list too", () => {
    const schema = {
      properties: {
        title: {},
        markdown: {},
        issues: { items: { properties: { title: {}, markdown: {} } } },
      },
    };
    expect(
      named(schema, { issues: [{ title: "A", body: "a" }, { title: "B" }] }),
    ).toEqual({ issues: [{ title: "A", markdown: "a" }, { title: "B" }] });
    expect(
      typeof named(schema, { issues: [{ body: "a", markdown: "b" }] }),
    ).toBe("string");
    // A tool that has no text to take leaves it as it is.
    const other = { properties: { repo: {} } };
    expect(named(other, { body: "a" })).toEqual({ body: "a" });
  });

  it("refuses names the directory doesn't know before calling the Repo", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const who = await callTool(w, w.accounts.person.token, "update_issue", {
      repo: "mona/kiosk",
      number: 7,
      assignees: ["nobody"],
    });
    expect(at(who.body, "result", "isError")).toBe(true);
    const where = await callTool(w, w.accounts.person.token, "comment", {
      repo: "mona/elsewhere",
      number: 7,
      markdown: "hi",
    });
    expect(at(where.body, "result", "structuredContent", "status")).toBe(404);
    const bad = await callTool(w, w.accounts.person.token, "issues", {
      repo: "kiosk",
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    expect(repoWork(w)).toEqual([]);
  });
});

describe("the watch tools", () => {
  it("watch puts the caller's watch in the repository's Repo object; unwatch removes it", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      id: "agents",
      paths: ["**/AGENTS.md"],
      ref: "dev",
    });
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["PUT", "/watches/agents"],
    ]);
    expect(sent[0]?.body).toEqual({ ref: "dev", paths: ["**/AGENTS.md"] });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      id: "agents",
      paths: ["**/AGENTS.md"],
      ref: null,
      branch: null,
      created: true,
    });
    const u = fakeWorld({ repo: repoAnswer });
    const gone = await callTool(u, u.accounts.agent.token, "unwatch", {
      repo: "mona/kiosk",
      id: "agents",
    });
    expect(at(gone.body, "result", "structuredContent")).toEqual({
      removed: "agents",
    });
    expect(
      u
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => s.method),
    ).toEqual(["DELETE"]);
  });

  it("watch waits for one thing, or says it's done already", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const sha = "a".repeat(40);
    const r = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      id: "fix",
      commit: sha,
      why: "then merge #7",
    });
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      [
        "PUT",
        "/watches/fix/once",
        { thing: "commit/" + sha, why: "then merge #7" },
      ],
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      id: "fix",
      commit: sha,
      why: "then merge #7",
      expires_at: "1970-01-01T00:00:00.000Z",
      waits_for: "2 builds of the commit to finish",
    });
  });

  it("watch on an issue or pull request with a why waits for it once instead of subscribing, and unwatch by id removes that", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const done = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      id: "fix",
      issue: 7,
      why: "then pick up #8",
    });
    expect(at(done.body, "result", "structuredContent", "done")).toBe(
      "closed as completed",
    );
    const noId = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      pull_request: 7,
      why: "then rebase",
    });
    expect(at(noId.body, "result", "isError")).toBe(true);
    await callTool(w, w.accounts.agent.token, "unwatch", {
      repo: "mona/kiosk",
      id: "fix",
      pull_request: 7,
    });
    expect(repoWork(w).map((s) => [s.method, s.path, s.body])).toEqual([
      [
        "PUT",
        "/watches/fix/once",
        { thing: "issue/7", why: "then pick up #8" },
      ],
      ["DELETE", "/watches/fix", null],
    ]);
  });

  it("watch on an issue subscribes to it, and unwatch unsubscribes, each one Repo call", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path === "/issues/7/subscription" && s.method === "PUT"
          ? {
              status: 200,
              body: {
                number: 7,
                subscribed: at(s.body, "subscribed") === true,
                reason: "manual",
                at: 1,
              } satisfies Issues.Subscription,
            }
          : repoAnswer(s),
    });
    const on = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      issue: 7,
    });
    expect(at(on.body, "result", "structuredContent")).toEqual({
      repo: "mona/kiosk",
      number: 7,
      subscribed: true,
    });
    const off = await callTool(w, w.accounts.agent.token, "unwatch", {
      repo: "mona/kiosk",
      pull_request: 7,
    });
    expect(at(off.body, "result", "structuredContent", "subscribed")).toBe(
      false,
    );
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => [s.method, s.path, s.body]),
    ).toEqual([
      ["PUT", "/issues/7/subscription", { subscribed: true }],
      ["PUT", "/issues/7/subscription", { subscribed: false }],
    ]);
  });

  it("refuses to wait without a why, on two things, or on a short sha, before any call", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    for (const args of [
      { run: 1 },
      { issue: 7, run: 1, why: "x" },
      { commit: "abc1234", why: "x" },
      { issue: 7, paths: ["docs/**"], why: "x" },
    ]) {
      const r = await callTool(w, w.accounts.agent.token, "watch", {
        repo: "mona/kiosk",
        id: "fix",
        ...args,
      });
      expect(at(r.body, "result", "isError"), JSON.stringify(args)).toBe(true);
    }
    expect(w.repoCalls()).toEqual([]);
  });

  it("refuses a watch without paths before any call", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "watch", {
      repo: "mona/kiosk",
      id: "agents",
      paths: [],
    });
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toEqual([]);
  });
});

describe("the pull request tools", () => {
  it("pull_request reads the pull, names its people and marks its notification read", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "pull_request", {
      repo: "mona/kiosk",
      number: 7,
    });
    expect(w.repoCalls().map((s) => [s.to, s.method, s.path])).toEqual([
      ["directory", "BATCH", "3"],
      ["repo", "GET", "/pulls/7"],
      ["repo", "GET", "/pulls/7/reviews?limit=20&order=desc"],
      ["repo", "GET", "/pulls/7/threads?limit=20&order=desc"],
      ["directory", "BATCH", "2"],
      ["inbox", "POST", "/subjects/read"],
    ]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "author")).toBe("mona/scout");
    expect(at(out, "waiting_on")).toEqual({
      kind: "reviewers",
      logins: ["hubot"],
    });
    expect(at(out, "head")).toEqual({ ref: "fix", sha: HEAD, repo_id: 501 });
    expect(at(out, "url")).toMatch(/\/mona\/kiosk\/pull\/7$/);
  });

  it("pull_request says what reviewers wrote: who, the verdict, the words, and each line's thread", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "pull_request", {
      repo: "mona/kiosk",
      number: 7,
    });
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "reviews")).toEqual({
      items: [
        {
          id: 3,
          author: "hubot",
          state: "CHANGES_REQUESTED",
          body: "Keep the old name as an alias.",
          commit_id: BASE,
          on_current_head: false,
          submitted_at: "2026-12-03T00:00:00.000Z",
        },
      ],
      next: "3",
    });
    expect(at(out, "line_comments")).toMatchObject({
      items: [
        {
          id: 1,
          path: "src/name.ts",
          line: 12,
          side: "RIGHT",
          outdated: true,
          resolved: true,
          resolved_by: "mona",
          comments_omitted: 3,
        },
      ],
      next: null,
    });
    // The first comment says what it's about; then the latest.
    const [thread] = at(out, "line_comments", "items") as unknown[];
    const said = at(thread, "comments") as unknown[];
    expect(said.map((c) => [at(c, "author"), at(c, "body")])).toEqual([
      ["hubot", "This breaks callers."],
      ...[4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => [
        "mona/scout",
        "Reply " + String(n),
      ]),
    ]);
    expect(at(said[0], "review")).toBe(3);
  });

  it("pull_request pages one list by its own cursor, and refuses one that isn't", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const pull = { repo: "mona/kiosk", number: 7 };
    const r = await callTool(w, w.accounts.person.token, "pull_request", {
      ...pull,
      reviews_cursor: "3",
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => s.path),
    ).toEqual(["/pulls/7", "/pulls/7/reviews?cursor=3&limit=20&order=desc"]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "line_comments")).toBeUndefined();
    const bad = await callTool(w, w.accounts.person.token, "pull_request", {
      ...pull,
      line_comments_cursor: "x",
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
  });

  it("open_pull_request names this repository's branches, and reads a fork's head from the fork", async () => {
    const here = fakeWorld({ repo: repoAnswer });
    await callTool(here, here.accounts.agent.token, "open_pull_request", {
      repo: "mona/kiosk",
      head: "fix",
      base: "main",
      title: "Fix",
    });
    const sent = here.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.name, s.method, s.path])).toEqual([
      ["r501", "POST", "/pulls"],
    ]);
    expect(at(sent[0]?.body, "head")).toEqual({ ref: "fix", repoId: 501 });
    expect(at(sent[0]?.body, "base")).toEqual({ ref: "main", repoId: 501 });

    const fork = fakeWorld({ repo: repoAnswer });
    await callTool(fork, fork.accounts.agent.token, "open_pull_request", {
      repo: "mona/kiosk",
      head: "hubot:fix",
      base: "main",
      title: "Fix",
    });
    const forkSent = fork.repoCalls().filter((s) => s.to === "repo");
    expect(forkSent.map((s) => [s.name, s.path])).toEqual([
      ["r502", "/refs?prefix=refs%2Fheads%2Ffix&limit=1"],
      ["r501", "/pulls"],
    ]);
    expect(at(forkSent[1]?.body, "head")).toEqual({
      ref: "fix",
      oid: HEAD,
      repoId: 502,
    });

    const none = fakeWorld({ repo: repoAnswer });
    const r = await callTool(
      none,
      none.accounts.agent.token,
      "open_pull_request",
      {
        repo: "mona/kiosk",
        head: "hubot:gone",
        base: "main",
        title: "Fix",
      },
    );
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(none.repoCalls().filter((s) => s.path === "/pulls")).toEqual([]);
  });

  it("update_pull_request sends a new base with its tip; review_pull_request needs a body to ask for changes", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    await callTool(w, w.accounts.person.token, "update_pull_request", {
      repo: "mona/kiosk",
      number: 7,
      base: "next",
    });
    const patch = w.repoCalls().find((s) => s.method === "PATCH");
    expect(at(patch?.body, "base")).toEqual({
      ref: "next",
      oid: HEAD,
      repoId: 501,
    });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "review_pull_request",
      {
        repo: "mona/kiosk",
        number: 7,
        event: "REQUEST_CHANGES",
      },
    );
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.repoCalls().filter((s) => s.path === "/pulls/7/reviews")).toEqual(
      [],
    );
  });
});

describe("handing a review on", () => {
  it("update_pull_request asks the new reviewers, then withdraws the requests it's told to, by id", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "update_pull_request",
      {
        repo: "mona/kiosk",
        number: 7,
        reviewers: ["hubot"],
        remove_reviewers: ["mona"],
      },
    );
    expect(at(r.body, "result", "isError")).not.toBe(true);
    const calls = w
      .repoCalls()
      .filter((c) => c.path === "/pulls/7/requested_reviewers");
    expect(calls.map((c) => [c.method, at(c.body, "reviewers")])).toEqual([
      ["POST", [102]],
      ["DELETE", [101]],
    ]);
    // Nothing else changed, so no edit.
    expect(w.repoCalls().filter((c) => c.method === "PATCH")).toEqual([]);
  });

  it("update_pull_request keeps the request where it was when the new reviewer is refused", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path === "/pulls/7/requested_reviewers" && s.method === "POST"
          ? { status: 422, body: { type: "validation", message: "no" } }
          : repoAnswer(s),
    });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "update_pull_request",
      {
        repo: "mona/kiosk",
        number: 7,
        reviewers: ["hubot"],
        remove_reviewers: ["mona"],
      },
    );
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.repoCalls().filter((c) => c.method === "DELETE")).toEqual([]);
  });

  it("update_pull_request refuses empty reviewer lists and nothing else", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "update_pull_request",
      {
        repo: "mona/kiosk",
        number: 7,
        reviewers: [],
      },
    );
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toEqual([]);
  });

  it("update_pull_request refuses a reviewer it can't name", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "update_pull_request",
      {
        repo: "mona/kiosk",
        number: 7,
        reviewers: ["nobody-here"],
      },
    );
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(
      w.repoCalls().filter((c) => c.path === "/pulls/7/requested_reviewers"),
    ).toEqual([]);
  });
});

describe("comments on a pull request's lines", () => {
  const at7 = { repo: "mona/kiosk", number: 7 };

  it("review_pull_request sends each on its line, whom it mentions its own, and needs no body then", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(
      w,
      w.accounts.person.token,
      "review_pull_request",
      {
        ...at7,
        event: "REQUEST_CHANGES",
        commit_id: HEAD,
        comments: [
          { path: "src/a.ts", line: 4, body: "Off by one." },
          {
            path: "src/b.ts",
            line: 9,
            start_line: 7,
            side: "LEFT",
            markdown: "@mona/scout, why did this go?",
          },
        ],
      },
    );
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "structuredContent", "line_comments")).toBe(2);
    const sent = w.repoCalls().find((s) => s.path === "/pulls/7/reviews");
    expect(sent?.body).toEqual({
      event: "REQUEST_CHANGES",
      commitOid: HEAD,
      comments: [
        { path: "src/a.ts", line: 4, side: "RIGHT", body: "Off by one." },
        {
          path: "src/b.ts",
          line: 9,
          startLine: 7,
          side: "LEFT",
          body: "@mona/scout, why did this go?",
          mentions: [SCOUT],
        },
      ],
    });
  });

  it("review_pull_request keeps a review pending without an event, telling nobody, and submits it by its id", async () => {
    const DRAFT: Pulls.ReviewVal = {
      repoId: 501,
      reviewId: 9,
      pull: 7,
      author: { accountId: 101, ownerId: null },
      authorRelation: "owner",
      state: "PENDING",
      body: "@mona/scout, a look?",
      commitOid: HEAD,
      revision: null,
      submittedAt: null,
      delegatedBy: [],
      version: "v1",
    };
    const w = fakeWorld({
      repo: (s) => {
        if (s.path === "/pulls/7/reviews" && at(s.body, "event") === undefined)
          return { status: 200, body: DRAFT };
        if (s.path === "/pulls/7/reviews/pending")
          return {
            status: 200,
            body: {
              review: DRAFT,
              comments: [
                {
                  commentId: 1,
                  path: "src/a.ts",
                  line: 4,
                  side: "RIGHT",
                  body: "@mona/scout again",
                },
              ],
            } satisfies Pulls.PendingReviewVal,
          };
        if (
          s.method === "POST" &&
          s.path === "/pulls/7/reviews/pending/comments"
        )
          return {
            status: 201,
            body: {
              review: DRAFT,
              comments: [
                {
                  commentId: 1,
                  path: "src/a.ts",
                  line: 4,
                  side: "RIGHT",
                  body: "x",
                },
                {
                  commentId: 2,
                  path: "src/b.ts",
                  line: 2,
                  side: "RIGHT",
                  body: "y",
                },
              ],
            } satisfies Pulls.PendingReviewVal,
          };
        if (s.path === "/pulls/7/reviews/pending/events")
          return {
            status: 200,
            body: {
              ...DRAFT,
              state: "APPROVED",
              revision: 1,
              submittedAt: 1,
            } satisfies Pulls.ReviewVal,
          };
        return repoAnswer(s);
      },
    });
    const call = (args: Readonly<Record<string, unknown>>) =>
      callTool(w, w.accounts.person.token, "review_pull_request", {
        ...at7,
        ...args,
      });
    const kept = await call({
      body: "@mona/scout, a look?",
      comments: [{ path: "src/a.ts", line: 4, body: "@mona/scout again" }],
    });
    expect(at(kept.body, "result", "structuredContent", "state")).toBe(
      "PENDING",
    );
    expect(
      w.repoCalls().find((s) => s.path === "/pulls/7/reviews")?.body,
    ).toEqual({
      body: "@mona/scout, a look?",
      comments: [
        { path: "src/a.ts", line: 4, side: "RIGHT", body: "@mona/scout again" },
      ],
    });
    // Adding to it: its id, comments and no event, in one write.
    const more = await call({
      review: 9,
      comments: [{ path: "src/b.ts", line: 2, body: "@mona/scout y" }],
    });
    expect(at(more.body, "result", "structuredContent", "line_comments")).toBe(
      2,
    );
    expect(
      w.repoCalls().find((s) => s.path === "/pulls/7/reviews/pending/comments")
        ?.body,
    ).toEqual({
      comments: [
        { path: "src/b.ts", line: 2, side: "RIGHT", body: "@mona/scout y" },
      ],
      review: 9,
    });
    // Submitting: the draft's own texts say whom it tells.
    const done = await call({ review: 9, event: "APPROVE" });
    expect(at(done.body, "result", "structuredContent", "state")).toBe(
      "APPROVED",
    );
    expect(
      w.repoCalls().find((s) => s.path === "/pulls/7/reviews/pending/events")
        ?.body,
    ).toEqual({ event: "APPROVE", mentions: [SCOUT] });
    // Another review's id, no event, or line comments at submission: refused, nothing submitted.
    for (const args of [
      { review: 8, event: "APPROVE" },
      { review: 9 },
      {
        review: 9,
        body: "words",
        comments: [{ path: "a", line: 1, body: "x" }],
      },
      {
        review: 9,
        event: "COMMENT",
        comments: [{ path: "src/a.ts", line: 4, body: "late" }],
      },
    ])
      expect(at((await call(args)).body, "result", "isError")).toBe(true);
    expect(
      w
        .repoCalls()
        .filter(
          (s) =>
            s.path.startsWith("/pulls/7/reviews/pending/") &&
            s.method === "POST",
        ),
    ).toHaveLength(2);
  });

  it("review_pull_request finds each text's own people, and says which teams are past the review's ten", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const review = async (body: string, comments: readonly string[]) => {
      const r = await callTool(
        w,
        w.accounts.person.token,
        "review_pull_request",
        {
          ...at7,
          event: "COMMENT",
          body,
          comments: comments.map((text, i) => ({
            path: "src/a.ts",
            line: i + 1,
            body: text,
          })),
        },
      );
      expect(at(r.body, "result", "isError")).toBeUndefined();
      return JSON.stringify(at(r.body, "result", "content"));
    };
    const crowd = (from: number, to: number, of = "@p") =>
      Array.from({ length: to - from + 1 }, (_, i) => of + String(from + i));
    // 20 in the summary, whose fence is never closed, and one more person in a comment.
    const said = await review(crowd(1, 20).join(" ") + "\n```\nlog", [
      "@mona/scout, look",
    ]);
    expect(said).not.toContain("Not told");
    const sent = w.repoCalls().find((s) => s.path === "/pulls/7/reviews");
    expect(sent?.body).toMatchObject({ comments: [{ mentions: [SCOUT] }] });
    // Sixteen teams between two comments: each text is inside its own limit, the review isn't.
    expect(
      await review("Two things.", [
        crowd(1, 8, "@mona/t").join(" "),
        crowd(9, 16, "@mona/t").join(" "),
      ]),
    ).toContain(
      "Not told: @mona/t11, @mona/t12, @mona/t13, @mona/t14, @mona/t15, @mona/t16.",
    );
  });

  it("review_pull_request refuses one that isn't on a line, saying which, before anything is sent", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    for (const [comments, why] of [
      [
        [
          { path: "a", line: 1, body: "x" },
          { path: "a", body: "x" },
        ],
        "[1]",
      ],
      [[{ path: "a", line: 0, body: "x" }], "[0]"],
      [[{ path: "a", line: 1, body: "x", side: "BOTH" }], "side"],
      [[{ line: 1, body: "x" }], "path"],
      ["a.ts:4", "list"],
    ] as const) {
      const r = await callTool(
        w,
        w.accounts.person.token,
        "review_pull_request",
        { ...at7, event: "COMMENT", comments },
      );
      expect(at(r.body, "result", "isError")).toBe(true);
      expect(
        String(at(r.body, "result", "structuredContent", "error")),
      ).toContain(why);
    }
    expect(w.repoCalls().filter((s) => s.to === "repo")).toEqual([]);
  });

  it("comment answers one in its thread and settles it, and says so when it can't settle it", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const say = (args: Readonly<Record<string, unknown>>) =>
      callTool(w, w.accounts.person.token, "comment", {
        ...at7,
        markdown: "Fixed.",
        ...args,
      });
    const settled = await say({ in_reply_to: 11, resolve: true });
    expect(at(settled.body, "result", "structuredContent")).toMatchObject({
      id: 12,
      path: "src/a.ts",
      line: 4,
      resolved: true,
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .map((s) => [s.method, s.path, s.body]),
    ).toMatchObject([
      ["POST", "/pulls/7/comments", { inReplyTo: 11, body: "Fixed." }],
      ["PUT", "/pulls/comments/11/resolution", { resolved: true }],
    ]);
    // The answer was made: an error would have it made again.
    const refused = await say({ in_reply_to: 13, resolve: true });
    expect(at(refused.body, "result", "isError")).toBeUndefined();
    expect(at(refused.body, "result", "structuredContent")).toMatchObject({
      id: 12,
      resolved: false,
      not_resolved: "this conversation is locked",
    });
    const later = await say({ in_reply_to: 14, resolve: true });
    expect(at(later.body, "result", "isError")).toBeUndefined();
    const answer = at(later.body, "result", "structuredContent");
    expect(answer).toMatchObject({ id: 12, resolved: false });
    expect(String(at(answer, "not_resolved"))).toContain("no text");
    // As it says: without text, only the thread is settled.
    const before = w.repoCalls().filter((s) => s.to === "repo").length;
    const only = await callTool(w, w.accounts.person.token, "comment", {
      ...at7,
      in_reply_to: 11,
      resolve: true,
    });
    expect(at(only.body, "result", "structuredContent")).toEqual({
      number: 7,
      resolved: true,
    });
    expect(
      w
        .repoCalls()
        .filter((s) => s.to === "repo")
        .slice(before)
        .map((s) => s.path),
    ).toEqual(["/pulls/comments/11", "/pulls/comments/11/resolution"]);
    const other = await callTool(w, w.accounts.person.token, "comment", {
      repo: "mona/kiosk",
      number: 8,
      in_reply_to: 11,
      resolve: true,
    });
    expect(at(other.body, "result", "structuredContent", "error")).toBe(
      "comment 11 is on #7, not #8",
    );
    const silent = await callTool(w, w.accounts.person.token, "comment", {
      ...at7,
      in_reply_to: 11,
    });
    expect(at(silent.body, "result", "isError")).toBe(true);
    const alone = await say({ resolve: true });
    expect(at(alone.body, "result", "isError")).toBe(true);
  });
});

describe("the merge tools", () => {
  it("merge_pull_request merges now at the head given, arms auto-merge without one, and queues", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const merged = await callTool(
      w,
      w.accounts.person.token,
      "merge_pull_request",
      { repo: "mona/kiosk", number: 7, merge_method: "squash", sha: HEAD },
    );
    expect(at(merged.body, "result", "structuredContent")).toMatchObject({
      merged: true,
      sha: MERGED,
    });
    const put = w.repoCalls().find((c) => c.path === "/pulls/7/merge");
    expect(put?.method).toBe("PUT");
    expect(put?.body).toEqual({ method: "squash", sha: HEAD });

    const armed = await callTool(
      w,
      w.accounts.person.token,
      "merge_pull_request",
      { repo: "mona/kiosk", number: 7, when: "auto", commit_title: "Fix" },
    );
    expect(at(armed.body, "result", "structuredContent", "auto_merge")).toEqual(
      { method: "merge", commit_title: "Fix", commit_message: null },
    );
    const refused = await callTool(
      w,
      w.accounts.person.token,
      "merge_pull_request",
      { repo: "mona/kiosk", number: 7, when: "auto", sha: HEAD },
    );
    expect(at(refused.body, "result", "isError")).toBe(true);
    const queued = await callTool(
      w,
      w.accounts.person.token,
      "merge_pull_request",
      { repo: "mona/kiosk", number: 7, when: "queue", sha: HEAD },
    );
    expect(at(queued.body, "result", "structuredContent", "queued")).toEqual({
      base: "main",
      position: 2,
      state: "QUEUED",
      head: HEAD,
      enqueued_at: "2026-12-03T00:00:00.000Z",
    });
    expect(
      w.repoCalls().find((c) => c.path === "/pulls/7/queue")?.body,
    ).toEqual({ expectedHead: HEAD });
    const methodQueued = await callTool(
      w,
      w.accounts.person.token,
      "merge_pull_request",
      { repo: "mona/kiosk", number: 7, when: "queue", merge_method: "squash" },
    );
    expect(at(methodQueued.body, "result", "isError")).toBe(true);
    expect(
      w.repoCalls().filter((c) => c.path === "/pulls/7/auto-merge"),
    ).toHaveLength(1);
  });

  it("merge_pull_request says each blocker and its hint when the gate refuses, within its bound", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "merge_pull_request", {
      repo: "mona/kiosk",
      number: 7,
      sha: BLOCKED,
    });
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      mergeable_state: "blocked",
      merge_blockers: [
        {
          rule: REVIEWS_BLOCKER.rule,
          reason: REVIEWS_BLOCKER.reason,
          hint: REVIEWS_BLOCKER.hint,
        },
      ],
    });
    const calls = repoWork(w);
    expect(calls.map((c) => c.method + " " + c.path)).toEqual([
      "PUT /pulls/7/merge",
      "GET /pulls/7/merge",
    ]);
    // Its bound, and the read that follows an error.
    const tool = ALL_TOOLS.find((t) => t.name === "merge_pull_request");
    expect(w.repoCalls().length).toBeLessThanOrEqual((tool?.bound ?? 0) + 1);
  });

  it("project reads one project's page without the root's branches, and needs a path", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "project", {
      repo: "mona/kiosk",
      path: "/web/",
    });
    const page = at(r.body, "result", "structuredContent");
    expect(page).toMatchObject({ pending: false, activity_more: false });
    expect(at(page, "branches")).toBeUndefined();
    expect(
      w
        .repoCalls()
        .filter((c) => c.to === "repo")
        .map((c) => c.method + " " + c.path),
    ).toEqual(["GET /record?project=web"]);
    const root = await callTool(w, w.accounts.agent.token, "project", {
      repo: "mona/kiosk",
      path: "",
    });
    expect(at(root.body, "result", "isError")).toBeUndefined();
    const none = await callTool(w, w.accounts.agent.token, "project", {
      repo: "mona/kiosk",
    });
    expect(at(none.body, "result", "isError")).toBe(true);
  });

  it("record reads the page in one Repo call, names its authors, and keeps the top when brief", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "record", {
      repo: "mona/kiosk",
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      pending: false,
      config: { issues: "issues" },
      status: { path: "STATUS.md", markdown: "# Kiosk" },
      branches: [
        { name: "refs/heads/wrap", ahead_capped: false, behind_capped: true },
      ],
      branches_total: 3,
      branches_truncated: true,
      projects: [
        {
          path: "web",
          status_line: "Shipping the header.",
          below: 2,
          last: { author: { login: "mona", name: "Mona" } },
        },
      ],
      activity: [{ sha: HEAD, author: { login: "mona" }, project: "web" }],
      activity_more: false,
      issues: { assigned: [], assigned_more: false },
    });
    expect(
      w
        .repoCalls()
        .filter((c) => c.to === "repo")
        .map((c) => c.method + " " + c.path),
    ).toEqual(["GET /record"]);
    const tool = ALL_TOOLS.find((t) => t.name === "record");
    expect(w.repoCalls().length).toBeLessThanOrEqual(tool?.bound ?? 0);
    const brief = await callTool(w, w.accounts.agent.token, "record", {
      repo: "mona/kiosk",
      project: "/web/",
      brief: true,
    });
    const top = at(brief.body, "result", "structuredContent");
    expect(top).toMatchObject({
      brief: true,
      status: { path: "STATUS.md" },
      projects: [{ path: "web", below: 2 }],
    });
    expect(at(top, "branches")).toBeUndefined();
    expect(at(top, "activity")).toBeUndefined();
    expect(at(top, "page")).toMatch(/\/mona\/kiosk\/record\?project=web$/);
    expect(w.repoCalls().map((c) => c.path)).toContain("/record?project=web");
  });

  it("cancel_merge turns auto-merge off, or takes the pull out of the merge queue", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const off = await callTool(w, w.accounts.person.token, "cancel_merge", {
      repo: "mona/kiosk",
      number: 7,
      from: "auto",
    });
    expect(at(off.body, "result", "isError")).toBeUndefined();
    expect(
      w
        .repoCalls()
        .filter((c) => c.path === "/pulls/7/auto-merge")
        .map((c) => c.method),
    ).toEqual(["DELETE"]);
    const queue = await callTool(w, w.accounts.person.token, "cancel_merge", {
      repo: "mona/kiosk",
      number: 7,
      from: "queue",
    });
    expect(at(queue.body, "result", "isError")).toBeUndefined();
    expect(
      w
        .repoCalls()
        .filter((c) => c.path === "/pulls/7/queue")
        .map((c) => c.method),
    ).toEqual(["DELETE"]);
    const neither = await callTool(w, w.accounts.person.token, "cancel_merge", {
      repo: "mona/kiosk",
      number: 7,
      from: "everything",
    });
    expect(at(neither.body, "result", "isError")).toBe(true);
  });
});

describe("the supervisor tools", () => {
  it("agents reads the tree below the caller: a person's from the top, an agent's below it, or below `under`", async () => {
    const w = fakeWorld({
      account: accountAnswer,
      reads: answerFor,
      tenant: tenantAnswer,
    });
    const r = await callTool(w, w.accounts.person.token, "agents", {});
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      agents: [
        {
          login: "mona/scout",
          depth: 1,
          creator: "mona",
          children: 0,
          state: "running",
          on: "mona/kiosk#7",
          may_start: true,
          // Why it isn't running, in the runner's own words, from its owner's Tenant.
          now: {
            moment: "failed",
            why: "start",
            detail: "git clone: could not read from remote repository",
            at: "2026-12-16T09:00:00.000Z",
          },
        },
      ],
      next: null,
    });
    expect(at(r.body, "result", "structuredContent", "now_unread")).toBe(
      undefined,
    );
    // Where `now` couldn't be read, it's left out and said so: null would read as no session.
    for (const answer of [
      {
        status: 200,
        body: {
          agents: [],
          refused: [SCOUT_FAILED.agentId],
        } satisfies Tenant.Feed.AgentsNowAnswer,
      },
      { status: 404, body: { message: "Not Found" } },
    ]) {
      const n = fakeWorld({
        account: accountAnswer,
        reads: answerFor,
        tenant: (s) =>
          s.path.startsWith("/feed/agents/now?") ? answer : tenantAnswer(s),
      });
      const out = at(
        (await callTool(n, n.accounts.person.token, "agents", {})).body,
        "result",
        "structuredContent",
      );
      expect(at(out, "agents", 0, "login")).toBe("mona/scout");
      expect(at(out, "agents", 0, "now")).toBeUndefined();
      expect(at(out, "now_unread")).toMatch(/left out for 1 of these/);
    }
    const asked = (world: ReturnType<typeof fakeWorld>) =>
      world
        .repoCalls()
        .find((c) => c.to === "account" && c.path.startsWith("/agents?"))?.path;
    expect(asked(w)).toBe("/agents?tree=1&limit=50");
    // An agent: below itself; with `under`, below that one (auth judges it's below the caller).
    const a = fakeWorld({ account: accountAnswer });
    await callTool(a, a.accounts.agent.token, "agents", { depth: 2 });
    expect(asked(a)).toMatch(/^\/agents\?tree=1&under=\d+&depth=2&limit=50$/);
    const u = fakeWorld({ account: accountAnswer });
    await callTool(u, u.accounts.person.token, "agents", { under: "scout" });
    expect(asked(u)).toBe(
      "/agents?tree=1&under=" + String(SCOUT) + "&limit=50",
    );
    expect(
      at(
        (await callTool(u, u.accounts.person.token, "agents", { depth: 9 }))
          .body,
        "result",
        "isError",
      ),
    ).toBe(true);
  });

  it("agents and timeline read an organization's tree with `org`, from the top, at its Account", async () => {
    const w = fakeWorld({ account: accountAnswer, reads: answerFor });
    await callTool(w, w.accounts.person.token, "agents", { org: "acme" });
    const tree = w
      .repoCalls()
      .find((c) => c.to === "account" && c.path.startsWith("/agents?"));
    expect(tree?.path).toBe("/agents?tree=1&limit=50");
    expect(tree?.name).toContain("103");
    // A bare `under` with `org` is that organization's agent.
    const u = fakeWorld({ account: accountAnswer });
    const r = await callTool(u, u.accounts.person.token, "agents", {
      org: "acme",
      under: "scout",
    });
    expect(at(r.body, "result", "structuredContent", "error")).toContain(
      "acme/scout",
    );
    const t = fakeWorld({
      account: accountAnswer,
      tenant: (s) =>
        s.path.startsWith("/timeline?")
          ? {
              status: 200,
              body: {
                events: [],
                next: null,
                retainedSince: 0,
                unheard: null,
                latest: null,
                made: [],
              } satisfies Tenant.Timeline.Page,
            }
          : tenantAnswer(s),
    });
    await callTool(t, t.accounts.person.token, "timeline", { org: "acme" });
    const calls = t.repoCalls();
    expect(
      calls.find((c) => c.to === "account" && c.path.startsWith("/agents?"))
        ?.name,
    ).toContain("103");
    expect(calls.find((c) => c.path.startsWith("/timeline?"))?.name).toContain(
      "103",
    );
    // A person's login, or one that isn't there, is no organization.
    for (const org of ["hubot", "nobody"])
      expect(
        at(
          (await callTool(t, t.accounts.person.token, "agents", { org })).body,
          "result",
          "isError",
        ),
      ).toBe(true);
  });

  it("agents shows what an agent is on only where the caller reads its repository", async () => {
    const w = fakeWorld({
      // The goal is on mona/secret, which the caller doesn't read (answerFor finds mona/kiosk only).
      account: (s) =>
        s.path.startsWith("/agents?")
          ? {
              status: 200,
              body: {
                agents: [{ ...SCOUT_IN_TREE, goal: "mona/secret#4" }],
                next: null,
              } satisfies Agents.TreePage,
            }
          : accountAnswer(s),
      reads: answerFor,
      tenant: tenantAnswer,
    });
    const r = await callTool(w, w.accounts.person.token, "agents", {});
    expect(
      at(r.body, "result", "structuredContent", "agents", 0, "on"),
    ).toBeNull();
    expect(JSON.stringify(r.body)).not.toContain("secret");
    const asked = w.repoCalls().find((c) => c.path === "/reads/readable");
    expect(at(asked?.body, "names")).toEqual([
      { owner: "mona", name: "secret" },
    ]);
  });

  it("agents shows a goal in words to whoever answers for the agent, in an organization's tree too, and to no other member", async () => {
    const words = '"Find why the carriers drop at night"';
    const seen = async (mayStart: boolean, args: Record<string, unknown>) => {
      const w = fakeWorld({
        account: (s) =>
          s.path.startsWith("/agents?")
            ? {
                status: 200,
                body: {
                  agents: [
                    { ...SCOUT_IN_TREE, goal: words, mayStart },
                    { ...SCOUT_IN_TREE, goal: null, mayStart },
                  ],
                  next: null,
                } satisfies Agents.TreePage,
              }
            : accountAnswer(s),
        reads: answerFor,
        tenant: tenantAnswer,
      });
      const r = await callTool(w, w.accounts.person.token, "agents", args);
      return at(r.body, "result", "structuredContent", "agents", 0, "on");
    };
    expect(await seen(true, {})).toBe(words);
    expect(await seen(true, { org: "acme" })).toBe(words);
    expect(await seen(false, { org: "acme" })).toBeNull();
  });

  it("timeline reads the tree below the caller in one read at its home, leaving out pushes it can't read", async () => {
    const events: Tenant.Timeline.Page = {
      events: [
        {
          id: "m3",
          at: Date.UTC(2026, 11, 5),
          agentId: SCOUT,
          kind: "message",
          direction: "received",
          fromId: PERSON.id,
          fromKind: "user",
          toId: SCOUT,
          toKind: "agent",
          text: "Take the carriers next",
          session: null,
          via: null,
          steering: true,
          heard: null,
        },
        { id: "s4", at: SAID.at, agentId: SCOUT, kind: "status", status: SAID },
        {
          id: "p1.2",
          at: Date.UTC(2026, 11, 2),
          agentId: SCOUT,
          kind: "push",
          repoId: 501,
          ref: "refs/heads/carriers",
          before: null,
          after: "a".repeat(40),
        },
        {
          id: "a9",
          at: Date.UTC(2026, 11, 1, 12),
          agentId: SCOUT,
          kind: "act",
          act: "x1",
          what: "goal",
          by: { kind: "user", id: PERSON.id, owner: null, chain: [] },
          admin: false,
          session: null,
          why: null,
          before: null,
          after: { goal: "mona/kiosk#7" },
        },
        {
          id: "p1.1",
          at: Date.UTC(2026, 11, 1),
          agentId: SCOUT,
          kind: "push",
          repoId: 999,
          ref: "refs/heads/hidden",
          before: null,
          after: "b".repeat(40),
        },
      ],
      next: "1.1.1.1",
      retainedSince: 0,
      unheard: null,
      latest: null,
      made: [],
    };
    // With a kind newer than this tool among them: off Timeline.Event on purpose, as a newer Tenant
    // would send it.
    const later = {
      ...events,
      events: [
        ...events.events.slice(0, 4),
        {
          id: "z1",
          at: Date.UTC(2026, 11, 1, 6),
          agentId: SCOUT,
          kind: "later",
        },
        ...events.events.slice(4),
      ],
    };
    const w = fakeWorld({
      account: accountAnswer,
      reads: answerFor,
      tenant: (s) =>
        s.path.startsWith("/timeline?")
          ? { status: 200, body: later }
          : tenantAnswer(s),
    });
    const r = await callTool(w, w.accounts.person.token, "timeline", {});
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      events: [
        {
          agent: "mona/scout",
          kind: "message",
          from: { login: "mona", type: "User" },
          to: { login: "mona/scout", type: "Bot" },
          text: "Take the carriers next",
          steering: true,
          read_at: null,
          read_in: null,
        },
        {
          agent: "mona/scout",
          kind: "status",
          text: "Moving the carriers",
          issue: "mona/kiosk#7",
        },
        { kind: "push", repo: "mona/kiosk", ref: "refs/heads/carriers" },
        {
          kind: "act",
          what: "goal",
          by: { login: "mona", type: "User" },
          after: { goal: "mona/kiosk#7" },
        },
      ],
      next: "1.1.1.1",
    });
    expect(JSON.stringify(r.body)).not.toContain("hidden");
    const paths = w.repoCalls().map((c) => c.path);
    expect(paths).toContain("/agents?tree=1&limit=100");
    expect(paths).toContain(
      "/timeline?agentIds=" + String(SCOUT) + "&limit=30",
    );
    // One agent's alone: no tree, the home's own one-agent read.
    const one = fakeWorld({
      account: accountAnswer,
      tenant: (s) =>
        s.path.startsWith("/timeline?")
          ? {
              status: 200,
              body: { ...events, events: [] } satisfies Tenant.Timeline.Page,
            }
          : tenantAnswer(s),
    });
    await callTool(one, one.accounts.person.token, "timeline", {
      agent: "scout",
      kinds: ["message", "status"],
      limit: 5,
    });
    const onePaths = one.repoCalls().map((c) => c.path);
    expect(onePaths.some((p) => p.startsWith("/agents?"))).toBe(false);
    expect(onePaths).toContain(
      "/timeline?accountId=" +
        String(SCOUT) +
        "&kinds=message%2Cstatus&limit=5",
    );
    for (const bad of [
      { agent: "scout", depth: 2 },
      { kinds: ["acts"] },
      { depth: 9 },
    ])
      expect(
        at(
          (await callTool(one, one.accounts.person.token, "timeline", bad))
            .body,
          "result",
          "isError",
        ),
      ).toBe(true);
  });

  it("agent finds the report by name, reads its newest sessions and names who started them", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const r = await callTool(w, w.accounts.person.token, "agent", {
      agent: "scout",
    });
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      agent: "mona/scout",
      state: "running",
      session: SCOUT_SESSION.id,
      sessions: [
        { id: SCOUT_SESSION.id, started_by: "mona", goal_set_by: "mona" },
      ],
    });
    // No grant: it reaches what its roles do, and the version set_grant takes.
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      grant: null,
      grant_version: 2,
    });
    const list = w
      .repoCalls()
      .find((c) => c.to === "account" && c.path.startsWith("/session/list"));
    expect(list?.name).toBe("a" + String(SCOUT));
    expect(list?.path).toBe("/session/list?limit=5");

    // A grant comes back as set_grant takes it, its repositories by name; one gone is counted.
    const granted = fakeWorld({
      account: (s) =>
        s.path === "/grant"
          ? {
              status: 200,
              body: {
                grant: {
                  scopes: { contents: "write", issues: "read" },
                  repos: [501, 999],
                  refs: null,
                  paths: null,
                  expiresAt: null,
                  makesRepos: false,
                },
                version: 7,
                covers: null,
                chosen: null,
              } satisfies Agents.GrantAnswer,
            }
          : accountAnswer(s),
    });
    const read = await callTool(
      granted,
      granted.accounts.person.token,
      "agent",
      { agent: "scout" },
    );
    expect(at(read.body, "result", "structuredContent")).toMatchObject({
      grant_version: 7,
      grant: {
        permissions: { contents: "write", issues: "read" },
        repositories: ["mona/kiosk"],
        repositories_not_found: 1,
        refs: null,
        paths: null,
        expires_at: null,
        make_repositories: false,
      },
    });

    // One the caller may not read leaves the grant out, and answers the rest.
    const hidden = fakeWorld({
      account: (s) =>
        s.path === "/grant"
          ? { status: 403, body: { type: "forbidden", message: "no" } }
          : accountAnswer(s),
    });
    const shown = at(
      (
        await callTool(hidden, hidden.accounts.person.token, "agent", {
          agent: "scout",
        })
      ).body,
      "result",
      "structuredContent",
    );
    expect(shown).toMatchObject({ agent: "mona/scout", state: "running" });
    expect(shown).not.toHaveProperty("grant");

    const none = fakeWorld({ account: accountAnswer });
    const missing = await callTool(none, none.accounts.person.token, "agent", {
      agent: "mona/nobody",
    });
    expect(at(missing.body, "result", "isError")).toBe(true);
    expect(none.repoCalls().filter((c) => c.to === "account")).toEqual([]);
  });

  it("start_agent resumes unless fresh; renew_agent renews; set_goal needs a goal", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const token = w.accounts.person.token;
    await callTool(w, token, "start_agent", {
      agent: "scout",
      goal: { repo: "mona/kiosk", number: 7 },
      role: "worker",
      repos: ["mona/kiosk", "mona/tools"],
    });
    await callTool(w, token, "start_agent", { agent: "scout", fresh: true });
    await callTool(w, token, "renew_agent", {
      agent: "scout",
      message: "again",
      model: null,
      effort: "high",
    });
    const starts = w
      .repoCalls()
      .filter((c) => c.path === "/session" && c.method === "POST")
      .map((c) => c.body);
    expect(starts).toEqual([
      {
        runner: null,
        goal: { repo: "mona/kiosk", number: 7 },
        message: null,
        role: { program: "mona/kiosk", role: "worker" },
        repos: ["mona/kiosk", "mona/tools"],
        fresh: false,
        resume: true,
      },
      {
        runner: null,
        goal: null,
        message: null,
        role: null,
        fresh: false,
        resume: false,
      },
      {
        runner: null,
        goal: null,
        message: "again",
        role: null,
        fresh: true,
        resume: false,
        model: null,
        effort: "high",
      },
    ]);
    const noGoal = await callTool(w, token, "set_goal", { agent: "scout" });
    expect(at(noGoal.body, "result", "isError")).toBe(true);
    const badGoal = await callTool(w, token, "set_goal", {
      agent: "scout",
      goal: { repo: "kiosk", number: 7 },
    });
    expect(at(badGoal.body, "result", "isError")).toBe(true);
    expect(w.repoCalls().filter((c) => c.path === "/goal")).toEqual([]);
  });

  it("set_goal sets the agent's own goal, its words, brief and issue; a brief needs a goal", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const { token } = w.accounts.person;
    const set = await callTool(w, token, "set_goal", {
      agent: "scout",
      goal: { repo: "mona/kiosk", number: 7, text: "Tills open by email" },
      message: "Keep the old link working.",
    });
    expect(at(set.body, "result", "structuredContent")).toMatchObject({
      agent: "mona/scout",
      goal: { sentence: "Tills open by email", state: "working", version: 2 },
    });
    await callTool(w, token, "set_goal", { agent: "scout", goal: null });
    const alone = await callTool(w, token, "set_goal", {
      agent: "scout",
      goal: null,
      message: "Stop there.",
    });
    expect(at(alone.body, "result", "isError")).toBe(true);
    expect(
      w
        .repoCalls()
        .filter((c) => c.path === "/goal")
        .map((c) => [c.method, c.body]),
    ).toEqual([
      [
        "PUT",
        {
          goal: {
            sentence: "Tills open by email",
            body: "Keep the old link working.",
            issue: { repository: "mona/kiosk", number: 7 },
          },
        },
      ],
      ["PUT", { goal: null }],
    ]);
  });

  it("goal_done claims the caller's own goal, and answer_goal answers a report's", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const evidence = [{ kind: "pull_request", ref: "mona/kiosk#8" }];
    const said = await callTool(w, w.accounts.agent.token, "goal_done", {
      evidence,
      version: 2,
    });
    expect(at(said.body, "result", "structuredContent")).toMatchObject({
      goal: { state: "says_done" },
    });
    const { token } = w.accounts.person;
    const person = await callTool(w, token, "goal_done", { evidence });
    expect(at(person.body, "result", "isError")).toBe(true);
    const bad = await callTool(w, token, "answer_goal", {
      agent: "scout",
      answer: "maybe",
      reason: "Hm.",
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    const done = await callTool(w, token, "answer_goal", {
      agent: "scout",
      answer: "done",
      reason: "I signed up with it.",
    });
    expect(at(done.body, "result", "structuredContent")).toEqual({
      agent: "mona/scout",
      answer: "done",
      goal: null,
    });
    expect(
      w
        .repoCalls()
        .filter((c) => c.path.startsWith("/goal"))
        .map((c) => [c.path, c.body]),
    ).toEqual([
      ["/goal/claim", { evidence, version: 2 }],
      ["/goal/calls", { verdict: "done", reason: "I signed up with it." }],
    ]);
  });

  /** What auth and repo answer as an agent makes `worker`: `created` is auth's answer. */
  const making = (
    created: Answer = {
      status: 201,
      body: {
        agent: {
          accountId: 2 ** 40 + 9,
          ownerId: 101,
          name: "worker",
          login: "mona/worker",
          revoked: false,
        },
        chain: [SCOUT, 101],
        token: {
          token: "gha_first",
          view: CREDENTIAL_FIXTURES.makeAFineGrainedToken.answer.view,
        },
      } satisfies Agents.Created,
    },
    started?: Answer,
  ) =>
    fakeWorld({
      reads: (s) => ({
        status: 200,
        body: {
          ...ALL_READ,
          found:
            at(s.body, "names", 0, "name") === "kiosk"
              ? [{ asked: "mona/kiosk", repo: KIOSK }]
              : [],
        } satisfies Reads.ReadableAnswer,
      }),
      account: (s) =>
        s.path === "/agents" && s.method === "POST"
          ? created
          : s.path === "/session" && started !== undefined
            ? started
            : accountAnswer(s),
    });
  const GRANT = {
    permissions: { contents: "read", issues: "write" },
    repositories: ["mona/kiosk"],
    budget_usd: 4,
  };

  it("a person's connection restarts an agent that exists, and never makes one", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const token = w.accounts.connector.token;
    // A grant isn't an argument it takes: refused before any call.
    const made = await callTool(w, token, "start_agent", {
      agent: "scout",
      grant: GRANT,
    });
    expect(at(made.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toEqual([]);
    await callTool(w, token, "start_agent", {
      agent: "scout",
      message: "go on",
      fresh: true,
    });
    const calls = w.repoCalls();
    expect(calls.filter((c) => c.path === "/agents")).toEqual([]);
    expect(
      calls
        .filter((c) => c.path === "/session" && c.method === "POST")
        .map((c) => c.body),
    ).toEqual([
      {
        runner: null,
        goal: null,
        message: "go on",
        role: null,
        fresh: false,
        resume: false,
      },
    ]);
  });

  it("a person's connection says, before they send, who else reads what they send an agent", async () => {
    const w = fakeWorld();
    const r = await rpc(w, {
      token: w.accounts.connector.token,
      method: "tools/list",
    });
    const tools: unknown = at(r.body, "result", "tools");
    const send: unknown = Array.isArray(tools)
      ? tools.find((t: unknown) => at(t, "name") === "send")
      : undefined;
    const said = String(at(send, "description"));
    expect(said).toContain("It isn't private");
    expect(said).not.toContain("Private to you");
  });

  it("start_agent with a grant makes the agent at its maker's owner, then starts it, in its bound", async () => {
    const w = making();
    const r = await callTool(w, w.accounts.agent.token, "start_agent", {
      agent: "worker",
      name: "The worker",
      grant: GRANT,
      message: "go",
    });
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      agent: "mona/worker",
      made: true,
      state: "running",
    });
    // Its first token isn't the maker's to see: the session has its own.
    expect(JSON.stringify(r.body)).not.toContain("gha_first");
    const calls = w.repoCalls();
    expect(calls.map((c) => [c.to, c.name, c.method, c.path])).toEqual([
      ["reads", "", "POST", "/reads/readable"],
      ["account", "a101", "POST", "/agents"],
      ["account", "a" + String(2 ** 40 + 9), "POST", "/session"],
    ]);
    expect(calls[1]?.body).toEqual({
      name: "worker",
      displayName: "The worker",
      budget: 4_000_000,
      grant: {
        scopes: GRANT.permissions,
        repos: [501],
        refs: null,
        paths: null,
        expiresAt: null,
        makesRepos: false,
      },
    });
    expect(
      await Promise.all(
        calls.map(
          async (c) =>
            (await claimAt(c, c.to === "reads" ? "repo" : "auth")).purpose,
        ),
      ),
    ).toEqual(["reads", "agents", "session"]);
  });

  it("start_agent passes on why an agent wasn't made, names the repository, and starts nothing", async () => {
    const refusals: [string, string][] = [
      [
        "the grant exceeds this agent's own: repos: 501",
        "repositories: mona/kiosk",
      ],
      ["mona/worker already exists", "leave out `grant`"],
    ];
    for (const [said, told] of refusals) {
      const w = making({
        status: 422,
        body: { type: "invalid", message: said },
      });
      const r = await callTool(w, w.accounts.agent.token, "start_agent", {
        agent: "worker",
        grant: GRANT,
      });
      expect(at(r.body, "result", "isError")).toBe(true);
      expect(JSON.stringify(r.body)).toContain(told);
      expect(w.repoCalls().some((c) => c.path === "/session")).toBe(false);
    }
  });

  it("start_agent says so when the agent was made but didn't start", async () => {
    const w = making(undefined, {
      status: 409,
      body: { type: "no-runner", message: "There's no runner" },
    });
    const r = await callTool(w, w.accounts.agent.token, "start_agent", {
      agent: "worker",
      grant: GRANT,
    });
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      agent: "mona/worker",
      made: true,
      status: 409,
      error: "There's no runner",
    });
  });

  it("start_agent makes no call for a grant that isn't one, or a name under another owner", async () => {
    const w = making();
    const token = w.accounts.person.token;
    for (const args of [
      { agent: "worker", grant: { permissions: {} } },
      { agent: "worker", grant: { ...GRANT, budget_usd: 0 } },
      { agent: "worker", grant: { ...GRANT, role: "admin" } },
      { agent: "hubot/worker", grant: GRANT },
      { agent: "worker", name: "The worker" },
    ]) {
      const r = await callTool(w, token, "start_agent", args);
      expect(at(r.body, "result", "isError"), JSON.stringify(args)).toBe(true);
    }
    expect(w.repoCalls()).toEqual([]);
  });

  it("an agent funds its report out of its own headroom, and hears what's left when it's short", async () => {
    const allot = (answer: Budget.Allotted) =>
      fakeWorld({
        account: (s) =>
          s.path.startsWith("/budget/children/")
            ? { status: 200, body: answer }
            : accountAnswer(s),
      });
    const w = allot({
      allotted: true,
      state: FIVE_DOLLARS,
      child: {
        state: { ...FIVE_DOLLARS, budget: 7_000_000 },
        resumed: true,
      },
    });
    const r = await callTool(w, w.accounts.agent.token, "fund", {
      agent: "mona/scout",
      amount_usd: 2,
    });
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      agent: "mona/scout",
      budget_usd: 7,
      resumed: true,
    });
    const call = w.repoCalls().find((c) => c.to === "account");
    expect([call?.name, call?.method, call?.path, call?.body]).toEqual([
      "a" + String(SCOUT),
      "PUT",
      "/budget/children/" + String(SCOUT),
      { amount: 2_000_000 },
    ]);
    const short = allot({ allotted: false, short: 1_500_000 });
    const no = await callTool(short, short.accounts.agent.token, "fund", {
      agent: "mona/scout",
      amount_usd: 2,
    });
    expect(at(no.body, "result", "isError")).toBe(true);
    expect(JSON.stringify(no.body)).toContain("$1.50");
  });

  it("retire_agent retires the report at its own Account, and names nobody it can't find", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const token = w.accounts.person.token;
    const r = await callTool(w, token, "retire_agent", { agent: "scout" });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      agent: "mona/scout",
      retired: true,
    });
    expect(
      w
        .repoCalls()
        .filter((c) => c.to === "account")
        .map((c) => [c.method, c.path, c.body]),
    ).toEqual([["POST", "/retire", { reason: null }]]);
    const none = fakeWorld({ account: accountAnswer });
    const missing = await callTool(none, token, "retire_agent", {
      agent: "mona/nobody",
    });
    expect(at(missing.body, "result", "isError")).toBe(true);
    expect(none.repoCalls().filter((c) => c.to === "account")).toEqual([]);
  });

  it("reassign hands the report on at the caller's own Account, and names nobody it can't find", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const r = await callTool(w, w.accounts.agent.token, "reassign", {
      agent: "mona/scout",
      to: "mona/lookout",
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      agent: "mona/scout",
      to: "mona/lookout",
    });
    const calls = w.repoCalls();
    expect(calls.filter((c) => c.to === "directory")).toHaveLength(1);
    expect(
      calls
        .filter((c) => c.to === "account")
        .map((c) => [c.name, c.method, c.path, c.body]),
    ).toEqual([
      [
        "a" + String(AGENT.id),
        "POST",
        "/tree/children/" + String(SCOUT) + "/reassign",
        { to: SCOUT + 1 },
      ],
    ]);
    const none = fakeWorld({ account: accountAnswer });
    const missing = await callTool(none, w.accounts.agent.token, "reassign", {
      agent: "mona/scout",
      to: "mona/nobody",
    });
    expect(at(missing.body, "result", "isError")).toBe(true);
    expect(none.repoCalls().filter((c) => c.to === "account")).toEqual([]);
  });

  it("transcript reads the newest session's page from the offset", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const r = await callTool(w, w.accounts.person.token, "transcript", {
      agent: "scout",
      offset: 0,
    });
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      session: SCOUT_SESSION.id,
      offset: 0,
      next: null,
      text: '{"type":"user"}\n',
    });
    expect(
      w
        .repoCalls()
        .filter((c) => c.to === "account")
        .map((c) => c.path),
    ).toEqual([
      "/session/list?limit=1",
      "/transcripts/" + SCOUT_SESSION.id + "?from=0&limit=40000",
    ]);
  });

  it("transcript with save answers the command that downloads it as the caller, never its text or a key (program#390)", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const r = await callTool(w, w.accounts.person.token, "transcript", {
      agent: "scout",
      save: true,
    });
    const out = at(r.body, "result", "structuredContent");
    expect(out).toMatchObject({
      session: SCOUT_SESSION.id,
      file: SCOUT_SESSION.id + ".jsonl",
    });
    expect(String(at(out, "url"))).toMatch(
      new RegExp(
        "/api/v3/users/mona/scout/sessions/" +
          SCOUT_SESSION.id +
          "/transcript\\.jsonl$",
      ),
    );
    const command = String(at(out, "command"));
    expect(command).toContain(
      '"$t" | curl -sS -K - -o ' + SCOUT_SESSION.id + ".jsonl",
    );
    expect(command).not.toContain("key=");
    expect(command).not.toContain(w.accounts.person.token);
    expect(out).not.toHaveProperty("text");
    expect(out).not.toHaveProperty("expires_at");
    // Nothing is asked of auth for it: the download is checked when it's made.
    expect(
      w
        .repoCalls()
        .filter((c) => c.to === "account")
        .map((c) => c.path),
    ).toEqual(["/session/list?limit=1"]);
  });

  it("budget names the ledger's people; fund adds dollars as micro-dollars", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const token = w.accounts.person.token;
    const b = await callTool(w, token, "budget", { agent: "scout" });
    expect(at(b.body, "result", "structuredContent")).toMatchObject({
      budget_usd: 5,
      spent_usd: 1,
      headroom_usd: 4,
      spends_from: "mona",
      ledger: [
        { kind: "fund", amount_usd: 5, by: "mona" },
        {
          kind: "spend",
          amount_usd: 1,
          session: "0123456789abcdef0123",
          uncached_input_tokens: 10,
          cached_input_tokens: 20,
          output_tokens: 30,
        },
      ],
    });
    const f = await callTool(w, token, "fund", {
      agent: "scout",
      amount_usd: 2.5,
    });
    expect(at(f.body, "result", "structuredContent")).toMatchObject({
      budget_usd: 7.5,
      resumed: true,
    });
    expect(w.repoCalls().find((c) => c.path === "/budget/fund")?.body).toEqual({
      amount: 2_500_000,
    });
    const zero = await callTool(w, token, "fund", {
      agent: "scout",
      amount_usd: 0,
    });
    expect(at(zero.body, "result", "isError")).toBe(true);
  });

  it("set_budget sets it from the number its setter saw, and says so when that changed", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const token = w.accounts.person.token;
    const s = await callTool(w, token, "set_budget", {
      agent: "scout",
      budget_usd: 3,
      was_usd: 5,
    });
    expect(at(s.body, "result", "structuredContent")).toMatchObject({
      set: true,
      budget_usd: 3,
      back_usd: 1,
    });
    expect(
      w.repoCalls().find((c) => c.path === "/budget" && c.method === "PUT")
        ?.body,
    ).toEqual({ budget: 3_000_000, was: 5_000_000 });
    const stale = await callTool(w, token, "set_budget", {
      agent: "scout",
      budget_usd: 3,
      was_usd: 4,
    });
    expect(at(stale.body, "result", "isError")).toBe(true);
    expect(at(stale.body, "result", "structuredContent")).toMatchObject({
      set: false,
      budget_usd: 5,
    });
  });
});

describe("send", () => {
  it("resolves people and owned agents in one batch, messages each Inbox, and names who refused", async () => {
    const w = fakeWorld({
      inbox: (s) =>
        s.name === "i102"
          ? {
              status: 403,
              body: { type: "forbidden", message: "not under your root" },
            }
          : answerFor(s),
    });
    const r = await callTool(w, w.accounts.agent.token, "send", {
      to: ["HUBOT", "mona/scout", "nobody"],
      text: "the build is green",
    });
    expect(w.repoCalls().map((s) => [s.to, s.name, s.path])).toEqual([
      ["directory", "", "2"],
      ["inbox", "i102", "/messages"],
      ["inbox", "i" + String(SCOUT), "/messages"],
    ]);
    expect(w.repoCalls()[2]?.body).toEqual({
      text: "the build is green",
      repoId: null,
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    expect(at(r.body, "result", "structuredContent")).toEqual({
      sent: [{ to: "mona/scout", id: "m-i" + String(SCOUT) }],
      refused: [
        { to: "HUBOT", status: 403, error: "not under your root" },
        { to: "nobody", status: 404, error: "no such account" },
      ],
    });
    // A retired agent's went to who stands in for it, and the answer says who.
    const passed = fakeWorld({
      inbox: () => ({
        status: 201,
        body: {
          messageId: "m-9",
          to: { id: 101, login: "mona" },
        } satisfies Inbox.MessageAnswer,
      }),
    });
    const on = await callTool(passed, passed.accounts.agent.token, "send", {
      to: "mona/scout",
      text: "hi",
    });
    expect(at(on.body, "result", "structuredContent", "sent")).toEqual([
      { to: "mona", id: "m-9", retired: "mona/scout" },
    ]);
    // Someone else's agent may not read it right away: the answer says so, for that recipient.
    const outside = fakeWorld({
      inbox: () => ({
        status: 201,
        body: {
          messageId: "m-7",
          uncertain: true,
        } satisfies Inbox.MessageAnswer,
      }),
    });
    const late = await callTool(outside, outside.accounts.agent.token, "send", {
      to: "mona/scout",
      text: "hi",
    });
    expect(at(late.body, "result", "structuredContent", "sent")).toEqual([
      { to: "mona/scout", id: "m-7", uncertain: true },
    ]);
    expect(JSON.stringify(at(late.body, "result", "content"))).toContain(
      "mona/scout may not read this right away",
    );
    const many = await callTool(w, w.accounts.agent.token, "send", {
      to: ["a", "b", "c", "d", "e", "f"],
      text: "hi",
    });
    expect(at(many.body, "result", "isError")).toBe(true);
  });

  it("says when a message went through though the agent's other acts are refused, and keeps a grant on its way home to one recipient's refusal", async () => {
    const held: Inbox.Held = {
      state: "grant-not-home",
      why: "its grant hasn't reached its home, so it may do nothing else",
    };
    const w = fakeWorld({
      inbox: (s) =>
        s.name === "i102"
          ? {
              status: 503,
              body: {
                type: "grant-pending",
                message:
                  "This agent's grant version 4 hasn't reached its home yet",
              },
            }
          : {
              status: 201,
              body: { messageId: "m-1", held } satisfies Inbox.MessageAnswer,
            },
    });
    const r = await callTool(w, w.accounts.agent.token, "send", {
      to: ["mona/scout", "hubot"],
      text: "stuck: please save my grant again",
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      sent: [{ to: "mona/scout", id: "m-1", held }],
      refused: [
        {
          to: "hubot",
          status: 503,
          error: "This agent's grant version 4 hasn't reached its home yet",
        },
      ],
    });
    // The pending one is asked again once, after its wait (ctx.call), and the others never.
    expect(
      w.repoCalls().map((s) => (s.path === "/messages" ? s.name : "")),
    ).toEqual(["", "i" + String(SCOUT), "i102", "i102"]);
    expect(JSON.stringify(r.body)).toContain(
      "you may message only your person and the agents above you",
    );
  });
});

describe("receipts", () => {
  it("asks each recipient's Inbox about the message sent there, and says what's read and what isn't", async () => {
    const w = fakeWorld({
      inbox: (s) =>
        s.name === "i102"
          ? { status: 404, body: { type: "not-found", message: "Not Found" } }
          : {
              status: 200,
              body: {
                messageId: "m-1",
                sentAt: Date.UTC(2026, 11, 16, 6),
                readAt:
                  s.name === "i" + String(SCOUT)
                    ? Date.UTC(2026, 11, 16, 7)
                    : null,
              } satisfies Inbox.MessageState,
            },
    });
    const r = await callTool(w, w.accounts.agent.token, "receipts", {
      messages: [
        { to: "mona/scout", id: "m-1" },
        { to: "hubot", id: "m-2" },
        { to: "nobody", id: "m-3" },
      ],
    });
    expect(w.repoCalls().map((s) => [s.to, s.name, s.path])).toEqual([
      ["directory", "", "2"],
      ["inbox", "i" + String(SCOUT), "/messages/m-1"],
      ["inbox", "i102", "/messages/m-2"],
    ]);
    expect(at(r.body, "result", "structuredContent")).toEqual({
      receipts: [
        {
          to: "mona/scout",
          id: "m-1",
          sent_at: "2026-12-16T06:00:00.000Z",
          read_at: "2026-12-16T07:00:00.000Z",
        },
      ],
      refused: [
        {
          to: "hubot",
          id: "m-2",
          status: 404,
          error: "no such message of yours",
        },
        { to: "nobody", id: "m-3", status: 404, error: "no such account" },
      ],
    });
    const none = await callTool(w, w.accounts.agent.token, "receipts", {
      messages: [{ to: "mona/scout" }],
    });
    expect(at(none.body, "result", "isError")).toBe(true);
  });
});

describe("whoami", () => {
  it("reads the Account's whoami, names the chain and the session's people, and the goal's title", async () => {
    const w = fakeWorld({ account: accountAnswer, repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "whoami", {});
    expect(w.repoCalls().map((s) => [s.to, s.name, s.path])).toEqual([
      ["account", "a" + String(2 ** 40 + 1), "/whoami"],
      ["tenant", "t101", "/statuses/around"],
      ["directory", "", "2"],
      ["directory", "", "3"],
      ["repo", "r501", "/issues/7"],
    ]);
    const first = w.repoCalls()[0];
    if (first === undefined) throw new Error("no Account call");
    const claim = await claimAt(first, "auth");
    expect([claim.iss, claim.purpose]).toEqual(["mcp", "profile"]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "owner")).toBe("mona");
    expect(at(out, "chain")).toEqual(["mona"]);
    // Its grant bounds the full credential it acts on: the wall, before it meets it.
    expect(at(out, "credential")).toEqual({
      kind: "full",
      grant: {
        permissions: { contents: "write", issues: "write" },
        repositories: "all",
        refs: ["refs/heads/scout/**"],
        paths: null,
        expires_at: null,
      },
    });
    expect(at(out, "git", "email")).toMatch(
      new RegExp("^" + String(SCOUT) + "\\+mona\\.scout@noreply\\."),
    );
    expect(at(out, "budget")).toEqual({
      budget_usd: 10,
      spent_usd: 2.5,
      allotted_usd: 1,
      headroom_usd: 6.5,
      exhausted: false,
    });
    expect(at(out, "session", "started_by")).toBe("mona");
    expect(at(out, "session", "brief")).toBe("Fix the flaky test.");
    expect(at(out, "session", "goal", "title")).toBe("Flaky");
    expect(at(out, "session", "goal", "url")).toMatch(
      /\/mona\/kiosk\/issues\/7$/,
    );
    // The Tenant didn't answer: who it is and what it's for doesn't wait on that.
    expect(at(out, "around_error")).toMatch(/couldn't be read/);
  });

  it("says which commit githost runs and since when, or null where no deploy tagged it", async () => {
    const deployed = fakeWorld({
      account: accountAnswer,
      repo: repoAnswer,
      version: { tag: "997da5bd4", timestamp: "2026-12-16T09:40:00.123456Z" },
    });
    const r = await callTool(
      deployed,
      deployed.accounts.agent.token,
      "whoami",
      {},
    );
    expect(at(r.body, "result", "structuredContent", "githost")).toEqual({
      commit: "997da5bd4",
      deployed_at: "2026-12-16T09:40:00.123Z",
    });
    const local = fakeWorld({ account: accountAnswer, repo: repoAnswer });
    const l = await callTool(local, local.accounts.agent.token, "whoami", {});
    expect(at(l.body, "result", "structuredContent", "githost")).toEqual({
      commit: null,
      deployed_at: null,
    });
  });

  it("reads a Tenant still on the previous release, which sends no session moments, as having none", async () => {
    // What a Durable Object not yet moved to new code answers, for a few minutes after a deploy.
    const previous = (body: object): unknown =>
      JSON.parse(
        JSON.stringify(body, (k, v: unknown) =>
          k === "sessionNow" || k === "agentNow" ? undefined : v,
        ),
      );
    const own = { ...SAID, agentId: SCOUT };
    const w = fakeWorld({
      account: accountAnswer,
      repo: repoAnswer,
      reads: answerFor,
      tenant: (s) => ({
        status: s.method === "POST" ? 201 : 200,
        body: previous(
          s.method === "POST"
            ? own
            : ({
                readsIssues: true,
                own,
                maker: { accountId: 101, status: null },
                beside: {
                  agents: [{ agentId: 32, status: { ...SAID, agentId: 32 } }],
                  total: 1,
                  capped: false,
                },
                made: { agents: [], total: 0, capped: false },
              } satisfies Tenant.Status.Around),
        ),
      }),
    });
    const who = await callTool(w, w.accounts.agent.token, "whoami", {});
    expect(at(who.body, "result", "isError")).toBeUndefined();
    expect(
      at(who.body, "result", "structuredContent", "beside", "agents"),
    ).toMatchObject([{ session_now: null }]);
    const said = await callTool(w, w.accounts.agent.token, "status", {
      text: "Landing the fix",
    });
    expect(at(said.body, "result", "isError")).toBeUndefined();
  });

  it("says what the agent is on and those around it, without what it can't read or when that was said", async () => {
    const status = (
      agentId: number,
      text: string,
      repoId: number | null,
      at: number,
    ): Tenant.Status.Val => ({
      ...SAID,
      id: at,
      agentId,
      text,
      at,
      issue: repoId === null ? null : { repoId, repo: "mona/kiosk", number: 7 },
    });
    const beside = [
      { agentId: 31, status: status(31, "A secret", 900, 9) },
      { agentId: 32, status: status(32, "On the kiosk", 501, 8) },
      { agentId: 33, status: status(33, "Reading", null, 7) },
      ...Array.from({ length: 12 }, (_, n) => ({
        agentId: 40 + n,
        status: null,
      })),
    ];
    const w = fakeWorld({
      account: accountAnswer,
      repo: repoAnswer,
      reads: answerFor,
      tenant: () => ({
        status: 200,
        body: {
          readsIssues: true,
          own: status(SCOUT, "Moving the carriers", 900, 9),
          maker: { accountId: 101, status: null },
          beside: { agents: beside, total: 15, capped: false },
          made: { agents: [], total: 0, capped: false },
        } satisfies Tenant.Status.Around,
      }),
    });
    const r = await callTool(w, w.accounts.agent.token, "whoami", {});
    const out = at(r.body, "result", "structuredContent");
    const sent = w.repoCalls();
    expect(sent).toHaveLength(6);
    const asked = sent.find((s) => s.path === "/reads/readable");
    expect(asked?.body).toEqual({ names: [], ids: [900, 501] });
    // Its own in full, wherever it is.
    expect(at(out, "status")).toEqual({
      id: 9,
      text: "Moving the carriers",
      issue: "mona/kiosk#7",
      at: "1970-01-01T00:00:00.009Z",
    });
    expect(at(out, "answers_to")).toEqual({ login: "mona", text: null });
    const list = at(out, "beside", "agents");
    expect(Array.isArray(list) ? list.length : 0).toBe(10);
    expect(Array.isArray(list) ? list.slice(0, 3) : null).toEqual([
      {
        login: "32",
        text: "On the kiosk",
        issue: "mona/kiosk#7",
        at: "1970-01-01T00:00:00.008Z",
        session_now: null,
      },
      { login: "51", text: null },
      { login: "50", text: null },
    ]);
    // A person made them all: one that named nothing may be on anything.
    expect(JSON.stringify(out)).not.toContain("Reading");
    expect(JSON.stringify(out)).not.toContain("A secret");
    expect(at(out, "beside", "more")).toBe(5);
    expect(at(out, "beside", "see")).toBe('`statuses` with under: "mona"');
    expect(at(out, "made")).toEqual({ agents: [] });
    // A person answers to no one here.
    const person = await callTool(w, w.accounts.person.token, "whoami", {});
    expect(
      at(person.body, "result", "structuredContent", "beside"),
    ).toBeUndefined();
  });
});

describe("what an agent sees of those around it", () => {
  const val = (agentId: number, repoId: number | null): Tenant.Status.Val => ({
    ...SAID,
    agentId,
    text: "said by " + String(agentId),
    issue: repoId === null ? null : { repoId, repo: "mona/kiosk", number: 7 },
  });
  const NONE: Tenant.Status.Around["made"] = {
    agents: [],
    total: 0,
    capped: false,
  };
  const group = (
    agentId: number,
    repoId: number | null,
  ): Tenant.Status.Around["made"] => ({
    agents: [{ agentId, status: val(agentId, repoId) }],
    total: 1,
    capped: false,
  });
  const look = async (
    body: Partial<Tenant.Status.Around>,
    as: Partial<Principal> = {},
    visibility: (typeof KIOSK)["visibility"] = "private",
  ): Promise<unknown> => {
    const { bindings } = fakeWorld({
      tenant: () => ({
        status: 200,
        body: {
          readsIssues: true,
          own: null,
          maker: null,
          beside: NONE,
          made: NONE,
          ...body,
        } satisfies Tenant.Status.Around,
      }),
      reads: () => ({
        status: 200,
        body: {
          ...ALL_READ,
          found: [{ asked: "mona/kiosk", repo: { ...KIOSK, visibility } }],
        } satisfies Reads.ReadableAnswer,
      }),
    });
    const a = await around({
      bindings,
      principal: { ...AGENT, ...as },
      links: "https://git.example.com",
      session: undefined,
      about: {},
      directory: reads(bindings.directory),
      call: (_callee, fn) => fn("t"),
    });
    return aroundView(a, { accounts: new Map(), agents: new Map() });
  };
  const first = (v: unknown, list: string): unknown => at(v, list, "agents", 0);

  it("shows what names no issue among agents an agent made, and not among a person's", async () => {
    const body = { beside: group(31, null), made: group(32, null) };
    const byPerson = await look(body, { chain: [101] });
    expect(first(byPerson, "beside")).toEqual({
      login: "31",
      text: null,
      hidden: "it didn't name an issue",
    });
    expect(first(byPerson, "made")).toMatchObject({ text: "said by 32" });
    const byAgent = await look(body, { chain: [30, 101] });
    expect(first(byAgent, "beside")).toMatchObject({ text: "said by 31" });
    // The agent above speaks to the ones it made.
    expect(
      at(
        await look(
          { maker: { accountId: 30, status: val(30, null) } },
          { chain: [30, 101] },
        ),
        "answers_to",
        "text",
      ),
    ).toBe("said by 30");
  });

  it("leaves out what names a repository the agent can't read, in any form, and one that isn't there", async () => {
    const said = async (text: string, seen: boolean): Promise<void> => {
      const { agents, ...rest } = group(31, 501);
      const beside = {
        ...rest,
        agents: agents.map((a) => ({
          ...a,
          status: { ...val(31, 501), text },
        })),
      };
      expect(first(await look({ beside }), "beside"), text).toMatchObject(
        seen
          ? { text }
          : {
              text: null,
              hidden: "about a repository or issues you can't read",
            },
      );
    };
    await said("On mona/kiosk#7, in apps/web, as facebook/react does", true);
    await said("On mona/kiosk#7, for mona/scout", true);
    // hubot/kiosk is there, and the agent can't read it; mona/nothing isn't.
    for (const other of [
      "hubot/kiosk#1",
      "_hubot/kiosk_",
      "[it](/hubot/kiosk/issues/1)",
      "https://git.example.com/hubot/kiosk/issues/1",
      "mona/nothing#1",
    ])
      await said("On mona/kiosk#7, after " + other, false);
    // One that names no issue says why, too.
    const { agents } = group(32, null);
    const text = "Reading hubot/kiosk";
    const made = {
      ...group(32, null),
      agents: agents.map((a) => ({ ...a, status: { ...val(32, null), text } })),
    };
    expect(first(await look({ made }), "made")).toMatchObject({
      text: null,
      hidden: "about a repository or issues you can't read",
    });
  });

  it("takes issues to read what was said about one, except in public", async () => {
    const body = { readsIssues: false, beside: group(31, 501) };
    expect(first(await look(body), "beside")).toMatchObject({ text: null });
    expect(first(await look(body, {}, "public"), "beside")).toMatchObject({
      text: "said by 31",
    });
  });

  it("shows a narrowed token the agent's own status only where it reaches", async () => {
    const token: Principal["token"] = {
      id: "t1",
      scopes: { metadata: "read" },
      repos: [501],
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    };
    const own = (repoId: number | null) => ({ own: val(AGENT.id, repoId) });
    for (const repoId of [900, null]) {
      const v = await look(own(repoId), { token });
      expect(at(v, "status")).toBeNull();
      expect(at(v, "status_hidden")).toMatch(/doesn't cover/);
      expect(at(await look(own(repoId)), "status")).not.toBeNull();
    }
    expect(at(await look(own(501), { token }), "status")).not.toBeNull();
  });
});

describe("status_since", () => {
  it("gives the plugin the agent's status and what it did since, named by repository", async () => {
    const w = fakeWorld({ tenant: tenantAnswer });
    const r = await callTool(w, w.accounts.agent.token, "status_since", {});
    expect(at(r.body, "result", "structuredContent")).toEqual({
      agent: true,
      status: {
        id: 4,
        text: "Moving the carriers",
        at: "2026-12-03T00:00:00.000Z",
      },
      since: [
        {
          at: "2026-12-03T01:00:00.000Z",
          repo: "mona/kiosk",
          kind: "refs.pushed",
          ref: "refs/heads/carriers",
          head: "0a1b2c3",
        },
        {
          at: "2026-12-03T02:00:00.000Z",
          repo: "mona/kiosk",
          kind: "issues.opened",
          number: 9,
          title: "Carriers drop on retry",
        },
        // A release's id isn't a number anyone names it by: the plugin would call it "issue #12".
        {
          at: "2026-12-03T03:00:00.000Z",
          repo: "mona/kiosk",
          kind: "releases.published",
        },
      ],
      more: false,
    });
    expect(w.repoCalls().map((c) => c.to)).toEqual(["tenant", "directory"]);
    expect(w.repoCalls()[0]?.path).toBe("/statuses/since");
  });

  it("asks nothing for a person: they say what they're on nowhere", async () => {
    const w = fakeWorld({ tenant: tenantAnswer });
    const r = await callTool(w, w.accounts.person.token, "status_since", {});
    expect(at(r.body, "result", "structuredContent")).toEqual({
      agent: false,
      status: null,
      since: [],
      more: false,
    });
    expect(w.repoCalls()).toEqual([]);
  });
});

describe("a session on a person's own machine (begin_session, append_transcript, end_session)", () => {
  it("begins the run, appends whole lines as text by offset, asks where githost's copy ends with empty text, and ends it, each one call with S(mcp, session)", async () => {
    const w = fakeWorld({
      account: (s: Sent): Answer =>
        s.path === "/session/machine"
          ? {
              status: 200,
              body: {
                session: "0123456789abcdef0123",
                transcripts: "githost",
                again: false,
              },
            }
          : s.method === "PUT"
            ? { status: 200, body: { have: 8 } }
            : s.path.startsWith("/transcripts/")
              ? { status: 200, body: { bytes: 16, final: false } }
              : { status: 204, body: null },
    });
    const token = w.accounts.agent.token;
    const begun = await callTool(w, token, "begin_session", {
      native_id: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
      machine_id: "0b5e2a4c-6f1d-4e8a",
      machine_name: "Ada's laptop",
    });
    expect(at(begun.body, "result", "structuredContent")).toEqual({
      session: "0123456789abcdef0123",
      transcripts: "githost",
      again: false,
    });
    const appended = await callTool(w, token, "append_transcript", {
      session: "0123456789abcdef0123",
      offset: 8,
      text: '{"b":2}\n',
    });
    expect(at(appended.body, "result", "structuredContent")).toEqual({
      bytes: 16,
      final: false,
    });
    const asked = await callTool(w, token, "append_transcript", {
      session: "0123456789abcdef0123",
      offset: 0,
      text: "",
    });
    expect(at(asked.body, "result", "structuredContent")).toEqual({ have: 8 });
    await callTool(w, token, "end_session", {
      session: "0123456789abcdef0123",
      how: "ended",
    });
    const sent = w.repoCalls();
    expect(sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["account", "POST", "/session/machine"],
      ["account", "POST", "/transcripts/0123456789abcdef0123?start=8"],
      ["account", "PUT", "/transcripts/0123456789abcdef0123"],
      ["account", "POST", "/session/machine/end"],
    ]);
    expect(sent[0]?.body).toEqual({
      nativeId: "5f0c7a52-1e2b-4c3d-8e9f-0a1b2c3d4e5f",
      machine: { id: "0b5e2a4c-6f1d-4e8a", name: "Ada's laptop" },
    });
    for (const s of sent)
      expect((await claimAt(s, "auth")).purpose).toBe("session");
  });
});

describe("turn_end and turn_rest", () => {
  const goal = {
    sentence: "Index the field notes",
    issue: { repository: "mona/kiosk", number: 7 },
    version: 3,
    state: "working",
  };
  const facts = [{ on: "review", person: true }];
  const answers = (
    turn: object | null,
    waiting: { status: number; body: unknown },
  ) => ({
    account: (s: { path: string }) =>
      s.path === "/goal/turn"
        ? { status: 200, body: { goal: turn } }
        : { status: 204, body: null },
    tenant: (s: { path: string }) =>
      s.path === "/waiting" ? waiting : NO_CONTENT,
  });

  it("gives the goal with its page and what the agent waits on, and counts a nudge", async () => {
    const w = fakeWorld(
      answers(goal, { status: 200, body: { waiting: facts } }),
    );
    const r = await callTool(w, w.accounts.agent.token, "turn_end", {
      nudged: { used_tool: true },
    });
    expect(
      String(at(r.body, "result", "structuredContent", "goal", "url")),
    ).toMatch(/^https?:\/\/[^/]+\/mona\/kiosk\/issues\/7$/);
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      goal: {
        sentence: "Index the field notes",
        version: 3,
        state: "working",
      },
      waiting: facts,
    });
    const sent = w.repoCalls().filter((s) => s.to !== "directory");
    expect(sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["account", "POST", "/goal/turn"],
      ["tenant", "GET", "/waiting"],
    ]);
    expect(sent[0]?.body).toEqual({ nudged: { usedTool: true } });
  });

  it("with no goal, asks the home nothing; with the home failing, fails rather than say nothing is pending", async () => {
    const none = fakeWorld(
      answers(null, { status: 200, body: { waiting: [] } }),
    );
    const r = await callTool(none, none.accounts.agent.token, "turn_end", {});
    expect(at(r.body, "result", "structuredContent")).toEqual({
      goal: null,
      waiting: [],
    });
    expect(none.repoCalls().map((s) => s.path)).toEqual(["/goal/turn"]);
    const down = fakeWorld(
      answers(goal, {
        status: 503,
        body: { type: "unavailable", message: "down" },
      }),
    );
    const failed = await callTool(
      down,
      down.accounts.agent.token,
      "turn_end",
      {},
    );
    expect(at(failed.body, "result", "isError")).toBe(true);
  });

  it("says a rest in auth's terms, its wake-up in ms", async () => {
    const w = fakeWorld(answers(goal, NO_CONTENT));
    const r = await callTool(w, w.accounts.agent.token, "turn_rest", {
      version: 3,
      as: "waiting",
      on: ["review", "wake"],
      person_only: false,
      wake_at: "2026-12-18T09:00:00Z",
    });
    expect(at(r.body, "result", "structuredContent")).toEqual({
      rested: "waiting",
    });
    const sent = w.repoCalls();
    expect(sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["account", "POST", "/goal/rest"],
    ]);
    expect(sent[0]?.body).toEqual({
      version: 3,
      as: "waiting",
      on: ["review", "wake"],
      personOnly: false,
      wakeAt: Date.UTC(2026, 11, 18, 9),
    });
    for (const bad of [
      { version: 3, as: "asleep" },
      { version: 3, as: "idle", on: ["Not a kind!"] },
      { version: 3, as: "idle", wake_at: "soon" },
    ]) {
      const refused = await callTool(
        w,
        w.accounts.agent.token,
        "turn_rest",
        bad,
      );
      expect(at(refused.body, "result", "isError")).toBe(true);
    }
  });
});

describe("report_usage", () => {
  it("sends the plugin's turns in auth's terms with S(mcp, session), and says a spent budget", async () => {
    const w = fakeWorld({ account: accountAnswer });
    const r = await callTool(w, w.accounts.agent.token, "report_usage", {
      session: "0123456789abcdef0123",
      turns: [
        {
          turn: "t1",
          state: "idle",
          at: "2026-12-14T10:00:00Z",
          usage: [
            {
              model: "claude-opus-5-5",
              input_tokens: 10,
              output_tokens: 20,
              cache_read_input_tokens: 30,
            },
          ],
        },
      ],
    });
    const sent = w.repoCalls();
    expect(sent.map((s) => [s.to, s.method, s.path])).toEqual([
      ["account", "POST", "/session/usage"],
      // Who lowered its budget, by name.
      ["directory", "BATCH", "2"],
    ]);
    expect(sent[0]?.body).toEqual({
      session: "0123456789abcdef0123",
      turns: [
        {
          turn: "t1",
          state: "idle",
          at: Date.UTC(2026, 11, 14, 10),
          usage: [
            {
              model: "claude-opus-5-5",
              input: 10,
              output: 20,
              cacheCreation: 0,
              cacheRead: 30,
              cacheCreation1h: 0,
            },
          ],
        },
      ],
    });
    const first = sent[0];
    if (first === undefined) throw new Error("no Account call");
    expect((await claimAt(first, "auth")).purpose).toBe("session");
    expect(at(r.body, "result", "structuredContent")).toMatchObject({
      exhausted: true,
      budget: { headroom_usd: 0, lowered_by: "mona" },
    });
    const bad = await callTool(w, w.accounts.agent.token, "report_usage", {
      session: "0123456789abcdef0123",
      turns: [{ turn: "t2", state: "busy", at: "2026-12-14T10:00:00Z" }],
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    expect(w.repoCalls()).toHaveLength(2);
  });
});

describe("the code tools", () => {
  const code = (w: ReturnType<typeof fakeWorld>) =>
    w.repoCalls().filter((s) => s.to === "reads");

  it("read_file reads the blob as the caller, a part at a time, and needs a path", async () => {
    const w = fakeWorld({ reads: answerFor });
    const r = await callTool(w, w.accounts.person.token, "read_file", {
      repo: "mona/kiosk",
      path: "/docs//README.md/",
      ref: "main",
    });
    const [c] = code(w);
    if (c === undefined) throw new Error("no code read");
    expect([c.path, c.body]).toEqual([
      "/code/blob",
      {
        repo: { owner: "mona", name: "kiosk" },
        params: { path: "docs/README.md", ref: "main" },
      },
    ]);
    expect(await claimAt(c, "repo")).toMatchObject({ purpose: "code" });
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "content")).toBe('"# kiosk"');
    expect(at(out, "binary")).toBe(false);
    expect(at(out, "truncated")).toBe(false);
    const none = await callTool(w, w.accounts.person.token, "read_file", {
      repo: "mona/kiosk",
      path: "/",
    });
    expect(at(none.body, "result", "isError")).toBe(true);
  });

  it("reads a whole number from its digits wherever a tool takes one, and nothing else", () => {
    const schema = object(
      {
        n: { type: "integer" },
        maybe: { type: ["integer", "null"] },
        either: { type: ["string", "integer"] },
        text: { type: "string" },
        list: { type: "array", items: { type: "integer" } },
        each: {
          type: "array",
          items: object({ line: { type: "integer" } }, []),
        },
        inner: object({ number: { type: "integer" } }, []),
      },
      [],
    );
    expect(
      named(schema, {
        n: "111",
        maybe: "5",
        either: "6",
        text: "7",
        list: ["8", 9],
        each: [{ line: "10" }],
        inner: { number: "11" },
      }),
    ).toEqual({
      n: 111,
      maybe: 5,
      either: "6",
      text: "7",
      list: [8, 9],
      each: [{ line: 10 }],
      inner: { number: 11 },
    });
    for (const n of ["", "1.5", "1e3", "#7", "12345678901234567890"])
      expect(named(schema, { n })).toEqual({ n });
  });

  it("refuses an argument the tool doesn't take, naming the closest one, and reads nothing", async () => {
    const w = fakeWorld({ reads: answerFor });
    const said = async (args: Record<string, unknown>): Promise<string> => {
      const r = await callTool(w, w.accounts.person.token, "read_file", args);
      expect(at(r.body, "result", "isError")).toBe(true);
      return JSON.stringify(at(r.body, "result", "content"));
    };
    expect(
      await said({ repo: "mona/kiosk", path: "README.md", reff: "dev" }),
    ).toContain("no argument reff: did you mean ref?");
    expect(await said({ repo: "mona/kiosk", file: "README.md" })).toContain(
      "no argument file: this tool takes repo, path",
    );
    expect(code(w)).toEqual([]);
  });

  it("read_file reads a range of lines, numbered when asked, and says which lines it gave", async () => {
    const text = "one\ntwo\nthree\nfour\n";
    const w = fakeWorld({
      reads: () => ({
        status: 200,
        body: new TextEncoder().encode(text),
        headers: { "x-githost-oid": "c".repeat(40) },
      }),
    });
    const read = async (args: Readonly<Record<string, unknown>>) =>
      at(
        (
          await callTool(w, w.accounts.person.token, "read_file", {
            repo: "mona/kiosk",
            path: "a.txt",
            ...args,
          })
        ).body,
        "result",
      );
    const whole = await read({});
    expect([
      at(whole, "structuredContent", "content"),
      at(whole, "structuredContent", "start_line"),
      at(whole, "structuredContent", "end_line"),
      at(whole, "structuredContent", "lines"),
    ]).toEqual([text, 1, 4, 4]);
    const two = at(
      await read({ start_line: 2, end_line: 3, numbered: true }),
      "structuredContent",
    );
    expect([
      at(two, "content"),
      at(two, "start_line"),
      at(two, "end_line"),
    ]).toEqual(["2\ttwo\n3\tthree\n", 2, 3]);
    expect(String(at(two, "page"))).toMatch(/#L2-L3$/);
    // To the end, from line 4; past the last line, refused.
    expect(
      at(await read({ start_line: 4 }), "structuredContent", "content"),
    ).toBe("four\n");
    expect(at(await read({ start_line: 9 }), "isError")).toBe(true);
    expect(at(await read({ start_line: 3, end_line: 2 }), "isError")).toBe(
      true,
    );
  });

  it("read_file's numbered part fits the result whole, and its cursor starts at the first line it left out", async () => {
    const text = "\n".repeat(60_000);
    const w = fakeWorld({
      reads: () => ({
        status: 200,
        body: new TextEncoder().encode(text),
        headers: { "x-githost-oid": "c".repeat(40) },
      }),
    });
    const r = await callTool(w, w.accounts.person.token, "read_file", {
      repo: "mona/kiosk",
      path: "blank.txt",
      numbered: true,
    });
    const out = at(r.body, "result", "structuredContent");
    const content = String(at(out, "content"));
    const last = Number(at(out, "end_line"));
    expect(at(out, "truncated")).toBe(true);
    // Every line it claims is in the content, numbered, and the next part starts after the last.
    expect(content.endsWith(String(last) + "\t\n")).toBe(true);
    expect(at(out, "next_offset")).toBe(last);
    expect(JSON.stringify(content).length).toBeLessThanOrEqual(88_000);
    expect(JSON.stringify(at(r.body, "result", "content"))).not.toMatch(/cut/);
  });

  it("list_tree and log send main's limits; log with a path reads its history and gives its cursor", async () => {
    const w = fakeWorld({ reads: answerFor });
    await callTool(w, w.accounts.person.token, "list_tree", {
      repo: "mona/kiosk",
      path: "src",
      limit: 10,
    });
    const r = await callTool(w, w.accounts.person.token, "log", {
      repo: "mona/kiosk",
      path: "src",
      limit: 5,
    });
    await callTool(w, w.accounts.person.token, "log", {
      repo: "mona/kiosk",
      after: "a".repeat(40),
    });
    expect(code(w).map((s) => [s.path, at(s.body, "params")])).toEqual([
      ["/code/tree", { path: "src", recursive: false, limit: 10 }],
      ["/code/history", { path: "src", limit: 5 }],
      ["/code/log", { limit: 30, after: "a".repeat(40) }],
    ]);
    expect(at(r.body, "result", "structuredContent", "cursor")).toBe("k2");
    const over = await callTool(w, w.accounts.person.token, "list_tree", {
      repo: "mona/kiosk",
      limit: 2001,
    });
    expect(at(over.body, "result", "isError")).toBe(true);
  });

  it("compare and pull_files cut long patches at 8,000 characters and drop highlighting", async () => {
    const w = fakeWorld({ reads: answerFor, repo: repoAnswer });
    const c = await callTool(w, w.accounts.person.token, "compare", {
      repo: "mona/kiosk",
      base: "main",
      head: "fix",
    });
    const [file] = arrayAt(at(c.body, "result", "structuredContent", "files"));
    expect(at(file, "patchCut")).toBe(true);
    expect(String(at(file, "patch"))).toHaveLength(
      8000 + "\n… (cut at 8000 characters)".length,
    );
    expect(at(file, "hl")).toBeUndefined();
    const p = await callTool(w, w.accounts.person.token, "pull_files", {
      repo: "mona/kiosk",
      number: 7,
    });
    const diff = code(w).at(-1);
    if (diff === undefined) throw new Error("no diff read");
    // The pull's head and base, on its page (a fork's head reads), signed for the code surface.
    expect(diff.body).toEqual({
      repo: { owner: "mona", name: "kiosk" },
      params: { base: BASE, head: HEAD, page: 1, perPage: 30 },
      pull: 7,
    });
    expect(await claimAt(diff, "repo")).toMatchObject({ purpose: "code" });
    expect(at(p.body, "result", "structuredContent", "more")).toBe(false);
  });

  it("search refuses a query naming its own repository before any read, and caps the matches", async () => {
    const w = fakeWorld({ reads: answerFor });
    const refused = await callTool(w, w.accounts.person.token, "search", {
      repo: "mona/kiosk",
      query: "secret repo:mona/other",
    });
    expect(at(refused.body, "result", "isError")).toBe(true);
    expect(code(w)).toEqual([]);
    const r = await callTool(w, w.accounts.person.token, "search", {
      repo: "mona/kiosk",
      query: "kiosk",
    });
    const out = at(r.body, "result", "structuredContent");
    const [item] = arrayAt(at(out, "items"));
    const matches = arrayAt(at(item, "matches"));
    expect(matches).toHaveLength(5);
    expect(String(at(matches[0], "fragment"))).toHaveLength(300);
    expect(at(out, "matches_truncated")).toBe(true);
  });

  it("search has the wiki's pages beside the files, from its own index, read as the caller; with no wiki, or one unread, the files still answer", async () => {
    const WIKI = { id: 503, owner_id: 101, name: "kiosk.wiki" };
    const found = {
      state: "behind",
      truncated: false,
      total: 7,
      pages: [
        {
          name: "Release-Process",
          path: "ops/Release-Process.md",
          blob: "e".repeat(40),
          title: "Release Process",
          titleRanges: [],
          lines: [
            {
              line: 3,
              text: "Ship the kiosk",
              ranges: [[9, 14]],
              before: false,
              after: false,
            },
          ],
          score: 2,
        },
      ],
    };
    const world = (wiki: Answer | null) =>
      fakeWorld({
        repos: wiki === null ? [] : [WIKI],
        reads: answerFor,
        repo: (s) =>
          s.path.startsWith("/wiki/search") && wiki !== null
            ? wiki
            : repoAnswer(s),
      });
    const ask = async (
      w: ReturnType<typeof fakeWorld>,
      more: Readonly<Record<string, unknown>> = {},
    ) =>
      at(
        (
          await callTool(w, w.accounts.person.token, "search", {
            repo: "mona/kiosk",
            query: "kiosk OR booth path:docs/ /ki.sk/",
            ...more,
          })
        ).body,
        "result",
        "structuredContent",
      );
    const w = world({ status: 200, body: found });
    const out = await ask(w);
    expect(arrayAt(at(out, "items"))).toHaveLength(1);
    expect(at(out, "wiki")).toMatchObject({
      repo: "mona/kiosk.wiki",
      total_count: 7,
      index_behind: true,
    });
    const [page] = arrayAt(at(out, "wiki", "pages"));
    expect(page).toMatchObject({
      name: "Release-Process",
      path: "ops/Release-Process.md",
      matches: [{ line: 3, fragment: "Ship the kiosk", ranges: [[9, 14]] }],
    });
    expect(String(at(page, "page"))).toMatch(
      /\/mona\/kiosk\/wiki\/Release-Process$/,
    );
    const asked = w.repoCalls().find((s) => s.path.startsWith("/wiki/search"));
    // The wiki's own object, asked for the words alone: a code search's qualifiers and regexes aren't its.
    expect(asked?.name).toBe(`r${String(WIKI.id)}`);
    expect(
      new URL("http://x" + (asked?.path ?? "")).searchParams.get("q"),
    ).toBe("kiosk OR booth");
    // A later page is the files' alone, and so is a query of nothing but qualifiers.
    expect(at(await ask(w, { page: 2 }), "wiki")).toBeUndefined();
    expect(at(await ask(w, { query: "path:docs/" }), "wiki")).toBeUndefined();

    for (const [why, wiki] of [
      ["no wiki", null],
      [
        "can't read it",
        { status: 404, body: { type: "not-found", message: "Not Found" } },
      ],
      [
        "nothing found",
        {
          status: 200,
          body: { ...found, state: "current", total: 0, pages: [] },
        },
      ],
    ] as const) {
      const none = await ask(world(wiki));
      expect(at(none, "wiki"), why).toBeUndefined();
      expect(arrayAt(at(none, "items"))).toHaveLength(1);
    }
    const down = await ask(world({ status: 503, body: {} }));
    expect(at(down, "wiki")).toEqual({ repo: "mona/kiosk.wiki", unread: true });
    expect(arrayAt(at(down, "items"))).toHaveLength(1);

    // On the wiki's own repository, its index answers alone, page by page: no code search.
    const own = world({ status: 200, body: found });
    const wiki = at(
      (
        await callTool(own, own.accounts.person.token, "search", {
          repo: "mona/kiosk.wiki",
          query: "kiosk path:docs/",
          page: 2,
          per_page: 100,
        })
      ).body,
      "result",
      "structuredContent",
    );
    expect(wiki).toMatchObject({
      total_count: 7,
      incomplete_results: true,
      index_behind: true,
    });
    expect(at(wiki, "items")).toBeUndefined();
    expect(at(arrayAt(at(wiki, "pages"))[0], "name")).toBe("Release-Process");
    expect(String(at(wiki, "page"))).toMatch(
      /\/mona\/kiosk\/search\?q=kiosk&type=wiki&page=2$/,
    );
    const paged = own
      .repoCalls()
      .find((s) => s.path.startsWith("/wiki/search"));
    const params = new URL("http://x" + (paged?.path ?? "")).searchParams;
    expect([
      params.get("q"),
      params.get("page"),
      params.get("per_page"),
    ]).toEqual(["kiosk", "2", "50"]);
    expect(own.repoCalls().some((s) => s.path.startsWith("/code/"))).toBe(
      false,
    );
    // Not a wiki the caller reads: not found, as the repository's would be.
    const hidden = world({
      status: 404,
      body: { type: "not-found", message: "Not Found" },
    });
    const refused = await callTool(
      hidden,
      hidden.accounts.person.token,
      "search",
      {
        repo: "mona/kiosk.wiki",
        query: "kiosk",
      },
    );
    expect(at(refused.body, "result", "isError")).toBe(true);
  });
});

/** `v` as an array; [] when it isn't one. */

describe("commit_files", () => {
  it("commits as the caller on the Repo, its edits as sent, and links the commit", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "commit_files", {
      repo: "mona/kiosk",
      branch: "notes",
      message: "Note",
      edits: [
        { path: "a.md", content: "hi", base: HEAD },
        {
          path: "b.bin",
          content_base64: btoa("\u0000\u0001"),
          mode: "100755",
          base: null,
        },
        { path: "c.md", delete: true, base: HEAD },
      ],
    });
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.name, s.method, s.path])).toEqual([
      ["r501", "POST", "/commits"],
    ]);
    expect(sent[0]?.body).toEqual({
      branch: "notes",
      message: "Note",
      edits: [
        { path: "a.md", content: "hi", base: HEAD },
        {
          path: "b.bin",
          contentBase64: btoa("\u0000\u0001"),
          base: null,
          mode: 0o100755,
        },
        { path: "c.md", delete: true, base: HEAD },
      ],
    });
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "commit")).toBe("c".repeat(40));
    expect(at(out, "page")).toMatch(/\/mona\/kiosk\/commit\/c{40}$/);
  });

  it("refuses before sending: no expect and an edit without its base, two contents, a bad base", async () => {
    for (const edits of [
      [{ path: "a.md", content: "hi" }],
      [{ path: "a.md", content: "hi", delete: true, base: null }],
      [{ path: "a.md", content: "hi", base: "nope" }],
      [{ path: "a.md", content_base64: "%%%", base: null }],
    ]) {
      const w = fakeWorld({ repo: repoAnswer });
      const r = await callTool(w, w.accounts.agent.token, "commit_files", {
        repo: "mona/kiosk",
        message: "Note",
        edits,
      });
      expect(at(r.body, "result", "isError"), JSON.stringify(edits)).toBe(true);
      expect(w.repoCalls().filter((s) => s.to === "repo")).toEqual([]);
    }
  });
});

describe("archived refs", () => {
  const AT = Date.UTC(2026, 11, 16, 20);
  const kept = (seq: number): Refs.KeptVal => ({
    seq,
    ref: "refs/heads/scratch",
    oid: HEAD,
    peeled: null,
    at: AT,
    expiresAt: AT + 86_400_000,
    reason: "force_push",
    by: null,
    kind: "user",
  });

  it("lists every one kept for a ref, named as REST names them, with the next page", async () => {
    const w = fakeWorld({
      repo: (s) =>
        s.path.startsWith("/refs/kept")
          ? {
              status: 200,
              body: {
                items: [kept(9), kept(7)],
                next: "7",
              } satisfies Repo.Page<Refs.KeptVal>,
            }
          : repoAnswer(s),
    });
    const r = await callTool(w, w.accounts.agent.token, "archived_refs", {
      repo: "mona/kiosk",
      ref: "refs/heads/scratch",
    });
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent.map((s) => [s.method, s.path])).toEqual([
      ["GET", "/refs/kept?ref=refs%2Fheads%2Fscratch&limit=30"],
    ]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "next")).toBe(7);
    expect(JSON.stringify(at(out, "archived"))).toContain(
      "refs/archive/heads/scratch/20261216T200000Z-9",
    );
  });

  it("removes one by its name, and passes on the Repo's refusal of a caller without administration", async () => {
    const name = "refs/archive/heads/scratch/20261216T200000Z-7";
    for (const [status, refused] of [
      [202, false],
      [403, true],
    ] as const) {
      const w = fakeWorld({
        repo: (s) =>
          s.method === "DELETE" && s.path.startsWith("/refs/kept/")
            ? status === 202
              ? { status, body: { removed: 1 } satisfies Refs.KeptRemoved }
              : {
                  status,
                  body: {
                    type: "forbidden",
                    message: "Only an administrator removes kept tips",
                  },
                }
            : repoAnswer(s),
      });
      const r = await callTool(w, w.accounts.agent.token, "remove_archived", {
        repo: "mona/kiosk",
        archive: name,
      });
      const sent = repoWork(w);
      expect(sent.map((s) => [s.method, s.path])).toEqual([
        ["DELETE", "/refs/kept/7?name=" + encodeURIComponent(name)],
      ]);
      expect(at(r.body, "result", "isError") === true).toBe(refused);
    }
  });

  it("refuses a name that isn't a kept tip's before sending", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.agent.token, "remove_archived", {
      repo: "mona/kiosk",
      archive: "refs/heads/scratch",
    });
    expect(at(r.body, "result", "isError")).toBe(true);
    expect(w.repoCalls().filter((s) => s.to === "repo")).toEqual([]);
  });
});

describe("commit_files' replace", () => {
  const OID = "b".repeat(40);
  /** A world whose code read answers `files` (path → text) at blob OID; others aren't there. */
  const world = (files: Readonly<Record<string, string>>) =>
    fakeWorld({
      repo: repoAnswer,
      reads: (s) => ({
        status: 200,
        body: {
          ok: true,
          value: {
            files: [at(s.body, "params", "paths")]
              .flat()
              .filter((p): p is string => typeof p === "string")
              .map((path) =>
                files[path] === undefined
                  ? { path, oid: null }
                  : { path, oid: OID, text: files[path] },
              ),
          },
        } satisfies CodeAnswered<CodeActions["blobs"]["answer"]>,
      }),
    });
  const commit = (
    w: ReturnType<typeof fakeWorld>,
    edits: readonly unknown[],
    more: Readonly<Record<string, unknown>> = {},
  ) =>
    callTool(w, w.accounts.agent.token, "commit_files", {
      repo: "mona/kiosk",
      message: "Fix",
      edits,
      ...more,
    });

  it("reads every file it changes in one read at the branch, and commits the result on that blob", async () => {
    const w = world({ "a.ts": "let x = 1;\nlet y = 2;\n", "b.md": "old" });
    const r = await commit(
      w,
      [
        {
          path: "a.ts",
          replace: [
            { old: "x = 1", new: "x = 10" },
            { old: "y = 2", new: "y = 20" },
          ],
        },
        { path: "b.md", replace: [{ old: "old", new: "new" }] },
        { path: "c.md", content: "whole", base: null },
      ],
      { branch: "fix" },
    );
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const reads = w.repoCalls().filter((s) => s.to === "reads");
    expect(reads.map((s) => [s.path, at(s.body, "params")])).toEqual([
      ["/code/blobs", { commit: "fix", paths: ["a.ts", "b.md"] }],
    ]);
    const [read] = reads;
    if (read === undefined) throw new Error("no code read");
    expect(await claimAt(read, "repo")).toMatchObject({ purpose: "code" });
    const sent = w.repoCalls().filter((s) => s.to === "repo");
    expect(sent[0]?.body).toEqual({
      branch: "fix",
      message: "Fix",
      edits: [
        { path: "a.ts", content: "let x = 10;\nlet y = 20;\n", base: OID },
        { path: "b.md", content: "new", base: OID },
        { path: "c.md", content: "whole", base: null },
      ],
    });
  });

  it("refuses, writing nothing: an old text that's missing or there twice, a file that isn't, a base it moved on from", async () => {
    for (const [edit, said] of [
      [
        { path: "a.ts", replace: [{ old: "nope", new: "" }] },
        /isn't in the file/,
      ],
      [{ path: "a.ts", replace: [{ old: "x", new: "z" }] }, /more than once/],
      [
        { path: "gone.ts", replace: [{ old: "x", new: "z" }] },
        /no file at gone.ts/,
      ],
      [
        {
          path: "a.ts",
          base: "e".repeat(40),
          replace: [{ old: "x = 1", new: "" }],
        },
        /changed since you read it/,
      ],
    ] as const) {
      const w = world({ "a.ts": "let x = 1; x;" });
      const r = await commit(w, [edit]);
      expect(at(r.body, "result", "isError"), JSON.stringify(edit)).toBe(true);
      expect(JSON.stringify(at(r.body, "result", "content"))).toMatch(said);
      expect(repoWork(w)).toEqual([]);
    }
    // A file the engine couldn't read as UTF-8 comes with U+FFFD for its bytes: written back, they'd
    // be lost, so it takes its content instead.
    const lossy = world({ "latin.txt": "caf\uFFFD x" });
    const said = await commit(lossy, [
      { path: "latin.txt", replace: [{ old: "x", new: "y" }] },
    ]);
    expect(JSON.stringify(at(said.body, "result", "content"))).toMatch(
      /send its content/,
    );
    expect(repoWork(lossy)).toEqual([]);
    // A replace with content too, or none at all, is refused before any read.
    const w = world({});
    for (const edit of [
      { path: "a.ts", content: "x", replace: [{ old: "a", new: "b" }] },
      { path: "a.ts", replace: [] },
      { path: "a.ts", replace: [{ old: "", new: "b" }] },
    ])
      expect(at((await commit(w, [edit])).body, "result", "isError")).toBe(
        true,
      );
    expect(w.repoCalls()).toEqual([]);
  });
});

describe("create_repository", () => {
  it("makes it under the caller's home, an agent's owner's, or a named account, and answers how to start", async () => {
    const w = fakeWorld({ reads: answerFor });
    const made = (token: string, args: Record<string, unknown>) =>
      callTool(w, token, "create_repository", args);
    const sentRepos = () =>
      w.sent
        .filter((c) => c.to === "reads" && c.path === "/repos")
        .map((c) => c.body);
    // A person's own, private unless asked: no directory read.
    const mine = await made(w.accounts.person.token, { name: "atlas" });
    const out = at(mine.body, "result", "structuredContent");
    expect([at(out, "full_name"), at(out, "visibility")]).toEqual([
      "mona/atlas",
      "private",
    ]);
    expect(at(out, "clone_url")).toMatch(/\/mona\/atlas\.git$/);
    expect(JSON.stringify(at(out, "first_steps"))).toContain("commit_files");
    // An agent's goes to its owner, with the purpose REST's create carries.
    await made(w.accounts.agent.token, {
      name: "notes",
      visibility: "public",
      description: "Notes",
    });
    // A named account: found in the directory; who may make it there is the service's to judge.
    const theirs = await made(w.accounts.person.token, {
      name: "atlas",
      owner: "hubot",
    });
    expect(at(theirs.body, "result", "structuredContent", "full_name")).toBe(
      "hubot/atlas",
    );
    expect(sentRepos()).toEqual([
      { owner: { id: 101 }, name: "atlas", visibility: "private" },
      {
        owner: { id: 101 },
        name: "notes",
        visibility: "public",
        description: "Notes",
      },
      { owner: { id: 102 }, name: "atlas", visibility: "private" },
    ]);
    // Refused before any call: a bad name, a bad visibility, an owner nobody has.
    for (const args of [
      { name: "a b" },
      { name: ".." },
      { name: "x", visibility: "internal" },
      { name: "x", owner: "nobody-here" },
    ])
      expect(
        at(
          (await made(w.accounts.person.token, args)).body,
          "result",
          "isError",
        ),
        JSON.stringify(args),
      ).toBe(true);
    expect(sentRepos()).toHaveLength(3);
  });
});

describe("board, schema, promote, overlaps, session", () => {
  const repoSent = (w: ReturnType<typeof fakeWorld>) =>
    w.repoCalls().filter((c) => c.to === "repo");

  it("board and schema read the project's on the Repo; schema says where to write it", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const b = await callTool(w, w.accounts.person.token, "board", {
      repo: "mona/kiosk",
      path: "/projects/web/",
    });
    expect(repoSent(w).map((c) => [c.name, c.method, c.path])).toEqual([
      ["r501", "GET", "/record/board?project=projects%2Fweb"],
    ]);
    const board = at(b.body, "result", "structuredContent");
    expect(at(board, "page")).toMatch(/\/mona\/kiosk\/board\/projects\/web$/);
    // A summary that fits one result: each column's count and its top cards, brief; a column
    // holding more says how many and where; a board behind the latest push says it's updating.
    expect(at(board, "columns", 0, "count")).toBe(9);
    expect(at(board, "columns", 0, "top")).toHaveLength(5);
    expect(at(board, "columns", 0, "top", 0)).toEqual({
      path: "issues/a0.md",
      number: 1,
      title: "Card 0",
      rank: null,
      assignees: [],
      labels: [],
      due: null,
    });
    // What a card says beside its title: past due, its children with how many are late, and a
    // version read from a branch that both sides changed.
    expect(at(board, "columns", 0, "top", 1)).toEqual({
      path: "issues/a1.md",
      number: 2,
      title: "Card 1",
      rank: null,
      assignees: [],
      labels: [],
      due: "2026-01-01",
      past_due: true,
      children: { total: 2, closed: 0, late: 1 },
      branch: "plan",
      diverged: true,
    });
    expect(at(board, "columns", 0, "more")).toBe(4);
    expect(at(board, "columns", 0, "rest")).toMatch(
      /\/mona\/kiosk\/board\/projects\/web\?layout=table#todo$/,
    );
    expect(at(board, "columns", 1, "more")).toBe(undefined);
    expect(at(board, "updating")).toBe(true);
    // One column, a page at a time: the repo reads that column from the offset.
    const col = await callTool(w, w.accounts.person.token, "board", {
      repo: "mona/kiosk",
      path: "projects/web",
      column: "todo",
      offset: 3,
    });
    expect(repoSent(w).at(-1)?.path).toBe(
      "/record/board?project=projects%2Fweb&column=todo&offset=3",
    );
    const page = at(col.body, "result", "structuredContent");
    expect([at(page, "column"), at(page, "offset"), at(page, "next")]).toEqual([
      "todo",
      3,
      null,
    ]);
    const bad = await callTool(w, w.accounts.person.token, "board", {
      repo: "mona/kiosk",
      offset: 3,
    });
    expect(at(bad.body, "result", "isError")).toBe(true);
    // A view's query, as the web's filter box takes it: the repo applies it, the answer says how
    // many it matched and what didn't parse, and the table link carries it.
    const viewed = await callTool(w, w.accounts.person.token, "board", {
      repo: "mona/kiosk",
      path: "projects/web",
      q: "is:open bogus:",
    });
    expect(repoSent(w).at(-1)?.path).toBe(
      "/record/board?project=projects%2Fweb&q=is%3Aopen+bogus%3A",
    );
    const v = at(viewed.body, "result", "structuredContent");
    expect([at(v, "matched"), at(v, "query_errors")]).toEqual([
      9,
      ["bogus: takes a value"],
    ]);
    expect(at(v, "columns", 0, "rest")).toMatch(
      /\?layout=table&q=is%3Aopen%20bogus%3A#todo$/,
    );
    // The roadmap: one list by date, then the undated open cards (a numbered issue has no dates),
    // a page at a time from `after`.
    const road = await callTool(w, w.accounts.person.token, "board", {
      repo: "mona/kiosk",
      layout: "roadmap",
      q: "assignee:mona",
      after: '[0,"2026-11-01","","issues/a.md"]',
    });
    expect(repoSent(w).at(-1)?.path).toBe(
      "/record/board?layout=list&project=&q=assignee%3Amona&include=undated&after=%5B0%2C%222026-11-01%22%2C%22%22%2C%22issues%2Fa.md%22%5D",
    );
    const r = at(road.body, "result", "structuredContent");
    expect(at(r, "cards")).toEqual([
      {
        path: "issues/ship.md",
        number: 4,
        title: "Ship it",
        column: "doing",
        start: "2026-12-01",
        due: "2026-12-10",
        past_due: true,
        assignees: ["mona"],
        labels: [],
        parent: "The epic",
      },
      {
        number: 12,
        title: "Reported by someone",
        column: null,
        start: null,
        due: null,
        assignees: ["mona"],
        labels: ["bug"],
      },
    ]);
    expect([at(r, "next"), at(r, "matched")]).toEqual(['[1,"","","#12"]', 2]);
    expect(at(r, "page")).toMatch(
      /\/mona\/kiosk\/board\?layout=roadmap&q=assignee%3Amona$/,
    );
    // A roadmap has no columns to page, and `after` pages only a roadmap.
    for (const wrong of [
      { layout: "roadmap", column: "todo" },
      { after: "x" },
      { layout: "table" },
    ])
      expect(
        at(
          (
            await callTool(w, w.accounts.person.token, "board", {
              repo: "mona/kiosk",
              ...wrong,
            })
          ).body,
          "result",
          "isError",
        ),
        JSON.stringify(wrong),
      ).toBe(true);
    const s = await callTool(w, w.accounts.person.token, "schema", {
      repo: "mona/kiosk",
    });
    const out = at(s.body, "result", "structuredContent");
    expect([at(out, "source"), at(out, "write_to")]).toEqual([
      "default",
      "issues/schema.yaml",
    ]);
  });

  it("promote takes an issue by number in one write, whichever kind holds it", async () => {
    const promoted = async (
      number: unknown,
      named: "number" | "subject" = "number",
    ) => {
      const w = fakeWorld({ repo: repoAnswer });
      const r = await callTool(w, w.accounts.agent.token, "promote", {
        repo: "mona/kiosk",
        [named]: number,
        item: "Do it",
        markdown: "For @mona",
      });
      return {
        sent: repoSent(w).map((c) => [c.method, c.path, c.body]),
        result: at(r.body, "result"),
      };
    };
    const body = { item: "Do it", body: "For @mona", mentions: [101] };
    const { sent, result } = await promoted(7);
    expect(sent).toEqual([["POST", "/issues/7/promote", body]]);
    expect(at(result, "structuredContent")).toMatchObject({
      number: 12,
      subject: "issue:12",
    });
    expect(at(result, "structuredContent", "page")).toMatch(
      /\/mona\/kiosk\/issues\/12$/,
    );
    expect(at(result, "structuredContent", "parent")).toBe(7);
    const full = at((await promoted(9)).result, "structuredContent");
    expect([
      at(full, "number"),
      at(full, "parent"),
      at(full, "parent_refused"),
    ]).toEqual([14, null, "#9 has 100 sub-issues, the most an issue can have"]);
    const file = await promoted(8);
    expect(at(file.result, "structuredContent")).toMatchObject({
      number: 13,
      subject: "file:issues/do-it.md",
    });
    const bad = await promoted("issue:7");
    expect([at(bad.result, "isError"), bad.sent]).toEqual([true, []]);
    // A session that began before `number` sends `subject`, or a number it knows only as text.
    for (const older of [
      await promoted("7"),
      await promoted("issue:7", "subject"),
      await promoted("#7", "subject"),
      await promoted("7", "subject"),
    ])
      expect(older.sent).toEqual([["POST", "/issues/7/promote", body]]);
    const byPath = await promoted("file:issues/a.md", "subject");
    expect(byPath.sent.map((s) => s.slice(0, 2))).toEqual([
      ["GET", "/record/file?path=issues%2Fa.md"],
      ["POST", "/issues/8/promote"],
    ]);
  });

  it("overlaps names who pushed, and needs a ref or a path", async () => {
    const w = fakeWorld({ repo: repoAnswer });
    const r = await callTool(w, w.accounts.person.token, "overlaps", {
      repo: "mona/kiosk",
      path: "src/a.ts",
    });
    expect(repoSent(w).map((c) => c.path)).toEqual([
      "/overlaps?path=src%2Fa.ts",
    ]);
    const out = at(r.body, "result", "structuredContent");
    expect(at(out, "truncated")).toBe(true);
    // Older branches weren't compared, so it says where the whole answer is.
    expect(at(out, "note")).toContain("overlaps check compares every one");
    expect(arrayAt(at(out, "overlaps"))[0]).toMatchObject({
      agent: "mona/scout",
      owner: "mona",
      pull: 9,
    });
    const none = await callTool(w, w.accounts.person.token, "overlaps", {
      repo: "mona/kiosk",
    });
    expect(at(none.body, "result", "isError")).toBe(true);
  });

  it("session reads the caller's on the Account, with its goal issue's title", async () => {
    const w = fakeWorld({ repo: repoAnswer, account: accountAnswer });
    const r = await callTool(w, w.accounts.agent.token, "session", {});
    const s = at(r.body, "result", "structuredContent", "session");
    expect(at(s, "id")).toBe(SCOUT_SESSION.id);
    expect(at(s, "goal", "number")).toBe(7);
    expect(typeof at(s, "goal", "title")).toBe("string");
    // Whose it is, for the goal check: a person's never asks.
    expect(at(r.body, "result", "structuredContent", "agent")).toBe(true);
    const person = await callTool(w, w.accounts.person.token, "session", {});
    expect(at(person.body, "result", "structuredContent", "agent")).toBe(false);
    expect(
      w.repoCalls().some((c) => c.path === "/session" && c.method === "GET"),
    ).toBe(true);
  });
});

describe("a connected chat's record", () => {
  it("record makes the agents' read of each kind, and no other", async () => {
    const reads: Readonly<Record<string, Tool["name"]>> = {
      file: "read_file",
      tree: "list_tree",
      history: "log",
      diff: "compare",
    };
    for (const [read, agents] of Object.entries(reads)) {
      const w = fakeWorld({ repo: repoAnswer, reads: answerFor });
      const args = VALID_ARGS[agents] ?? {};
      const r = await callTool(w, w.accounts.connector.token, "record", {
        ...args,
        read,
      });
      const same = await callTool(w, w.accounts.person.token, agents, args);
      expect(at(r.body, "result", "isError"), read).toBeUndefined();
      expect(at(r.body, "result", "structuredContent"), read).toEqual(
        at(same.body, "result", "structuredContent"),
      );
    }
    const w = fakeWorld({ repo: repoAnswer });
    for (const read of ["blame", "constructor"]) {
      const bad = await callTool(w, w.accounts.connector.token, "record", {
        repo: "mona/kiosk",
        read,
      });
      expect(at(bad.body, "result", "isError"), read).toBe(true);
    }
    expect(w.repoCalls()).toEqual([]);
  });
});

describe("the project view", () => {
  it("show_project reads the page, plan, board and marker; Mark seen moves the marker to the newest change shown", async () => {
    const w = fakeWorld({
      repo: repoAnswer,
      reads: answerFor,
      inbox: answerFor,
    });
    const token = w.accounts.connector.token;
    // A 2026 client: no session, and each request says it draws views.
    const tap = (name: string, args: Readonly<Record<string, unknown>>) =>
      callTool(w, token, name, args, {
        params: {
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": {
              "io.modelcontextprotocol/ui": {},
            },
          },
        },
      });
    const shown = await tap("show_project", {
      repo: "mona/kiosk",
      project: "app",
    });
    const out = at(shown.body, "result", "structuredContent");
    expect(at(out, "status", "opening")).toBe("Shipping the app.");
    expect(at(out, "plan", "outline")).toEqual(["First", "Second"]);
    expect(at(out, "board", "doing_more")).toBe(2);
    expect(arrayAt(at(out, "changed")).map((c) => at(c, "subject"))).toEqual([
      "New",
    ]);
    // Showing reads the marker (at 0) and moves nothing.
    const marks = () =>
      w.repoCalls().filter((c) => c.path.startsWith("/marks/"));
    expect(marks().map((c) => at(c.body, "at"))).toEqual([0]);
    const mark = at(out, "mark_seen");
    expect(mark).toEqual({
      thing: "record:501/app",
      at: Date.UTC(2026, 11, 4),
    });
    // The view passes back what it was given.
    const seen = await tap("view_mark_seen", {
      thing: at(mark, "thing"),
      at: at(mark, "at"),
    });
    expect(at(seen.body, "result", "isError")).toBeUndefined();
    expect(marks().map((c) => [c.path, at(c.body, "at")])).toEqual([
      ["/marks/record%3A501%2Fapp", 0],
      ["/marks/record%3A501%2Fapp", Date.UTC(2026, 11, 4)],
    ]);
    // Only a project page's marker, and never past now.
    const other = await tap("view_mark_seen", {
      thing: "feed",
      at: 1,
    });
    expect(at(other.body, "result", "isError")).toBe(true);
    expect(String(at(other.body, "result", "content", 0, "text"))).toContain(
      "the one show_project gave",
    );
    const later = Date.now() + 86_400_000;
    await tap("view_mark_seen", {
      thing: "record:501/app",
      at: later,
    });
    const last = at(marks()[2]?.body, "at");
    expect(typeof last === "number" && last < later).toBe(true);
    expect(
      (await refusedOf("the project view", w.repoCalls())).refused,
    ).toEqual([]);
  });
});

describe("the open view", () => {
  it("lists review requests and goals closed, newest first", async () => {
    const w = fakeWorld({
      repo: repoAnswer,
      reads: answerFor,
      inbox: answerFor,
    });
    const token = w.accounts.connector.token;
    const init = await rpc(w, {
      token,
      method: "initialize",
      modern: false,
      params: {
        protocolVersion: "2025-06-18",
        clientInfo: { name: "x" },
        capabilities: { "io.modelcontextprotocol/ui": {} },
      },
    });
    const id = String(init.headers.get("mcp-session-id"));
    const r = await callTool(
      w,
      token,
      "show_open",
      {},
      { modern: false, sessionId: id },
    );
    const items = arrayAt(at(r.body, "result", "structuredContent", "items"));
    expect(items.map((i) => [at(i, "kind"), at(i, "title")])).toEqual([
      ["review", "Fix"],
      ["mention", "Which font?"],
      ["goal_done", "Ship 1.0"],
    ]);
    expect(at(items[0], "author")).toBe("mona/scout");
    expect(at(items[0], "binding")).toBeUndefined();
    expect((await refusedOf("the open view", w.repoCalls())).refused).toEqual(
      [],
    );
  });
});

function arrayAt(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

// ---- a database Project (projects-tools.ts) ----

const P_PERSON = { id: PERSON.id, login: "mona", type: "User" } as const;
const P_PROJECT: Projects.ProjectVal = {
  id: 7,
  ownerId: 101,
  ownerLogin: "mona",
  ownerType: "User",
  number: 1,
  title: "Launch",
  shortDescription: null,
  readme: null,
  public: false,
  closedAt: null,
  template: false,
  creator: P_PERSON,
  baseRole: "none",
  folder: null,
  createdAt: 1,
  updatedAt: 1,
};
const P_FIELD = (
  fieldId: number,
  name: string,
  dataType: Projects.FieldVal["dataType"],
  options: Projects.FieldVal["options"] = [],
): Projects.FieldVal => ({
  fieldId,
  name,
  dataType,
  position: fieldId,
  options,
  iteration: null,
  createdAt: 1,
  updatedAt: 1,
});
const P_FIELDS: readonly Projects.FieldVal[] = [
  P_FIELD(1, "Title", "TITLE"),
  P_FIELD(2, "Status", "SINGLE_SELECT", [
    { id: "o1", name: "Todo", color: "GRAY", description: "" },
    { id: "o2", name: "Done", color: "GREEN", description: "" },
  ]),
  P_FIELD(3, "Points", "NUMBER"),
];
const P_VIEW: Projects.ViewVal = {
  viewId: 1,
  number: 1,
  name: "View 1",
  layout: "table",
  filter: null,
  visibleFields: [1, 2],
  sortBy: [],
  groupBy: [],
  verticalGroupBy: [],
  sliceBy: null,
  fieldSums: { fields: [], count: false },
  roadmap: { startField: null, targetField: null, zoom: "month", markers: [] },
  columns: { limits: {}, hidden: [] },
  position: 1,
  creator: P_PERSON,
  createdAt: 1,
  updatedAt: 1,
};
const P_ITEM: Projects.ItemVal = {
  itemId: 3,
  content: {
    type: "DraftIssue",
    draft: { title: "Plan", body: "", assignees: [] },
  },
  creator: P_PERSON,
  position: 1,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  values: [{ fieldId: 2, kind: "option", optionId: "o2" }],
};

/** The Project's routes as the fakes answer them: its views, a page of items, an item written. */
function projectAnswer(s: Sent): Answer {
  const framed = { project: P_PROJECT, fields: P_FIELDS };
  if (s.method === "GET" && s.path === "/")
    return {
      status: 200,
      body: {
        project: P_PROJECT,
        role: "admin",
        items: 1,
        fields: P_FIELDS.length,
        fieldVals: P_FIELDS,
      } satisfies Projects.ProjectView,
    };
  if (s.path === "/views")
    return {
      status: 200,
      body: { ...framed, views: [P_VIEW] } satisfies Projects.FramedViews,
    };
  if (/^\/views\/\d+\/items/.test(s.path))
    return {
      status: 200,
      body: {
        ...framed,
        page: { rows: [P_ITEM], total: 1, after: null },
        view: P_VIEW,
        views: [P_VIEW],
      } satisfies Projects.FramedViewItems,
    };
  if (s.path.startsWith("/archive"))
    return {
      status: 200,
      body: {
        ...framed,
        role: "write",
        page: { rows: [{ ...P_ITEM, archivedAt: 2 }], total: 4, after: "a1" },
      } satisfies Projects.FramedArchive,
    };
  if (s.path === "/items/batch")
    return {
      status: 201,
      body: {
        ...framed,
        added: [P_ITEM],
        already: [8],
        unreadable: [9],
      } satisfies Projects.FramedItemsAdded,
    };
  if (s.path.startsWith("/views"))
    return {
      status: s.method === "POST" ? 201 : 200,
      body: { ...framed, view: P_VIEW } satisfies Projects.FramedView,
    };
  if (s.path === "/fields") {
    const [field] = P_FIELDS;
    if (field === undefined) throw new Error("no fields to answer");
    return { status: 201, body: { ...framed, field } };
  }
  return {
    status: s.method === "POST" ? 201 : 200,
    body: {
      ...framed,
      item: P_ITEM,
      before: { values: [], after: null },
    },
  };
}

describe("the Projects tools", () => {
  const world = () =>
    fakeWorld({ project: projectAnswer, tenant: tenantAnswer });
  it("project_set_item sends fields and options by the names people see, in one write", async () => {
    const w = world();
    const r = await callTool(w, w.accounts.person.token, "project_set_item", {
      owner: "mona",
      number: 1,
      item: 3,
      values: { status: "done", Points: 3 },
      after: 0,
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const patch = w.sent.find(
      (c) => c.to === "project" && c.method === "PATCH",
    );
    expect(patch?.path).toBe("/items/3");
    expect(at(patch?.body, "named")).toEqual([
      { field: "status", value: "done" },
      { field: "Points", value: 3 },
    ]);
    expect(at(patch?.body, "position")).toEqual({ after: null });
    // No read of the fields first: the Project resolves the names in its write.
    expect(w.sent.filter((c) => c.to === "project").length).toBe(1);
  });

  it("project_archived lists archived items, and project_set_item says how one comes back", async () => {
    const w = world();
    const r = await callTool(w, w.accounts.person.token, "project_archived", {
      owner: "mona",
      number: 1,
      query: "plan",
      limit: 10,
      after: "a0",
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const asked = w.sent.find((c) => c.to === "project");
    expect(asked?.method).toBe("GET");
    expect(asked?.path).toBe("/archive?query=plan&first=10&after=a0");
    expect(at(r.body, "result", "structuredContent", "items")).toEqual([
      {
        item: 3,
        type: "draft",
        title: "Plan",
        archived: true,
        values: { Status: "Done" },
      },
    ]);
    expect(at(r.body, "result", "structuredContent", "next")).toBe("a1");
    const archived = await callTool(
      w,
      w.accounts.person.token,
      "project_set_item",
      { owner: "mona", number: 1, item: 3, archived: true },
    );
    expect(String(at(archived.body, "result", "content", 0, "text"))).toContain(
      "until project_set_item with archived false brings it back",
    );
  });

  it("project_add_item adds several of a repository's issues in one write", async () => {
    const w = world();
    const r = await callTool(w, w.accounts.person.token, "project_add_item", {
      owner: "mona",
      number: 1,
      repo: "mona/kiosk",
      issues: [7, 8, 9],
    });
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const posted = w.sent.filter((c) => c.to === "project");
    expect(posted.map((c) => [c.method, c.path])).toEqual([
      ["POST", "/items/batch"],
    ]);
    expect(at(posted[0]?.body, "numbers")).toEqual([7, 8, 9]);
    expect(at(r.body, "result", "structuredContent", "already")).toEqual([8]);
    expect(at(r.body, "result", "structuredContent", "unreadable")).toEqual([
      9,
    ]);
    for (const wrong of [
      { issues: [] },
      { issues: [7], issue: 7 },
      { issues: Array.from({ length: 51 }, (_, i) => i + 1) },
    ])
      expect(
        at(
          (
            await callTool(w, w.accounts.person.token, "project_add_item", {
              owner: "mona",
              number: 1,
              repo: "mona/kiosk",
              ...wrong,
            })
          ).body,
          "result",
          "isError",
        ),
      ).toBe(true);
  });

  it("project_add_field makes a date field, and a single select only with its options", async () => {
    const w = world();
    const add = (more: object) =>
      callTool(w, w.accounts.person.token, "project_add_field", {
        owner: "mona",
        number: 1,
        ...more,
      });
    const made = await add({ name: "Target date", type: "date" });
    expect(at(made.body, "result", "isError")).toBeUndefined();
    const posted = () =>
      w.sent.filter((c) => c.to === "project" && c.path === "/fields");
    expect(posted()[0]?.body).toEqual({
      name: "Target date",
      dataType: "DATE",
      options: [],
      iteration: null,
    });
    for (const wrong of [
      { name: "Area", type: "single_select" },
      { name: "Due", type: "date", options: ["Soon"] },
      { name: "Sprint", type: "iteration" },
    ])
      expect(at((await add(wrong)).body, "result", "isError")).toBe(true);
    expect(posted().length).toBe(1);
    await add({ name: "Area", type: "single_select", options: ["Web", "API"] });
    expect(at(posted()[1]?.body, "options")).toEqual([
      { id: null, name: "Web", color: "GRAY", description: "" },
      { id: null, name: "API", color: "GRAY", description: "" },
    ]);
  });

  it("project_save_view saves a view whole by field names, and moves it", async () => {
    const w = world();
    const r = await callTool(
      w,
      w.accounts.person.token,
      "project_save_view",
      VALID_ARGS["project_save_view"] ?? {},
    );
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const patch = w.sent.find(
      (c) => c.to === "project" && c.method === "PATCH",
    );
    expect(patch?.path).toBe("/views/1");
    expect(patch?.body).toEqual({
      layout: "board",
      sortBy: [{ fieldId: 3, direction: "desc" }],
      groupBy: [2],
      fieldSums: { fields: [3], count: true },
      sliceBy: null,
      after: null,
    });
  });

  it("project_view reads a view's items with their values by name", async () => {
    const w = world();
    const r = await callTool(w, w.accounts.person.token, "project_view", {
      owner: "mona",
      number: 1,
    });
    // One Project call: view 0, the first, with its views and fields.
    expect(
      w.sent.filter((c) => c.to === "project").map((c) => c.path.split("?")[0]),
    ).toEqual(["/views/0/items"]);
    expect(at(r.body, "result", "structuredContent", "items")).toEqual([
      { item: 3, type: "draft", title: "Plan", values: { Status: "Done" } },
    ]);
    expect(at(r.body, "result", "structuredContent", "view", "fields")).toEqual(
      ["Title", "Status"],
    );
  });

  it("project_view gives what built-in fields read off an issue or pull request, by their names", async () => {
    const fields = [
      ...P_FIELDS,
      P_FIELD(4, "Reviewers", "REVIEWERS"),
      P_FIELD(5, "Linked pull requests", "LINKED_PULL_REQUESTS"),
      P_FIELD(6, "Milestone", "MILESTONE"),
      P_FIELD(7, "Sub-issues progress", "SUB_ISSUES_PROGRESS"),
    ];
    const facts: Projects.ContentFacts = {
      repoId: 501,
      owner: "mona",
      repo: "kiosk",
      number: 21,
      isPull: true,
      title: "Fix it",
      state: "open",
      stateReason: null,
      merged: false,
      type: null,
      author: null,
      assignees: [],
      labels: [],
      milestone: {
        number: 1,
        title: "v1",
        description: null,
        dueOn: null,
        state: "open",
      },
      parent: null,
      reviewers: [
        { person: P_PERSON, word: "commented" },
        { person: { ...P_PERSON, login: "ines" }, word: "requested" },
      ],
      subIssues: { total: 0, completed: 0 },
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
    };
    const issue: Projects.ContentFacts = {
      ...facts,
      number: 20,
      isPull: false,
      milestone: null,
      reviewers: undefined,
      linkedPulls: [
        {
          number: 21,
          title: "Fix it",
          state: "open",
          merged: false,
          draft: false,
        },
        {
          number: 19,
          title: "Try",
          state: "closed",
          merged: true,
          draft: false,
        },
      ],
      subIssues: { total: 3, completed: 1 },
    };
    const w = fakeWorld({
      tenant: tenantAnswer,
      project: (s) => {
        const a = projectAnswer(s);
        if (!/^\/views\/\d+\/items/.test(s.path)) return a;
        const body = a.body as Projects.FramedViewItems;
        return {
          status: 200,
          body: {
            ...body,
            fields,
            page: {
              rows: [
                {
                  ...P_ITEM,
                  itemId: 5,
                  values: [],
                  content: { type: "PullRequest", facts },
                },
                {
                  ...P_ITEM,
                  itemId: 6,
                  values: [],
                  content: { type: "Issue", facts: issue },
                },
              ],
              total: 2,
              after: null,
            },
          } satisfies Projects.FramedViewItems,
        };
      },
    });
    const r = await callTool(w, w.accounts.person.token, "project_view", {
      owner: "mona",
      number: 1,
    });
    const items = at(r.body, "result", "structuredContent", "items");
    expect(at(items, 0, "values")).toEqual({
      Reviewers: [
        { login: P_PERSON.login, review: "commented" },
        { login: "ines", review: "requested" },
      ],
      Milestone: "v1",
    });
    expect(at(items, 1, "values")).toEqual({
      "Linked pull requests": [
        { number: 21, state: "open" },
        { number: 19, state: "merged" },
      ],
      "Sub-issues progress": { total: 3, completed: 1 },
    });
  });
});

describe("projects: an owner's and a repository's Projects (listedProjects)", () => {
  // mona's in the fake directory: 1 Launch (private), 2 Zebra (closed), 3 Beta, each linked to
  // mona/kiosk; hubot's 1, private.
  const outside = () =>
    fakeWorld({
      project: projectAnswer,
      repo: repoAnswer,
      tenant: (s) =>
        s.path === "/projects/standing"
          ? {
              status: 200,
              body: { standing: "outside", cap: null, repos: [] },
            }
          : tenantAnswer(s),
    });
  const listed = async (
    w: ReturnType<typeof outside>,
    token: string,
    args: Readonly<Record<string, unknown>>,
  ) => {
    const r = await callTool(w, token, "projects", args);
    expect(at(r.body, "result", "isError")).toBeUndefined();
    const got = at(r.body, "result", "structuredContent");
    return {
      numbers: arrayAt(at(got, "projects")).map((p) => at(p, "number")),
      closed: arrayAt(at(got, "projects"))
        .filter((p) => at(p, "closed") === true)
        .map((p) => at(p, "number")),
      open: at(got, "open"),
      closedCount: at(got, "closed"),
      next: at(got, "next"),
    };
  };

  it("lists open and closed together, newest number first, with both counts", async () => {
    const w = outside();
    const got = await listed(w, w.accounts.person.token, { owner: "mona" });
    expect(got).toEqual({
      numbers: [3, 2, 1],
      closed: [2],
      open: 2,
      closedCount: 1,
      next: null,
    });
    // mona's own: no Tenant asked.
    expect(w.sent.filter((s) => s.to === "tenant")).toEqual([]);
  });

  it("hides a private Project from a stranger, and shows it to its owner", async () => {
    const w = outside();
    // mona is a stranger to hubot's Tenant; her agent, to hers here.
    expect(
      (await listed(w, w.accounts.person.token, { owner: "hubot" })).numbers,
    ).toEqual([]);
    expect(
      (await listed(w, w.accounts.agent.token, { owner: "mona" })).numbers,
    ).toEqual([3, 2]);
    expect(
      (await listed(w, w.accounts.person.token, { repo: "mona/kiosk" }))
        .numbers,
    ).toEqual([3, 2, 1]);
  });

  it("pages by before, the next of the page before, with none repeated or lost", async () => {
    const w = outside();
    const token = w.accounts.person.token;
    const one = await listed(w, token, { owner: "mona", limit: 2 });
    expect(one.numbers).toEqual([3, 2]);
    expect(typeof one.next).toBe("string");
    const two = await listed(w, token, {
      owner: "mona",
      limit: 2,
      before: one.next,
    });
    expect(two.numbers).toEqual([1]);
    expect(two.next).toBeNull();
  });

  it("refuses an older list's before, a Project's number, rather than answer another page", async () => {
    const w = outside();
    for (const before of [2, "2"]) {
      const r = await callTool(w, w.accounts.person.token, "projects", {
        owner: "mona",
        before,
      });
      expect(at(r.body, "result", "isError")).toBe(true);
      expect(String(at(r.body, "result", "content", 0, "text"))).toContain(
        "older list of Projects",
      );
    }
  });
});
