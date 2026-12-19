// POST /api/graphql through api, against the fakes (test/fakes.ts): every gh text plans within
// the route's bound; what a query makes is counted (the fakes' calls and the limiters' charges) and
// held at or under its plan (x-githost-graphql-plan) and the route's bound; and what's refused is
// refused before any call. What each Domain answers is its own, tested in repo.
import { describe, expect, it } from "vitest";
import { getOperationAST, parse } from "graphql";
import { issueTypeNodeId, nodeId } from "@githost/github-shapes/ids";
import * as RestPulls from "@githost/rest/pulls";
import * as RestRepos from "@githost/rest/repos";
import type * as Ci from "@githost/repo/ci";
import type * as Issues from "@githost/repo/issues";
import type * as Projects from "@githost/repo/projects";
import type * as Pulls from "@githost/repo/pulls";
import type * as Repo from "@githost/repo/repo";
import catalog from "../../../tests/gh/catalog.json";
import { COLLAB_FIXTURES } from "../../repo/test/fixtures/collab.ts";
import { MAX_QUERY_BYTES, PLAN_HEADER } from "../src/graphql/graphql-ops.ts";
import { planOf } from "../src/graphql/graphql-plan.ts";
import { sourceOf } from "../src/graphql/graphql-sources.ts";
import { schema } from "../src/graphql/graphql-schema.ts";
import { CALLER_CALLS, GRAPHQL_SUBREQUESTS } from "../src/routes.ts";
import {
  REPO_VIEW,
  fakeWorld,
  type Answer,
  type FakeWorld,
  type Sent,
} from "./fakes.ts";
import { call } from "./http.ts";

// ---- the repository's data: acceptance/pin (501), its people mona (101) ----

const PIN = { id: 501, owner: "acceptance", name: "pin" };
const MONA: Repo.Actor = { accountId: 101, ownerId: null };
const HEAD = "e".repeat(40);

const ISSUE: Issues.Val = {
  ...COLLAB_FIXTURES.aPersonOpensAnIssue.answer,
  repoId: PIN.id,
  author: MONA,
  comments: 1,
};
const COMMENT: Issues.CommentVal = {
  ...COLLAB_FIXTURES.anAgentComments.answer,
  repoId: PIN.id,
  author: MONA,
};
const stored = COLLAB_FIXTURES.anAgentOpensAPull.answer;
const PULL: Pulls.Stored = {
  ...stored,
  repoId: PIN.id,
  head: { ...stored.head, repoId: PIN.id, oid: HEAD },
  base: { ...stored.base, repoId: PIN.id },
  issue: { ...stored.issue, repoId: PIN.id, author: MONA, comments: 1 },
};
const PULL_VAL: Pulls.Val = {
  ...PULL,
  autoMerge: null,
  queue: null,
  queueEntry: null,
  queueRequired: false,
};
const REVIEW: Pulls.ReviewVal = {
  ...COLLAB_FIXTURES.theOwnerApproves.answer,
  repoId: PIN.id,
  pull: PULL.issue.number,
  author: MONA,
};
const CHECK: Ci.CheckVal = {
  repoId: PIN.id,
  checkId: 3,
  version: "1",
  kind: "check",
  runId: 9,
  attempt: 1,
  suiteId: 2,
  key: null,
  needs: [],
  headOid: HEAD,
  headBranch: "trim-footer",
  name: "build",
  status: "completed",
  conclusion: "failure",
  steps: [],
  startedAt: 0,
  completedAt: 1,
  creator: MONA,
  detailsUrl: null,
  externalId: null,
  output: {
    title: null,
    summary: null,
    text: null,
    annotations: 0,
    annotationsDropped: 0,
  },
  log: "none",
  annotationsExpiredAt: null,
  logExpiresAt: null,
  logParts: 0,
  workflowName: "CI",
  runEvent: "pull_request",
  summaryBytes: null,
  cause: null,
  waitsFor: null,
  createdAt: 0,
  updatedAt: 0,
};
const ROLLUP: Ci.Rollup = {
  oid: HEAD,
  checkRunsTotal: 1,
  statusesTotal: 0,
  checkCounts: [{ status: "completed", conclusion: "failure", count: 1 }],
  statusCounts: [],
  checks: [CHECK],
  statuses: [],
  next: null,
};
const LABEL: Issues.LabelVal = {
  repoId: PIN.id,
  labelId: 4,
  name: "bug",
  color: "ff0000",
  description: null,
  isDefault: false,
};
const MILESTONE: Issues.MilestoneVal = {
  repoId: PIN.id,
  number: 1,
  title: "m1",
  description: null,
  dueOn: null,
  state: "open",
  creator: MONA,
  openIssues: 0,
  closedIssues: 0,
  createdAt: 0,
  updatedAt: 0,
  closedAt: null,
};
const VIEW: Pulls.View = {
  pull: PULL_VAL,
  reviews: { items: [REVIEW], next: null },
  comments: { items: [COMMENT], next: null },
  commentsLast: [COMMENT],
  rollup: ROLLUP,
  required: ["build"],
  standing: {
    mergeableState: "clean",
    decision: "review_required",
    rule: { strict: true, approvals: 1 },
  },
};
/** The pull's status as a list answers it: its checks as counts, its one review standing. */
const STATUS: Pulls.ListedStatus = {
  ...VIEW.standing,
  autoMerge: null,
  rollup: { ...ROLLUP, checks: [], statuses: [] },
  verdicts: { items: [{ ...REVIEW, state: "APPROVED" }], total: 1 },
};

/** A sent body's field, or undefined where it has none. */
function fieldOf(body: unknown, k: string): unknown {
  if (typeof body !== "object" || body === null) return undefined;
  return Object.entries(body).find(([key]) => key === k)?.[1];
}

/** The Repo's answers GraphQL reads, beside the shared fakes'. */
function graphqlRepo(s: Sent): Answer | undefined {
  const path = s.path.split("?")[0] ?? "";
  const pull = "/pulls/" + String(PULL.issue.number);
  if (s.method === "GET" && path === "/issues")
    return {
      status: 200,
      body: { items: [ISSUE], next: null, counts: { open: 1, closed: 0 } },
    };
  if (s.method === "GET" && path === "/issues/1")
    return { status: 200, body: ISSUE };
  // The Projects it's an item of: mona's Project 7, its item 1 Done.
  if (s.method === "GET" && /^\/project-items\/\d+$/.test(path))
    return {
      status: 200,
      body: {
        rows: [
          { projectId: 7, itemId: 1, status: { optionId: "d0", name: "Done" } },
        ],
        total: 1,
        after: null,
      },
    };
  if (s.method === "GET" && /^\/issues\/\d+\/family$/.test(path)) {
    const link = (number: number, state: "open" | "closed", at: number) => ({
      repoId: 1,
      number,
      title: "Blocker " + String(number),
      state,
      stateReason: state === "closed" ? ("completed" as const) : null,
      createdAt: 1000 - at,
      addedAt: at,
    });
    const family: Issues.Family = {
      parent: {
        number: 7,
        title: "The epic",
        state: "open",
        stateReason: null,
      },
      subIssues: [
        {
          number: 8,
          title: "One part",
          state: "closed",
          stateReason: "completed",
        },
        { number: 9, title: "Another", state: "open", stateReason: null },
      ],
      blockedBy: [link(8, "open", 20), link(9, "closed", 10)],
      blocking: [],
    };
    return { status: 200, body: family };
  }
  if (s.method === "GET" && path === "/releases")
    return {
      status: 200,
      body: {
        items: [release(2, "v2", true), release(1, "v1", false)],
        next: null,
        latest: 1,
      },
    };
  if (s.method === "GET" && path === "/releases/tags/v1")
    return { status: 200, body: release(1, "v1", false) };
  if (s.method === "GET" && path === "/releases/latest")
    return { status: 200, body: release(1, "v1", false) };
  if (s.method === "GET" && path.startsWith("/releases/tags/"))
    return { status: 404, body: { message: "release not found" } };
  // A page, or with `q` the picker and its total.
  const picker = new URLSearchParams(s.path.split("?")[1] ?? "").has("q");
  if (s.method === "GET" && path === "/labels")
    return {
      status: 200,
      body: picker
        ? { items: [LABEL], total: 1 }
        : { items: [LABEL], next: null },
    };
  if (s.method === "GET" && path === "/milestones")
    return {
      status: 200,
      body: picker
        ? { items: [MILESTONE], total: 1 }
        : { items: [MILESTONE], next: null },
    };
  if (s.method === "PATCH" && /^\/issues\/\d+$/.test(path)) {
    const title = fieldOf(s.body, "title");
    const assignees = fieldOf(s.body, "assignees");
    const milestone = fieldOf(s.body, "milestone");
    const type = fieldOf(s.body, "type");
    const issue: Issues.Val = {
      ...ISSUE,
      type:
        typeof type === "number"
          ? {
              typeId: type,
              name: "Bug",
              description: null,
              color: "red",
              isEnabled: true,
              createdAt: 0,
              updatedAt: 0,
            }
          : null,
      title: typeof title === "string" ? title : ISSUE.title,
      labels: fieldOf(s.body, "labels") === undefined ? ISSUE.labels : [LABEL],
      assignees: Array.isArray(assignees)
        ? assignees.filter((a) => typeof a === "number")
        : ISSUE.assignees,
      milestone:
        milestone === undefined
          ? ISSUE.milestone
          : milestone === null
            ? null
            : MILESTONE,
    };
    return { status: 200, body: issue };
  }
  if (s.method === "POST" && /^\/issues\/\d+\/labels$/.test(path))
    return { status: 200, body: { ...ISSUE, labels: [LABEL] } };
  if (s.method === "PATCH" && path === "/issues/comments/" + COMMENT.commentId)
    return {
      status: 200,
      body: { ...COMMENT, body: String(fieldOf(s.body, "body")) },
    };
  if (s.method === "DELETE" && path === "/issues/comments/" + COMMENT.commentId)
    return { status: 204, body: null };
  if (s.method === "GET" && /^\/issues\/\d+\/comments$/.test(path))
    return { status: 200, body: { items: [COMMENT], next: null } };
  if (s.method === "GET" && path === pull + "/view")
    return { status: 200, body: VIEW };
  if (s.method === "GET" && path === pull + "/reviews")
    return { status: 200, body: { items: [REVIEW], next: null } };
  if (s.method === "GET" && path === "/ci/commits/" + HEAD + "/rollup")
    return { status: 200, body: ROLLUP };
  if (s.method === "GET" && path === "/pulls")
    return {
      status: 200,
      body: {
        items: [
          new URLSearchParams(s.path.split("?")[1] ?? "").get("status") ===
          "true"
            ? { ...PULL, status: STATUS }
            : PULL,
        ],
        next: null,
        counts: { open: 1, closed: 0 },
      },
    };
  // The pull as read: one reviewer already asked (an agent), to be withdrawn by a replace.
  if (s.method === "GET" && path === pull)
    return {
      status: 200,
      body: { ...PULL_VAL, requestedReviewers: [ASKED] },
    };
  if (s.method === "PATCH" && path === pull) {
    const state = fieldOf(s.body, "state");
    const draft = fieldOf(s.body, "draft");
    return {
      status: 200,
      body: {
        ...PULL_VAL,
        draft: typeof draft === "boolean" ? draft : PULL_VAL.draft,
        issue: {
          ...PULL.issue,
          state: state === "open" ? "open" : "closed",
        },
      },
    };
  }
  if (path === pull + "/requested_reviewers") {
    const asked = fieldOf(s.body, "reviewers");
    const ids = Array.isArray(asked)
      ? asked.filter((a) => typeof a === "number")
      : [];
    return {
      status: 200,
      body: {
        ...PULL_VAL,
        requestedReviewers: s.method === "DELETE" ? [] : ids,
      },
    };
  }
  if (s.method === "PUT" && path === pull + "/auto-merge") {
    const am: Pulls.AutoMerge = {
      enabledBy: MONA,
      method: "merge",
      commitTitle: null,
      commitMessage: null,
    };
    return { status: 200, body: am };
  }
  if (
    s.method === "DELETE" &&
    (path === pull + "/auto-merge" || path === pull + "/queue")
  )
    return { status: 204, body: null };
  return undefined;
}

// ---- mona's Project 7 (number 1): a Status field, a text field, an issue's item and a draft ----

const MONA_PERSON: Projects.ProjectPerson = {
  id: 101,
  login: "mona",
  type: "User",
};
const PROJECT: Projects.ProjectVal = {
  id: 7,
  ownerId: 101,
  ownerLogin: "mona",
  ownerType: "User",
  number: 1,
  title: "Board",
  shortDescription: null,
  readme: null,
  public: true,
  closedAt: null,
  creator: MONA_PERSON,
  baseRole: "none",
  folder: null,
  template: false,
  createdAt: 1,
  updatedAt: 1,
};
const field = (
  fieldId: number,
  name: string,
  dataType: Projects.FieldType,
  options: readonly Projects.FieldOption[] = [],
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
const FIELDS: readonly Projects.FieldVal[] = [
  field(1, "Title", "TITLE"),
  field(3, "Status", "SINGLE_SELECT", [
    { id: "f75ad846", name: "Todo", color: "GREEN", description: "" },
  ]),
  field(12, "Note", "TEXT"),
];
const ITEM: Projects.ItemVal = {
  itemId: 1,
  content: {
    type: "Issue",
    facts: {
      repoId: PIN.id,
      owner: PIN.owner,
      repo: PIN.name,
      number: 1,
      isPull: false,
      title: "An issue",
      state: "open",
      stateReason: null,
      merged: false,
      type: null,
      author: MONA_PERSON,
      assignees: [MONA_PERSON],
      labels: [{ name: "bug", color: "d73a4a", description: null }],
      milestone: null,
      parent: null,
      subIssues: { total: 0, completed: 0 },
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
    },
  },
  creator: MONA_PERSON,
  position: 1,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  values: [{ fieldId: 3, kind: "option", optionId: "f75ad846" }],
};
const DRAFT: Projects.ItemVal = {
  ...ITEM,
  itemId: 2,
  position: 2,
  content: {
    type: "DraftIssue",
    draft: { title: "A draft", body: "", assignees: [] },
  },
  values: [],
};
const FRAMED: Projects.Framed = { project: PROJECT, fields: FIELDS };
const PROJECT_VIEW: Projects.ProjectView = {
  project: PROJECT,
  role: "admin",
  items: 2,
  fields: FIELDS.length,
  fieldVals: FIELDS,
};

/** The Project's answers, whichever id gh's recorded text names. */
function graphqlProject(s: Sent): Answer | undefined {
  const path = s.path.replace(/\?.*$/, "");
  const item = /^\/items\/(\d+)/.exec(path)?.[1] === "2" ? DRAFT : ITEM;
  const ok = (body: unknown, status = 200): Answer => ({ status, body });
  const changed = { ...FRAMED, item, before: { values: [], after: null } };
  if (path === "/")
    return s.method === "PATCH" ? ok(PROJECT) : ok(PROJECT_VIEW);
  if (path === "/fields")
    return s.method === "POST"
      ? ok({ ...FRAMED, field: FIELDS[2] }, 201)
      : ok(FRAMED);
  if (path.startsWith("/fields/")) return ok({ ...FRAMED, field: FIELDS[2] });
  if (path === "/items" && s.method === "GET")
    return ok({
      ...FRAMED,
      page: { rows: [ITEM, DRAFT], total: 2, after: null },
    });
  if (path === "/items") return ok({ ...FRAMED, item: ITEM }, 201);
  if (path === "/drafts") return ok({ ...FRAMED, item: DRAFT }, 201);
  if (path === "/copy") return ok(PROJECT, 201);
  if (path === "/workflows")
    return ok({
      ...FRAMED,
      role: "admin",
      workflows: [
        {
          number: 3,
          kind: "item_closed",
          name: "Item closed",
          enabled: true,
          optionId: null,
          updatedAt: null,
        },
      ],
      autoArchive: { enabled: false, filter: "", updatedAt: null },
      autoArchivePaused: null,
      autoAdds: [],
    } satisfies Projects.FramedWorkflows);
  if (path.endsWith("/convert")) return ok({ ...FRAMED, item: ITEM }, 201);
  if (path.startsWith("/links/")) return { status: 204, body: null };
  if (path === "/items/texts")
    return ok({ texts: [{ itemId: ITEM.itemId, body: "What it says now" }] });
  if (path.startsWith("/items/") && s.method === "DELETE")
    return { status: 204, body: null };
  if (path.startsWith("/items/"))
    return s.method === "GET" ? ok({ ...FRAMED, item }) : ok(changed);
  return undefined;
}

/** acceptance/pin as its owner's Tenant lists it. */
const PIN_ENTRY = {
  repoId: PIN.id,
  name: PIN.name,
  ownerId: 1,
  ownerLogin: PIN.owner,
  visibility: "private",
  createdAt: 1,
  description: "The pin",
  defaultBranch: "main",
  parentId: null,
  updatedAt: 2,
  pushedAt: 3,
  lastPush: null,
  refs: 1,
  openPulls: 0,
  role: "write",
} as const;

/** v1, the latest, and a draft v2 the caller may see. */
const release = (releaseId: number, tag: string, draft: boolean) => ({
  repoId: PIN.id,
  releaseId,
  version: "1",
  tag,
  target: "main",
  name: tag,
  body: null,
  draft,
  prerelease: false,
  author: MONA,
  assets: [],
  createdAt: releaseId,
  publishedAt: draft ? null : releaseId,
});

/** The owner's Tenant on Projects: mona is inside; it makes Project 7. */
function graphqlTenant(s: Sent): Answer | undefined {
  if (s.path.split("?")[0] === "/directory/repos")
    return {
      status: 200,
      body: { repos: [PIN_ENTRY], next: null, count: { n: 1, of: "all" } },
    };
  if (s.path === "/projects/standing")
    return { status: 200, body: { standing: "owner" } };
  if (s.path === "/projects" && s.method === "POST")
    return { status: 201, body: PROJECT };
  return undefined;
}

const world = (): FakeWorld =>
  fakeWorld({
    repo: graphqlRepo,
    project: graphqlProject,
    tenant: graphqlTenant,
  });

interface Gql {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
  /** The subrequests the request made: the fakes' calls and the limiters' charges. */
  readonly measured: number;
  /** x-githost-graphql-plan, the plan's own count. */
  readonly planned: number;
}

async function gql(
  w: FakeWorld,
  query: string,
  variables: Record<string, unknown> = {},
  as: { readonly auth: string | undefined } = {
    auth: "Bearer " + w.accounts.admin.token,
  },
): Promise<Gql> {
  const before = w.subrequests();
  const r = await call(w, "POST", "/api/graphql", {
    auth: as.auth,
    body: { query, variables },
  });
  return {
    ...r,
    measured: w.subrequests() - before,
    planned: Number(r.headers.get(PLAN_HEADER) ?? "NaN"),
  };
}

/** What an answer's `data` holds, and its errors' types and messages. */
function answerOf(r: Gql): { data: unknown; errors: unknown[] } {
  const b = r.body;
  if (typeof b !== "object" || b === null)
    return { data: undefined, errors: [] };
  const data: unknown = "data" in b ? b.data : undefined;
  const errors: unknown = "errors" in b ? b.errors : [];
  return { data, errors: Array.isArray(errors) ? errors : [] };
}

/** Held at the plan and the route's bound, whatever the query answered. */
function bounded(r: Gql): void {
  expect(r.measured).toBeLessThanOrEqual(r.planned);
  expect(r.planned).toBeLessThanOrEqual(GRAPHQL_SUBREQUESTS);
}

const PR_ID = nodeId("PullRequest", PIN, PULL.issue.number);
/** The reviewer the fake pull has asked: the directory's agent acceptance-agents/r. */
const ASKED = 2 ** 40 + 2;
const ISSUE_ID = nodeId("Issue", PIN, 1);

/** A gh text's variable, pointed at acceptance/pin: its node ids, at any depth. */
function pinned(x: unknown): unknown {
  if (typeof x === "string") {
    if (/^PR_/.test(x)) return PR_ID;
    if (/^I_/.test(x)) return ISSUE_ID;
    if (/^R_/.test(x)) return nodeId("Repository", PIN);
    if (/^IC_/.test(x)) return nodeId("IssueComment", PIN, COMMENT.commentId);
    if (/^LA_/.test(x)) return nodeId("Label", PIN, LABEL.name);
    if (/^MI_/.test(x)) return nodeId("Milestone", PIN, MILESTONE.number);
    // The repository a search names is the one the text opens.
    return x.replace(/\brepo:\S+/g, `repo:${PIN.owner}/${PIN.name}`);
  }
  if (Array.isArray(x)) return x.map(pinned);
  if (typeof x === "object" && x !== null)
    return Object.fromEntries(
      Object.entries(x).map(([k, v]) => [
        k,
        // Logins gh resolved on the host it ran against: mona here, and an agent for a slug.
        (k === "actorLogins" || k === "userLogins") && Array.isArray(v)
          ? v.map(() => "mona")
          : (k === "teamSlugs" || k === "botLogins") && Array.isArray(v)
            ? v.map(() => "acceptance-agents/w")
            : pinned(v),
      ]),
    );
  return x;
}

/** A gh text's variables, pointed at acceptance/pin: its repository names and node ids. */
function onPin(
  query: string,
  v: Record<string, unknown>,
): Record<string, unknown> {
  // A text that asks an organization alone asks acceptance; mona is a person.
  const login =
    query.includes("organization(login:") && !query.includes("user(login:")
      ? PIN.owner
      : "mona";
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === "owner") out[k] = PIN.owner;
    else if (k === "repo" || k === "name") out[k] = PIN.name;
    else if (k === "pr_number" || k === "number" || k === "pullRequestNumber")
      out[k] = PULL.issue.number;
    // The branch gh compares with the pull's base: the fake's pulls come from topic.
    else if (k === "headRef") out[k] = "topic";
    // gh project's owner, and an issue's URL (resource), on acceptance/pin's host.
    else if (k === "login") out[k] = login;
    else if (k === "url")
      out[k] = "http://localhost:7800/acceptance/pin/issues/1";
    else out[k] = pinned(x);
  }
  return out;
}

describe("gh's recorded GraphQL texts", () => {
  it("are there to check", () => {
    expect(catalog.graphql.length).toBeGreaterThan(0);
  });
  for (const g of catalog.graphql)
    it(`${g.operation ?? "(anonymous)"} ${g.sha256} plans within the bound, keeps to its plan, and answers`, async () => {
      const doc = parse(g.query);
      const op = getOperationAST(doc) ?? undefined;
      expect(op).toBeDefined();
      if (op === undefined) return;
      const p = planOf(schema, doc, op, g.variables);
      expect(p.errors.map((e) => e.message)).toEqual([]);
      expect(p.subrequests).toBeLessThanOrEqual(GRAPHQL_SUBREQUESTS);
      const w = world();
      const r = await gql(w, g.query, onPin(g.query, g.variables));
      expect(r.status).toBe(200);
      bounded(r);
      // Answered on acceptance/pin's data, with nothing refused; gh asks a login as a user and as
      // an organization at once, and one of them is NOT_FOUND, as on GitHub.
      expect(answerOf(r).errors).toEqual(
        g.operation === "UserOrgOwner"
          ? [
              expect.objectContaining({
                type: "NOT_FOUND",
                path: ["organization"],
              }),
            ]
          : [],
      );
    });
});

describe("gh on an Enterprise host and from a branch", () => {
  it("answers assignableUsers as gh asks it there: people and agents with triage or more, paged", async () => {
    const w = fakeWorld({
      repo: graphqlRepo,
      project: graphqlProject,
      tenant: (s) =>
        s.path.split("?")[0] === "/reach/people"
          ? {
              status: 200,
              body: {
                people: [
                  {
                    accountId: 101,
                    role: "write",
                    sources: [],
                    refs: null,
                    paths: null,
                    limitedBy: null,
                  },
                  {
                    accountId: 102,
                    role: "read",
                    sources: [],
                    refs: null,
                    paths: null,
                    limitedBy: null,
                  },
                ],
                shutOut: [],
                next: "102.olga",
                trimmed: false,
              },
            }
          : graphqlTenant(s),
    });
    // api/queries_repo.go RepoAssignableUsers, as gh 2.107 sends it.
    const r = await gql(
      w,
      "query RepositoryAssignableUsers($endCursor:String$name:String!$owner:String!){repository(owner: $owner, name: $name){assignableUsers(first: 100, after: $endCursor){nodes{id,login,name},pageInfo{hasNextPage,endCursor}}}}",
      { owner: PIN.owner, name: PIN.name, endCursor: null },
    );
    expect(r.status).toBe(200);
    bounded(r);
    const a = answerOf(r);
    expect(a.errors).toEqual([]);
    const got = (
      a.data as {
        repository: {
          assignableUsers: {
            nodes: { id: string; login: string }[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        };
      }
    ).repository.assignableUsers;
    expect(got.nodes.map((n) => n.login)).toEqual(["mona"]);
    expect(got.nodes[0]?.id).toMatch(/^VV8xMDE/);
    // The Tenant's window has more past it: gh follows the cursor.
    expect(got.pageInfo.hasNextPage).toBe(true);
    expect(got.pageInfo.endCursor).not.toBeNull();
  });

  it("finds a branch's pull as gh pr view does, answering the open one with what only its own reads have", async () => {
    const closed = {
      ...PULL,
      issue: { ...PULL.issue, number: 99, state: "closed" as const },
    };
    const heads: string[] = [];
    const w = fakeWorld({
      repo: (s) => {
        const [path = "", query = ""] = s.path.split("?");
        if (s.method === "GET" && path === "/pulls") {
          heads.push(new URLSearchParams(query).get("head") ?? "");
          return {
            status: 200,
            body: {
              items: [closed, PULL],
              next: null,
              counts: { open: 1, closed: 1 },
            },
          };
        }
        return graphqlRepo(s);
      },
      project: graphqlProject,
      tenant: graphqlTenant,
    });
    const text =
      "query PullRequestForBranch($owner:String!$repo:String!$headRefName:String!$states:[PullRequestState!]){repository(owner:$owner,name:$repo){pullRequests(headRefName:$headRefName,states:$states,first:30,orderBy:{field:CREATED_AT,direction:DESC}){nodes{url id number title state body author{login} isDraft baseRefName headRefName isCrossRepository headRepositoryOwner{id login} reviews(first:100){totalCount nodes{state author{login}}} comments(first:100){totalCount nodes{body}} latestReviews(first:100){nodes{state}} reviewRequests(first:100){nodes{requestedReviewer{__typename}}} isInMergeQueue mergeable}} defaultBranchRef{name}}}";
    const doc = parse(text);
    const op = getOperationAST(doc) ?? undefined;
    if (op === undefined) throw new Error("no operation");
    const vars = {
      owner: PIN.owner,
      repo: PIN.name,
      headRefName: "feature",
      states: null,
    };
    const plan = planOf(schema, doc, op, vars);
    expect(plan.errors.map((e) => e.message)).toEqual([]);
    expect(plan.headOne).toBe(true);
    const r = await gql(w, text, vars);
    expect(r.status).toBe(200);
    bounded(r);
    const a = answerOf(r);
    expect(a.errors).toEqual([]);
    const nodes = (
      a.data as {
        repository: {
          pullRequests: { nodes: { number: number; state: string }[] };
        };
      }
    ).repository.pullRequests.nodes;
    // The open one, though the closed one is newer: gh takes an open pull first.
    expect(nodes.map((n) => [n.number, n.state])).toEqual([
      [PULL.issue.number, "OPEN"],
    ]);
    expect(heads.length).toBeGreaterThan(0);
    // Its heads alone stay a list: gh pr list --head.
    const listDoc = parse(
      'query{repository(owner:"acceptance",name:"pin"){pullRequests(headRefName:"feature",first:30){nodes{number state headRefName baseRefName}}}}',
    );
    const listOp = getOperationAST(listDoc) ?? undefined;
    if (listOp === undefined) throw new Error("no operation");
    const listPlan = planOf(schema, listDoc, listOp, {});
    expect(listPlan.errors).toEqual([]);
    expect(listPlan.headOne).toBe(false);
  });
});

describe("the plan's sources", () => {
  it("charge what the rest functions they call may make (their BOUNDS)", () => {
    expect([
      sourceOf("createPullRequest").cost,
      sourceOf("createRepository").cost,
    ]).toEqual([
      RestPulls.BOUNDS.openStoredPull,
      // An organization's, its directory row read first: the dearer of the two.
      RestRepos.BOUNDS.createOrgRepo,
    ]);
  });
});

describe("POST /api/graphql", () => {
  it("answers the viewer from its seal: the caller's calls and nothing more", async () => {
    const w = world();
    const r = await gql(w, "{ viewer { login __typename } }");
    expect(answerOf(r)).toEqual({
      data: { viewer: { login: "mona", __typename: "User" } },
      errors: [],
    });
    expect(r.planned).toBe(CALLER_CALLS);
    bounded(r);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });

  it("takes a fine-grained token, and creates a repository with one only where REST would", async () => {
    const w = world();
    const narrow = { auth: "Bearer " + w.accounts.narrow.token };
    expect(
      answerOf(await gql(w, "{ viewer { login } }", {}, narrow)),
    ).toMatchObject({ data: { viewer: {} }, errors: [] });
    const create =
      'mutation { createRepository(input: {name: "n", visibility: PRIVATE}) { repository { name } } }';
    const created = (): number =>
      w.sent.filter((s) => s.to === "repo-service" && s.path === "/repos")
        .length;
    const refused = answerOf(await gql(w, create, {}, narrow));
    expect(refused.errors).toMatchObject([
      {
        message: expect.stringContaining(
          "fine-grained tokens can't create repositories",
        ) as unknown,
      },
    ]);
    expect(created()).toBe(0);
    await gql(w, create, {}, { auth: "Bearer " + w.accounts.wide.token });
    expect(created()).toBe(1);
    // gh repo create --homepage --disable-wiki --disable-issues: all of it reaches the create.
    await gql(
      w,
      'mutation { createRepository(input: {name: "n", visibility: PRIVATE, homepageUrl: "https://n.test", hasWikiEnabled: false, hasIssuesEnabled: false}) { repository { name } } }',
    );
    expect(
      w.sent.findLast((s) => s.to === "repo-service" && s.path === "/repos")
        ?.body,
    ).toMatchObject({
      homepage: "https://n.test",
      settings: { hasWiki: false, hasIssues: false },
    });
    const team = answerOf(
      await gql(
        w,
        'mutation { createRepository(input: {name: "n", visibility: PRIVATE, teamId: "T_1"}) { repository { name } } }',
      ),
    );
    expect(team.errors).toMatchObject([
      { message: expect.stringContaining("teamId") as unknown },
    ]);
    expect(created()).toBe(2);
  });

  it("charges the plan's points to the graphql bucket, and says so in the headers", async () => {
    const w = world();
    const r = await gql(w, "{ viewer { login } }");
    const meters = w.sent.flatMap((s) => {
      const b = s.body;
      return typeof b === "object" && b !== null && "meter" in b
        ? [b.meter]
        : [];
    });
    expect(meters).toEqual([
      { resource: "graphql", cost: 1, write: false, conditional: false },
    ]);
    expect(r.headers.get("x-ratelimit-resource")).toBe("graphql");
  });

  it("reads a repository and its issue, every call on the caller's seal", async () => {
    const w = world();
    const r = await gql(
      w,
      "query($o:String!,$n:String!){ repository(owner:$o,name:$n){ nameWithOwner isPrivate issue(number:1){ title state author{ login } comments(last:1){ totalCount nodes{ body } } } } }",
      { o: "acceptance", n: "pin" },
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          nameWithOwner: "acceptance/pin",
          isPrivate: false,
          issue: {
            title: ISSUE.title,
            state: "OPEN",
            author: { login: "mona" },
            comments: { totalCount: 1, nodes: [{ body: COMMENT.body }] },
          },
        },
      },
      errors: [],
    });
    bounded(r);
    for (const s of w.sent.filter((x) => x.to === "repo"))
      expect(s.authorization).toMatch(/^Bearer \S+$/);
  });

  it("answers an assignee's databaseId as GraphQL's Int, null for an agent's id past it (gh issue view)", async () => {
    // mona/scout, an agent made before ids were kept under 2^31: its id fails Int, so it answers null
    // and the rest of the answer stands, instead of the whole query failing as gh saw it.
    const assigned = { ...ISSUE, assignees: [101, 2 ** 40 + 1025] };
    const w = fakeWorld({
      repo: (s) =>
        s.method === "GET" && s.path.split("?")[0] === "/issues/1"
          ? { status: 200, body: assigned }
          : graphqlRepo(s),
      project: graphqlProject,
      tenant: graphqlTenant,
    });
    const r = await gql(
      w,
      "query($o:String!,$n:String!){ repository(owner:$o,name:$n){ issue(number:1){ assignees(first:10){ nodes{ login databaseId } } } } }",
      { o: "acceptance", n: "pin" },
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issue: {
            assignees: {
              nodes: [
                { login: "mona", databaseId: 101 },
                { login: "mona/scout", databaseId: null },
              ],
            },
          },
        },
      },
      errors: [],
    });
  });

  it("reads a pull request's view in one call: reviews, comments, checks and what's required", async () => {
    const w = world();
    const r = await gql(
      w,
      "query($id:ID!){ node(id:$id){ ...on PullRequest{ number reviews(first:10){ nodes{ state } } comments(first:10){ totalCount } commits(last:1){ nodes{ commit{ statusCheckRollup{ state contexts(first:100){ nodes{ ...on CheckRun{ name conclusion isRequired(pullRequestId:$id) } } } } } } } } } }",
      { id: PR_ID },
    );
    expect(answerOf(r)).toEqual({
      data: {
        node: {
          number: PULL.issue.number,
          reviews: { nodes: [{ state: "APPROVED" }] },
          comments: { totalCount: 1 },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    state: "FAILURE",
                    contexts: {
                      nodes: [
                        {
                          name: "build",
                          conclusion: "FAILURE",
                          isRequired: true,
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
      errors: [],
    });
    bounded(r);
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path.includes("/view")),
    ).toHaveLength(1);
  });

  it("lists issues and pages them with a cursor that reads back", async () => {
    const w = world();
    const q =
      'query($a:String){ repository(owner:"acceptance",name:"pin"){ issues(first:1,after:$a){ totalCount nodes{ number } pageInfo{ hasNextPage endCursor } } } }';
    const r = await gql(w, q, { a: null });
    const page = answerOf(r);
    expect(page.errors).toEqual([]);
    bounded(r);
    const bad = await gql(w, q, { a: "nope" });
    expect(JSON.stringify(answerOf(bad).errors)).toContain(
      "does not appear to be a valid cursor",
    );
  });

  it("makes a mutation one Domain write: closing a pull request", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($id:ID!){ closePullRequest(input:{pullRequestId:$id}){ pullRequest{ state } } }",
      { id: PR_ID },
    );
    expect(answerOf(r)).toEqual({
      data: { closePullRequest: { pullRequest: { state: "CLOSED" } } },
      errors: [],
    });
    bounded(r);
    expect(
      w.sent.filter((s) => s.to === "repo" && s.method === "PATCH"),
    ).toHaveLength(1);
  });

  it("answers a repository the Repo hides as one that doesn't exist", async () => {
    const w = fakeWorld({ repo: graphqlRepo, hidden: true });
    const r = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ issue(number:1){ title } } }',
    );
    const a = answerOf(r);
    expect(a.data).toEqual({ repository: null });
    expect(JSON.stringify(a.errors)).toContain("NOT_FOUND");
    bounded(r);
  });

  it("answers a node id by its repository's id, so a renamed repository's ids still resolve", async () => {
    const w = world();
    const stale = nodeId("Issue", { ...PIN, name: "old-name" }, 1);
    const r = await gql(
      w,
      "query($id:ID!){ node(id:$id){ ...on Issue{ title } } }",
      { id: stale },
    );
    expect(answerOf(r)).toEqual({
      data: { node: { title: ISSUE.title } },
      errors: [],
    });
    bounded(r);
  });
});

describe("a fork head's repository", () => {
  const FORK = { id: 502, owner_id: 101, name: "pin" };
  const FORK_PULL: Pulls.Val = {
    ...PULL_VAL,
    head: { ...PULL_VAL.head, repoId: FORK.id },
  };
  const FORK_VIEW: Repo.View = {
    ...REPO_VIEW,
    repo: {
      ...REPO_VIEW.repo,
      repoId: FORK.id,
      ownerId: 101,
      parentId: PIN.id,
      description: "mona's fork",
    },
  };
  /** The base's pull from mona/pin; the fork's own GET / as `fork` says. */
  const forkWorld = (fork: "seen" | "hidden"): FakeWorld =>
    fakeWorld({
      repos: [FORK],
      repo: (s) => {
        if (
          s.name === "r" + String(FORK.id) &&
          s.method === "GET" &&
          s.path === "/"
        )
          return fork === "seen"
            ? { status: 200, body: FORK_VIEW }
            : { status: 404, body: { message: "Not Found" } };
        if (
          s.method === "GET" &&
          (s.path.split("?")[0] ?? "").endsWith("/view")
        )
          return { status: 200, body: { ...VIEW, pull: FORK_PULL } };
        return graphqlRepo(s);
      },
    });
  const forkReads = (w: FakeWorld): readonly Sent[] =>
    w.sent.filter((s) => s.to === "repo" && s.name === "r" + String(FORK.id));
  const q = (fields: string): string =>
    "query($id:ID!){ node(id:$id){ ...on PullRequest{ isCrossRepository headRepository{ " +
    fields +
    " } } } }";

  it("answers its visibility and description from its own view, read on the caller's seal", async () => {
    const w = forkWorld("seen");
    const r = await gql(
      w,
      q("nameWithOwner isPrivate visibility description"),
      { id: PR_ID },
    );
    expect(answerOf(r)).toEqual({
      data: {
        node: {
          isCrossRepository: true,
          headRepository: {
            nameWithOwner: "mona/pin",
            isPrivate: false,
            visibility: "PUBLIC",
            description: "mona's fork",
          },
        },
      },
      errors: [],
    });
    bounded(r);
    expect(forkReads(w)).toHaveLength(1);
    expect(forkReads(w)[0]?.authorization).toMatch(/^Bearer \S+$/);
  });

  it("reads nothing more for its names alone, as gh asks them", async () => {
    const w = forkWorld("seen");
    const r = await gql(w, q("name nameWithOwner owner { login }"), {
      id: PR_ID,
    });
    expect(answerOf(r).data).toEqual({
      node: {
        isCrossRepository: true,
        headRepository: {
          name: "pin",
          nameWithOwner: "mona/pin",
          owner: { login: "mona" },
        },
      },
    });
    bounded(r);
    expect(forkReads(w)).toEqual([]);
  });

  it("answers null for a fork the caller can't see", async () => {
    const w = forkWorld("hidden");
    const r = await gql(w, q("nameWithOwner isPrivate"), { id: PR_ID });
    expect(answerOf(r)).toEqual({
      data: { node: { isCrossRepository: true, headRepository: null } },
      errors: [],
    });
    bounded(r);
  });

  it("is a fork, and names its parent as the caller reads it", async () => {
    const w = forkWorld("seen");
    const r = await gql(
      w,
      '{ repository(owner:"mona",name:"pin"){ isFork parent{ nameWithOwner isPrivate description viewerPermission owner{ login } } } }',
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          isFork: true,
          parent: {
            nameWithOwner: "acceptance/pin",
            isPrivate: false,
            description: "The pin",
            viewerPermission: "WRITE",
            owner: { login: "acceptance" },
          },
        },
      },
      errors: [],
    });
    bounded(r);
    expect(w.sent.filter((s) => s.path === "/reads/readable")).toHaveLength(1);
  });

  it("answers no parent for one the caller can't read", async () => {
    const w = fakeWorld({
      repos: [FORK],
      repo: (s) =>
        s.name === "r" + String(FORK.id) && s.method === "GET" && s.path === "/"
          ? {
              status: 200,
              body: {
                ...FORK_VIEW,
                repo: { ...FORK_VIEW.repo, parentId: 999 },
              },
            }
          : undefined,
    });
    const r = await gql(
      w,
      '{ repository(owner:"mona",name:"pin"){ isFork parent{ nameWithOwner } } }',
    );
    expect(answerOf(r)).toEqual({
      data: { repository: { isFork: true, parent: null } },
      errors: [],
    });
    bounded(r);
  });

  it("is refused under a list, where its reads would grow with the list", async () => {
    const w = forkWorld("seen");
    const r = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ pullRequests(first:5){ nodes{ headRepository{ isPrivate } } } } }',
    );
    expect(JSON.stringify(r.body)).toContain("RESOURCE_LIMITS_EXCEEDED");
    expect(r.measured).toBe(0);
  });
});

describe("gh repo list, release list and view, pr view --json files, repo create in an org", () => {
  it("lists an owner's repositories as gh repo list asks: one Tenant read", async () => {
    const w = world();
    const LIST =
      "query RepositoryList($perPage:Int!,$endCursor:String,$privacy:RepositoryPrivacy,$fork:Boolean,$owner:String!) { repositoryOwner(login: $owner) { login repositories(first: $perPage, after: $endCursor, privacy: $privacy, isFork: $fork, ownerAffiliations: OWNER, orderBy: { field: PUSHED_AT, direction: DESC }) { nodes{nameWithOwner,description,isPrivate,isFork,isArchived,createdAt,pushedAt,visibility} totalCount pageInfo{hasNextPage,endCursor} } } }";
    const r = await gql(w, LIST, {
      owner: "acceptance",
      perPage: 30,
      privacy: "PRIVATE",
    });
    expect(answerOf(r)).toEqual({
      data: {
        repositoryOwner: {
          login: "acceptance",
          repositories: {
            nodes: [
              {
                nameWithOwner: "acceptance/pin",
                description: "The pin",
                isPrivate: true,
                isFork: false,
                isArchived: false,
                createdAt: "1970-01-01T00:00:00Z",
                pushedAt: "1970-01-01T00:00:00Z",
                visibility: "PRIVATE",
              },
            ],
            totalCount: 1,
            pageInfo: {
              hasNextPage: false,
              endCursor: expect.any(String) as unknown,
            },
          },
        },
      },
      errors: [],
    });
    bounded(r);
    const listed = w.sent.filter(
      (s) => s.to === "tenant" && s.path.startsWith("/directory/repos"),
    );
    expect(listed.map((s) => s.path)).toEqual([
      "/directory/repos?sort=pushed&direction=desc&ownerId=1&limit=30&privacy=private",
    ]);
    // The viewer's own (gh repo list with no owner), and an unknown login.
    bounded(
      await gql(
        w,
        LIST.replace(
          "repositoryOwner(login: $owner)",
          "repositoryOwner: viewer",
        ).replace(",$owner:String!", ""),
        { perPage: 30 },
      ),
    );
    const none = answerOf(await gql(w, LIST, { owner: "nobody", perPage: 30 }));
    expect(none.errors).toMatchObject([{ type: "NOT_FOUND" }]);
  });

  it("lists releases newest first, says which is the latest, and finds one by its tag", async () => {
    const w = world();
    const r = await gql(
      w,
      "query RepositoryReleaseList($direction:OrderDirection!$endCursor:String$name:String!$owner:String!$perPage:Int!){repository(owner: $owner, name: $name){releases(first: $perPage, orderBy: {field: CREATED_AT, direction: $direction}, after: $endCursor){nodes{name,tagName,isDraft,isLatest,isPrerelease,createdAt,publishedAt},pageInfo{hasNextPage,endCursor}}}}",
      { direction: "DESC", owner: "acceptance", name: "pin", perPage: 30 },
    );
    expect(answerOf(r).errors).toEqual([]);
    expect(answerOf(r).data).toMatchObject({
      repository: {
        releases: {
          nodes: [
            {
              tagName: "v2",
              isDraft: true,
              isLatest: false,
              publishedAt: null,
            },
            { tagName: "v1", isDraft: false, isLatest: true },
          ],
          pageInfo: { hasNextPage: false },
        },
      },
    });
    bounded(r);
    const one = await gql(
      w,
      "query RepositoryReleaseByTag($name:String!$owner:String!$tagName:String!){repository(owner: $owner, name: $name){release(tagName: $tagName){databaseId,isDraft,isLatest}}}",
      { owner: "acceptance", name: "pin", tagName: "v1" },
    );
    expect(answerOf(one).data).toEqual({
      repository: {
        release: { databaseId: 1, isDraft: false, isLatest: true },
      },
    });
    bounded(one);
    const missing = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ release(tagName:"v9"){ databaseId } } }',
    );
    expect(answerOf(missing)).toEqual({
      data: { repository: { release: null } },
      errors: [],
    });
    const asc = answerOf(
      await gql(
        w,
        '{ repository(owner:"acceptance",name:"pin"){ releases(first:1, orderBy:{field:CREATED_AT,direction:ASC}){ nodes{ tagName } } } }',
      ),
    );
    expect(JSON.stringify(asc.errors)).toContain("newest first");
  });

  it("gives a pull request's files a page at a time, as gh pr view --json files asks", async () => {
    const w = world();
    const r = await gql(
      w,
      "query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) {files(first: 100) {totalCount nodes {additions,deletions,path,changeType} pageInfo{hasNextPage}},id,number} } }",
      { owner: "acceptance", repo: "pin", pr_number: PULL.issue.number },
    );
    expect(answerOf(r).errors).toEqual([]);
    const files = (
      answerOf(r).data as {
        repository: {
          pullRequest: {
            files: {
              totalCount: number;
              nodes: { path: string; changeType: string }[];
              pageInfo: { hasNextPage: boolean };
            };
          };
        };
      }
    ).repository.pullRequest.files;
    expect(files.totalCount).toBe(31);
    expect(files.nodes).toHaveLength(31);
    expect(files.nodes[0]).toEqual({
      path: "f00",
      additions: 1,
      deletions: 1,
      changeType: "MODIFIED",
    });
    expect(files.pageInfo.hasNextPage).toBe(false);
    bounded(r);
  });

  it("lists a pull request's commits with their messages and authors, as gh pr view --json commits asks", async () => {
    const w = world();
    // gh 2.107's prCommits, as `gh pr view --json commits` sends it.
    const r = await gql(
      w,
      "query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) {commits(first: 100) {nodes {commit {authors(first:100) {nodes {name,email,user{id,login}}},messageHeadline,messageBody,oid,committedDate,authoredDate}}},id,number} } }",
      { owner: "acceptance", repo: "pin", pr_number: PULL.issue.number },
    );
    expect(answerOf(r).errors).toEqual([]);
    const nodes = (
      answerOf(r).data as {
        repository: {
          pullRequest: {
            commits: {
              nodes: {
                commit: {
                  oid: string;
                  messageHeadline: string;
                  messageBody: string;
                  committedDate: string;
                  authoredDate: string;
                  authors: { nodes: { name: string; email: string }[] };
                };
              }[];
            };
          };
        };
      }
    ).repository.pullRequest.commits.nodes.map((n) => n.commit);
    expect(nodes.map((c) => c.oid)).toEqual(["b".repeat(40), "c".repeat(40)]);
    // The fake's commits are at 1,700,000,000 ms, as the engine gives a time.
    expect(nodes[0]).toMatchObject({
      messageHeadline: "Pins b",
      messageBody: "",
      committedDate: "1970-01-20T16:13:20Z",
      authoredDate: "1970-01-20T16:13:20Z",
    });
    expect(nodes[1]?.messageHeadline).toBe("Pins c");
    expect(nodes[1]?.messageBody).toBe(
      "So the version holds.\n\nCo-authored-by: Hubot <hubot@example.com>",
    );
    const authors = nodes[1]?.authors.nodes ?? [];
    expect(authors.map((a) => [a.name, a.email])).toEqual([
      ["Mona", "mona@example.com"],
      ["Hubot", "hubot@example.com"],
    ]);
    // One read of the list, whatever the page.
    const compares = w.sent.filter((s) => s.path === "/code/compare");
    expect(compares.map((s) => s.body)).toMatchObject([
      { pull: PULL.issue.number, params: { perPage: 250 } },
    ]);
    bounded(r);

    // The head alone stays the pull's view's: gh's checks and status read no list.
    const head = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ pullRequest(number:' +
        String(PULL.issue.number) +
        "){ commits(last:1){ totalCount nodes{ commit{ oid } } } } } }",
    );
    expect(answerOf(head).errors).toEqual([]);
    expect(w.sent.filter((s) => s.path === "/code/compare")).toHaveLength(1);
    bounded(head);

    // A commit reached otherwise (a review's) has no list to answer from: said before any read.
    const elsewhere = answerOf(
      await gql(
        w,
        '{ repository(owner:"acceptance",name:"pin"){ pullRequest(number:' +
          String(PULL.issue.number) +
          "){ reviews(first:1){ nodes{ commit{ messageHeadline } } } } } }",
      ),
    );
    expect(JSON.stringify(elsewhere.errors)).toContain(
      "answered on a pull request's `commits`",
    );
  });

  it("creates in an organization gh names by its node id, and refuses another person's account", async () => {
    const w = world();
    const create = (ownerId: string) =>
      gql(
        w,
        "mutation RepositoryCreate($input: CreateRepositoryInput!) { createRepository(input: $input) { repository { id name owner { login } url } } }",
        { input: { name: "n", visibility: "PRIVATE", ownerId } },
      );
    const org = await create(btoa("O_1").replace(/=+$/, ""));
    bounded(org);
    expect(
      w.sent.findLast((s) => s.to === "repo-service" && s.path === "/repos")
        ?.body,
    ).toMatchObject({ owner: { id: 1 } });
    const other = answerOf(await create(btoa("U_2").replace(/=+$/, "")));
    expect(JSON.stringify(other.errors)).toContain("in an organization");
  });
});

describe("labels, milestones and assignees (gh issue create and edit)", () => {
  const LABEL_ID = nodeId("Label", PIN, LABEL.name);
  const MILESTONE_ID = nodeId("Milestone", PIN, MILESTONE.number);
  const MONA_ID = btoa("U_101").replace(/=+$/, "");
  const repoCalls = (w: FakeWorld) =>
    w.sent
      .filter((s) => s.to === "repo" && s.path !== "/")
      .map((s) => s.method + " " + s.path);

  it("lists a repository's labels and milestones, one read each when the page is the whole list", async () => {
    const w = world();
    const r = await gql(
      w,
      '{ repository(owner:"acceptance",name:"pin"){ labels(first:100,orderBy:{field:NAME,direction:ASC}){ totalCount nodes{ id name } pageInfo{ hasNextPage } } milestones(states:[OPEN],first:100){ totalCount nodes{ id title } } } }',
    );
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          labels: {
            totalCount: 1,
            nodes: [{ id: LABEL_ID, name: "bug" }],
            pageInfo: { hasNextPage: false },
          },
          milestones: {
            totalCount: 1,
            nodes: [{ id: MILESTONE_ID, title: "m1" }],
          },
        },
      },
      errors: [],
    });
    expect(repoCalls(w)).toEqual([
      "GET /labels?limit=100",
      "GET /milestones?state=open&limit=100",
    ]);
    bounded(r);
  });

  it("reads the total from the picker past the first page, and only when asked", async () => {
    const w = world();
    const after = await gql(
      w,
      'query($a:String){ repository(owner:"acceptance",name:"pin"){ labels(first:10,after:$a){ totalCount } } }',
      { a: btoa("L0:bug").replace(/=+$/, "") },
    );
    expect(answerOf(after).data).toEqual({
      repository: { labels: { totalCount: 1 } },
    });
    expect(repoCalls(w)).toEqual([
      "GET /labels?cursor=bug&limit=10",
      "GET /labels?q=&limit=1",
    ]);
    bounded(after);
  });

  it("answers gh label list: by when made, either way up, and by query with the count", async () => {
    // gh 2.107's LabelList, as it sends it (--sort created --order asc is its default).
    const LIST =
      "fragment label on Label{color,description,name} query LabelList($owner: String!, $repo: String!, $limit: Int!, $endCursor: String, $query: String, $orderBy: LabelOrder) { repository(owner: $owner, name: $repo) { labels(first: $limit, after: $endCursor, query: $query, orderBy: $orderBy) { totalCount, nodes { ...label } pageInfo { hasNextPage endCursor } } } }";
    const vars = (v: Record<string, unknown>) => ({
      owner: "acceptance",
      repo: "pin",
      limit: 30,
      ...v,
    });
    const w = world();
    const r = await gql(
      w,
      LIST,
      vars({ orderBy: { field: "CREATED_AT", direction: "ASC" }, query: null }),
    );
    expect(answerOf(r).data).toEqual({
      repository: {
        labels: {
          totalCount: 1,
          nodes: [
            { color: LABEL.color, description: LABEL.description, name: "bug" },
          ],
          pageInfo: {
            hasNextPage: false,
            endCursor: expect.any(String) as unknown,
          },
        },
      },
    });
    bounded(r);
    const desc = await gql(
      w,
      LIST,
      vars({ orderBy: { field: "NAME", direction: "DESC" } }),
    );
    bounded(desc);
    const found = await gql(
      w,
      LIST,
      vars({ orderBy: { field: "CREATED_AT", direction: "ASC" }, query: "bu" }),
    );
    expect(answerOf(found).data).toMatchObject({
      repository: { labels: { totalCount: 1, nodes: [{ name: "bug" }] } },
    });
    bounded(found);
    expect(repoCalls(w)).toEqual([
      "GET /labels?limit=30&sort=created&direction=asc",
      "GET /labels?limit=30&sort=name&direction=desc",
      "GET /labels?q=bu&limit=30",
    ]);
  });

  it("updates an issue in one PATCH: labels by name, assignees by account, the milestone by number", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($i:UpdateIssueInput!){ updateIssue(input:$i){ issue{ title labels(first:10){ nodes{ name } } assignedActors(first:10){ nodes{ __typename ...on User{ login } } } milestone{ title } } } }",
      {
        i: {
          id: ISSUE_ID,
          title: "T2",
          labelIds: [LABEL_ID],
          assigneeIds: [MONA_ID],
          milestoneId: MILESTONE_ID,
        },
      },
    );
    expect(answerOf(r)).toEqual({
      data: {
        updateIssue: {
          issue: {
            title: "T2",
            labels: { nodes: [{ name: "bug" }] },
            assignedActors: { nodes: [{ __typename: "User", login: "mona" }] },
            milestone: { title: "m1" },
          },
        },
      },
      errors: [],
    });
    const patches = w.sent.filter(
      (s) => s.to === "repo" && s.method === "PATCH",
    );
    expect(patches.map((s) => s.body)).toEqual([
      { title: "T2", labels: ["bug"], assignees: [101], milestone: 1 },
    ]);
    bounded(r);
  });

  it("clears the milestone for a null milestoneId, and leaves out what isn't given", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($id:ID!){ updateIssue(input:{id:$id,milestoneId:null}){ issue{ milestone{ title } } } }",
      { id: ISSUE_ID },
    );
    expect(answerOf(r).errors).toEqual([]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "PATCH")
        .map((s) => s.body),
    ).toEqual([{ milestone: null }]);
    bounded(r);
  });

  it("sets an issue's type by its node id, and takes it off with null, one PATCH each (updateIssueIssueType)", async () => {
    const w = world();
    const q =
      "mutation($i:UpdateIssueIssueTypeInput!){ updateIssueIssueType(input:$i){ issue{ issueType{ id name color isEnabled } } } }";
    const set = await gql(w, q, {
      i: { issueId: ISSUE_ID, issueTypeId: issueTypeNodeId("acceptance", 2) },
    });
    expect(answerOf(set)).toEqual({
      data: {
        updateIssueIssueType: {
          issue: {
            issueType: {
              id: issueTypeNodeId("acceptance", 2),
              name: "Bug",
              color: "RED",
              isEnabled: true,
            },
          },
        },
      },
      errors: [],
    });
    bounded(set);
    const off = await gql(w, q, {
      i: { issueId: ISSUE_ID, issueTypeId: null },
    });
    expect(answerOf(off).errors).toEqual([]);
    const other = await gql(w, q, {
      i: { issueId: ISSUE_ID, issueTypeId: issueTypeNodeId("elsewhere", 2) },
    });
    expect(JSON.stringify(answerOf(other).errors)).toContain("NOT_FOUND");
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "PATCH")
        .map((s) => s.body),
    ).toEqual([{ type: 2 }, { type: null }]);
  });

  it("refuses another repository's label, and an id that names no account, before any write", async () => {
    const w = world();
    const other = nodeId("Label", { ...PIN, id: 777, name: "other" }, "bug");
    for (const i of [
      { id: ISSUE_ID, labelIds: [other] },
      { id: ISSUE_ID, assigneeIds: ["nope"] },
    ]) {
      const r = await gql(
        w,
        "mutation($i:UpdateIssueInput!){ updateIssue(input:$i){ clientMutationId } }",
        { i },
      );
      expect(JSON.stringify(answerOf(r).errors)).toContain("NOT_FOUND");
    }
    expect(
      w.sent.filter((s) => s.to === "repo" && s.method === "PATCH"),
    ).toEqual([]);
  });

  it("edits and deletes a comment by its node id, one write each", async () => {
    const w = world();
    const id = nodeId("IssueComment", PIN, COMMENT.commentId);
    const edit = await gql(
      w,
      'mutation($id:ID!){ updateIssueComment(input:{id:$id,body:"edited"}){ issueComment{ body url } } }',
      { id },
    );
    expect(answerOf(edit).data).toEqual({
      updateIssueComment: {
        issueComment: {
          body: "edited",
          url:
            "http://localhost:7800/acceptance/pin/issues/" +
            String(COMMENT.issue) +
            "#issuecomment-" +
            String(COMMENT.commentId),
        },
      },
    });
    bounded(edit);
    const del = await gql(
      w,
      'mutation($id:ID!){ deleteIssueComment(input:{id:$id,clientMutationId:"x"}){ clientMutationId } }',
      { id },
    );
    expect(answerOf(del)).toEqual({
      data: { deleteIssueComment: { clientMutationId: "x" } },
      errors: [],
    });
    bounded(del);
    expect(repoCalls(w)).toEqual([
      "PATCH /issues/comments/" + String(COMMENT.commentId),
      "DELETE /issues/comments/" + String(COMMENT.commentId),
    ]);
  });

  it("locks with a reason and unlocks as gh does, the record's locked and activeLockReason after; a reason GitHub lacks is refused unwritten", async () => {
    const w = world();
    const lock = await gql(
      w,
      "mutation($input:LockLockableInput!){ lockLockable(input:$input){ lockedRecord{ locked activeLockReason } } }",
      { input: { lockableId: ISSUE_ID, lockReason: "SPAM" } },
    );
    expect(answerOf(lock).errors).toEqual([]);
    bounded(lock);
    const unlock = await gql(
      w,
      "mutation($input:UnlockLockableInput!){ unlockLockable(input:$input){ unlockedRecord{ locked } } }",
      { input: { lockableId: ISSUE_ID } },
    );
    expect(answerOf(unlock).errors).toEqual([]);
    bounded(unlock);
    const read = await gql(
      w,
      "query($id:ID!){ node(id:$id){ ...on Issue{ locked activeLockReason } } }",
      { id: ISSUE_ID },
    );
    expect(answerOf(read).errors).toEqual([]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.path === "/issues/1/lock")
        .map((s) => [s.method, s.body]),
    ).toEqual([
      ["PUT", { reason: "spam" }],
      ["DELETE", null],
    ]);
    const before = repoCalls(w).length;
    const odd = await gql(
      w,
      "mutation($input:LockLockableInput!){ lockLockable(input:$input){ clientMutationId } }",
      { input: { lockableId: ISSUE_ID, lockReason: "BORING" } },
    );
    expect(answerOf(odd).errors.length).toBe(1);
    expect(repoCalls(w).slice(before)).toEqual([]);
  });

  it("adds labels in one write, and removes them by reading and replacing, one write however many", async () => {
    const w = world();
    const add = await gql(
      w,
      "mutation($id:ID!,$l:[ID!]!){ addLabelsToLabelable(input:{labelableId:$id,labelIds:$l}){ labelable{ __typename ...on Issue{ labels(first:10){ nodes{ name } } } } } }",
      { id: ISSUE_ID, l: [LABEL_ID] },
    );
    expect(answerOf(add)).toEqual({
      data: {
        addLabelsToLabelable: {
          labelable: {
            __typename: "Issue",
            labels: { nodes: [{ name: "bug" }] },
          },
        },
      },
      errors: [],
    });
    bounded(add);
    const remove = await gql(
      w,
      "mutation($id:ID!,$l:[ID!]!){ removeLabelsFromLabelable(input:{labelableId:$id,labelIds:$l}){ __typename } }",
      { id: ISSUE_ID, l: [LABEL_ID] },
    );
    expect(answerOf(remove).errors).toEqual([]);
    bounded(remove);
    expect(repoCalls(w)).toEqual([
      "POST /issues/1/labels",
      "GET /issues/1",
      "PATCH /issues/1",
    ]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "PATCH")
        .map((s) => s.body),
    ).toEqual([
      { labels: ISSUE.labels.map((l) => l.name).filter((n) => n !== "bug") },
    ]);
  });

  it("replaces the assignees by login, a person's or an agent's owner/name, one directory batch and one write; refuses a login nobody has", async () => {
    const w = world();
    const r = await gql(
      w,
      'mutation($id:ID!){ replaceActorsForAssignable(input:{assignableId:$id,actorLogins:["mona","Acceptance-Agents/w"]}){ __typename } }',
      { id: ISSUE_ID },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "PATCH")
        .map((s) => s.body),
    ).toEqual([{ assignees: [101, 2 ** 40 + 1] }]);
    const none = await gql(
      w,
      'mutation($id:ID!){ replaceActorsForAssignable(input:{assignableId:$id,actorLogins:["nobody-here"]}){ __typename } }',
      { id: ISSUE_ID },
    );
    expect(JSON.stringify(answerOf(none).errors)).toContain("nobody-here");
    expect(
      w.sent.filter((s) => s.to === "repo" && s.method === "PATCH"),
    ).toHaveLength(1);
  });

  it("sends whom a body mentions, people as ids and the owner's teams by slug", async () => {
    const w = world();
    const said = "@mona and @acceptance/core, look";
    const r = await gql(
      w,
      "mutation($i:CreateIssueInput!){ createIssue(input:$i){ issue{ number } } }",
      {
        i: {
          repositoryId: nodeId("Repository", PIN),
          title: "meta",
          body: said,
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    const c = await gql(
      w,
      "mutation($i:AddCommentInput!){ addComment(input:$i){ clientMutationId } }",
      { i: { subjectId: ISSUE_ID, body: said } },
    );
    expect(answerOf(c).errors).toEqual([]);
    bounded(c);
    const told = { body: said, mentions: [101], mentionedTeams: ["core"] };
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "POST")
        .map((s) => s.body),
    ).toMatchObject([told, told]);
  });

  it("creates an issue with its assignees, labels and milestone in the one POST", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($i:CreateIssueInput!){ createIssue(input:$i){ issue{ number } } }",
      {
        i: {
          repositoryId: nodeId("Repository", PIN),
          title: "meta",
          labelIds: [LABEL_ID],
          assigneeIds: [MONA_ID],
          milestoneId: MILESTONE_ID,
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.method === "POST")
        .map((s) => s.body),
    ).toEqual([
      {
        title: "meta",
        body: "",
        labels: ["bug"],
        assignees: [101],
        milestone: 1,
      },
    ]);
    bounded(r);
  });
});

describe("a pull request's state, draft, fields and reviewers (gh pr ready, reopen, edit)", () => {
  const pullCalls = (w: FakeWorld) =>
    w.sent
      .filter((s) => s.to === "repo" && s.path !== "/")
      .map((s) => [s.method + " " + s.path, s.body]);
  const n = String(PULL.issue.number);

  it("reopens, converts to a draft and marks ready, one PATCH each", async () => {
    const w = world();
    for (const [m, want] of [
      ["reopenPullRequest", { state: "OPEN", isDraft: false }],
      ["convertPullRequestToDraft", { state: "CLOSED", isDraft: true }],
      ["markPullRequestReadyForReview", { state: "CLOSED", isDraft: false }],
    ] as const) {
      const r = await gql(
        w,
        "mutation($id:ID!){ " +
          m +
          "(input:{pullRequestId:$id}){ pullRequest{ state isDraft } } }",
        { id: PR_ID },
      );
      expect(answerOf(r)).toEqual({
        data: { [m]: { pullRequest: want } },
        errors: [],
      });
      bounded(r);
    }
    expect(pullCalls(w)).toEqual([
      ["PATCH /pulls/" + n, { state: "open" }],
      ["PATCH /pulls/" + n, { draft: true }],
      ["PATCH /pulls/" + n, { draft: false }],
    ]);
  });

  it("updates the base through the pull, then title and body through the issue part, and answers with both", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($i:UpdatePullRequestInput!){ updatePullRequest(input:$i){ pullRequest{ title } } }",
      {
        i: {
          pullRequestId: PR_ID,
          baseRefName: "main",
          title: "T2",
          body: "b2",
        },
      },
    );
    expect(answerOf(r)).toEqual({
      data: { updatePullRequest: { pullRequest: { title: "T2" } } },
      errors: [],
    });
    bounded(r);
    expect(pullCalls(w)).toEqual([
      ["PATCH /pulls/" + n, { base: { ref: "main", repoId: PIN.id } }],
      ["PATCH /issues/" + n, { title: "T2", body: "b2" }],
    ]);
  });

  it("writes nothing else when the repository refuses the base", async () => {
    const w = fakeWorld({
      repo: (sent) =>
        sent.method === "PATCH" && sent.path === "/pulls/" + n
          ? {
              status: 422,
              body: {
                type: "validation",
                message: "base branch nope doesn't exist",
              },
            }
          : graphqlRepo(sent),
    });
    const r = await gql(
      w,
      "mutation($i:UpdatePullRequestInput!){ updatePullRequest(input:$i){ clientMutationId } }",
      { i: { pullRequestId: PR_ID, baseRefName: "nope", title: "T2" } },
    );
    expect(JSON.stringify(answerOf(r).errors)).toContain("doesn't exist");
    expect(pullCalls(w)).toEqual([
      ["PATCH /pulls/" + n, { base: { ref: "nope", repoId: PIN.id } }],
    ]);
  });

  it("sets labels after create in one write (gh pr create --label), and state through the pull", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($i:UpdatePullRequestInput!){ updatePullRequest(input:$i){ pullRequest{ state } } }",
      {
        i: {
          pullRequestId: PR_ID,
          labelIds: [nodeId("Label", PIN, LABEL.name)],
          state: "CLOSED",
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(pullCalls(w)).toEqual([
      ["PATCH /pulls/" + n, { state: "closed" }],
      ["PATCH /issues/" + n, { labels: ["bug"] }],
    ]);
  });

  it("answers mergeStateStatus, reviewDecision and the base's rule from the pull's one view", async () => {
    const w = world();
    const r = await gql(
      w,
      'query{ repository(owner:"acceptance",name:"pin"){ pullRequest(number:' +
        n +
        "){ mergeStateStatus reviewDecision baseRef{ name branchProtectionRule{ requiresStrictStatusChecks requiredApprovingReviewCount } } } } }",
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(answerOf(r).data).toEqual({
      repository: {
        pullRequest: {
          mergeStateStatus: "CLEAN",
          reviewDecision: "REVIEW_REQUIRED",
          baseRef: {
            name: "main",
            branchProtectionRule: {
              requiresStrictStatusChecks: true,
              requiredApprovingReviewCount: 1,
            },
          },
        },
      },
    });
    expect(
      w.sent
        .filter((s) => s.to === "repo" && s.path.startsWith("/pulls"))
        .map((s) => s.path),
    ).toEqual(["/pulls/" + n + "/view"]);
  });

  it("updates a pull's branch as gh pr update-branch does: how far behind its base it is, then the update", async () => {
    const w = world();
    const asked = await gql(
      w,
      'query($h:String!){ repository(owner:"acceptance",name:"pin"){ pullRequest(number:' +
        n +
        "){ baseRef{ compare(headRef:$h){ aheadBy, behindBy, status } } } } }",
      { h: "topic" },
    );
    expect(answerOf(asked).errors).toEqual([]);
    bounded(asked);
    expect(JSON.stringify(answerOf(asked).data)).toContain(
      '"compare":{"aheadBy":2,"behindBy":0,"status":"AHEAD"}',
    );
    const r = await gql(
      w,
      "mutation($input:UpdatePullRequestBranchInput!){ updatePullRequestBranch(input:$input){ pullRequest{ id } } }",
      {
        input: {
          pullRequestId: PR_ID,
          expectedHeadOid: "e".repeat(40),
          updateMethod: "REBASE",
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(pullCalls(w)).toContainEqual([
      "PUT /pulls/" + n + "/update-branch",
      { method: "rebase", expected: "e".repeat(40) },
    ]);
  });

  it("replaces the requested reviewers by login: withdraws who goes, asks who's new", async () => {
    const w = world();
    const r = await gql(
      w,
      'mutation($id:ID!){ requestReviewsByLogin(input:{pullRequestId:$id,userLogins:["mona"],botLogins:[],teamSlugs:[],union:false}){ clientMutationId } }',
      { id: PR_ID },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(pullCalls(w)).toEqual([
      ["GET /pulls/" + n, null],
      ["DELETE /pulls/" + n + "/requested_reviewers", { reviewers: [ASKED] }],
      ["POST /pulls/" + n + "/requested_reviewers", { reviewers: [101] }],
    ]);
  });

  it("adds reviewers with union, an agent by owner/name even as gh sends it (a team slug), and refuses a team", async () => {
    const w = world();
    const r = await gql(
      w,
      'mutation($id:ID!){ requestReviewsByLogin(input:{pullRequestId:$id,teamSlugs:["acceptance-agents/w"],union:true}){ pullRequest{ number } } }',
      { id: PR_ID },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(pullCalls(w)).toEqual([
      [
        "POST /pulls/" + n + "/requested_reviewers",
        { reviewers: [2 ** 40 + 1] },
      ],
    ]);
    const teams = await gql(
      w,
      'mutation($id:ID!){ requestReviewsByLogin(input:{pullRequestId:$id,teamSlugs:["core"]}){ clientMutationId } }',
      { id: PR_ID },
    );
    expect(JSON.stringify(answerOf(teams).errors)).toContain("names none");
    expect(pullCalls(w)).toHaveLength(1);
  });
});

describe("POST /api/graphql refuses before any call", () => {
  const refusedBeforeCalls = async (
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<Gql> => {
    const w = world();
    const r = await gql(w, query, variables);
    expect(r.measured).toBe(0);
    return r;
  };

  it("a caller without a credential: 401", async () => {
    const w = world();
    const r = await gql(w, "{ viewer { login } }", {}, { auth: undefined });
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).toContain(
      "requires you to be authenticated",
    );
    expect(r.measured).toBe(0);
  });

  it("a bad credential: 401 Bad credentials", async () => {
    const w = world();
    const r = await gql(
      w,
      "{ viewer { login } }",
      {},
      { auth: "Bearer ghp_nope" },
    );
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).toContain("Bad credentials");
  });

  it("a credential longer than any token: 401 Bad credentials, and auth isn't asked", async () => {
    const w = world();
    const r = await gql(
      w,
      "{ viewer { login } }",
      {},
      { auth: "Bearer ghp_" + "x".repeat(300) },
    );
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).toContain("Bad credentials");
    expect(w.sent.filter((s) => s.to === "auth")).toEqual([]);
  });

  it("a query too deep, too wide, or paging past 100", async () => {
    const deep =
      '{ repository(owner:"a",name:"b"){' +
      " issue(number:1){ repository{ issue(number:1){ repository{ issue(number:1){ repository{ issue(number:1){ repository{ issue(number:1){ repository{ issue(number:1){ repository{ name } } } } } } } } } } } } } }";
    expect(JSON.stringify((await refusedBeforeCalls(deep)).body)).toContain(
      "MAX_DEPTH_EXCEEDED",
    );
    const wide =
      '{ repository(owner:"a",name:"b"){ issues(first:100){ nodes{ labels(first:100){ nodes{ name } } assignees(first:100){ nodes{ login } } comments(first:100){ nodes{ body } } } } } }';
    expect(JSON.stringify((await refusedBeforeCalls(wide)).body)).toMatch(
      /MAX_NODE_LIMIT_EXCEEDED|RESOURCE_LIMITS_EXCEEDED/,
    );
    const far =
      '{ repository(owner:"a",name:"b"){ issues(first:101){ nodes{ number } } } }';
    expect(JSON.stringify((await refusedBeforeCalls(far)).body)).toContain(
      "101",
    );
  });

  it("more than three repositories, or more calls than the bound", async () => {
    const four = ["a", "b", "c", "d"]
      .map((n) => `${n}: repository(owner:"o",name:"${n}"){ name }`)
      .join(" ");
    expect(
      JSON.stringify((await refusedBeforeCalls("{ " + four + " }")).body),
    ).toContain("RESOURCE_LIMITS_EXCEEDED");
    const many = [1, 2, 3, 4, 5, 6]
      .map((n) => `i${String(n)}: issue(number:${String(n)}){ title }`)
      .join(" ");
    const r = await refusedBeforeCalls(
      '{ repository(owner:"o",name:"r"){ ' + many + " } }",
    );
    expect(JSON.stringify(r.body)).toContain("RESOURCE_LIMITS_EXCEEDED");
    expect(r.planned).toBeGreaterThan(GRAPHQL_SUBREQUESTS);
  });

  it("a source under a list, which would grow with the list", async () => {
    const r = await refusedBeforeCalls(
      '{ repository(owner:"o",name:"r"){ pullRequests(first:5){ nodes{ reviews(first:1){ nodes{ state } } } } } }',
    );
    expect(JSON.stringify(r.body)).toContain("RESOURCE_LIMITS_EXCEEDED");
  });

  it("a body past 64 KiB: 413", async () => {
    const w = world();
    const r = await call(w, "POST", "/api/graphql", {
      auth: "Bearer " + w.accounts.admin.token,
      raw: JSON.stringify({
        query: "{ viewer { login } }",
        pad: "x".repeat(MAX_QUERY_BYTES),
      }),
    });
    expect(r.status).toBe(413);
    expect(w.subrequests()).toBe(0);
  });

  it("an invalid query or JSON", async () => {
    const invalid = await refusedBeforeCalls("{ viewer { nope } }");
    expect(JSON.stringify(invalid.body)).toContain("nope");
    const w = world();
    const r = await call(w, "POST", "/api/graphql", {
      auth: "Bearer " + w.accounts.admin.token,
      raw: "{",
    });
    expect(r.status).toBe(400);
    expect(w.subrequests()).toBe(0);
  });
});

describe("who a write @mentions", () => {
  const AGENT_W = 2 ** 40 + 1;
  const n = String(PULL.issue.number);
  const comment = "/issues/comments/" + String(COMMENT.commentId);
  const text = "@mona and @acceptance-agents/w, not @nobody";
  const REPO_ID = nodeId("Repository", PIN);
  const COMMENT_ID = nodeId("IssueComment", PIN, COMMENT.commentId);
  /** Each mutation that writes a text: its input around `body`, and the Repo's write it makes. */
  const writes: readonly [string, string, (body: string) => object, string][] =
    [
      [
        "createIssue",
        "CreateIssueInput",
        (body) => ({ repositoryId: REPO_ID, title: "t", body }),
        "POST /issues",
      ],
      [
        "addComment",
        "AddCommentInput",
        (body) => ({ subjectId: ISSUE_ID, body }),
        "POST /issues/1/comments",
      ],
      [
        "updateIssue",
        "UpdateIssueInput",
        (body) => ({ id: ISSUE_ID, body }),
        "PATCH /issues/1",
      ],
      [
        "updateIssueComment",
        "UpdateIssueCommentInput",
        (body) => ({ id: COMMENT_ID, body }),
        "PATCH " + comment,
      ],
      [
        "updatePullRequest",
        "UpdatePullRequestInput",
        (body) => ({ pullRequestId: PR_ID, body }),
        "PATCH /issues/" + n,
      ],
      [
        "addPullRequestReview",
        "AddPullRequestReviewInput",
        (body) => ({ pullRequestId: PR_ID, event: "COMMENT", body }),
        "POST /pulls/" + n + "/reviews",
      ],
    ];

  it.each(writes)(
    "%s tells the Repo their ids, for one more call than a text naming no one",
    async (mutation, input, of, call) => {
      const sent = async (body: string) => {
        const w = world();
        const r = await gql(
          w,
          `mutation($i:${input}!){ ${mutation}(input:$i){ clientMutationId } }`,
          { i: of(body) },
        );
        expect(answerOf(r).errors).toEqual([]);
        bounded(r);
        const wrote = w.sent.filter(
          (s) => s.to === "repo" && s.method + " " + s.path === call,
        );
        expect(wrote).toHaveLength(1);
        return {
          mentions: fieldOf(wrote[0]?.body, "mentions"),
          subrequests: r.measured,
        };
      };
      const named = await sent(text);
      expect(named.mentions).toEqual([101, AGENT_W]);
      const plain = await sent("no one here");
      expect(plain.mentions).toBeUndefined();
      expect(named.subrequests).toBe(plain.subrequests + 1);
    },
  );

  it("a review's line comments each tell theirs, in the review's one call", async () => {
    const w = world();
    const r = await gql(
      w,
      "mutation($i:AddPullRequestReviewInput!){ addPullRequestReview(input:$i){ clientMutationId } }",
      {
        i: {
          pullRequestId: PR_ID,
          event: "COMMENT",
          body: "See below",
          threads: [
            { path: "a", line: 1, body: "@mona?" },
            { path: "a", line: 2, body: "fine" },
            { path: "a", line: 3, body: "@acceptance-agents/w please" },
          ],
        },
      },
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    const review = w.sent.find(
      (s) => s.to === "repo" && s.path === "/pulls/" + n + "/reviews",
    );
    expect(fieldOf(review?.body, "mentions")).toBeUndefined();
    const comments = fieldOf(review?.body, "comments");
    expect(
      Array.isArray(comments)
        ? comments.map((c: unknown) => fieldOf(c, "mentions"))
        : comments,
    ).toEqual([[101], undefined, [AGENT_W]]);
  });
});

describe("issue dependencies", () => {
  it("answers what blocks an issue from one read, latest linked first or as orderBy says", async () => {
    const w = world();
    const r = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { blockedBy(first: 1) { totalCount nodes { number title state } } byAge: blockedBy(first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number } } blocking(first: 10) { totalCount } issueDependenciesSummary { blockedBy blocking totalBlockedBy totalBlocking } } } }',
    );
    bounded(r);
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issue: {
            blockedBy: {
              totalCount: 2,
              nodes: [{ number: 8, title: "Blocker 8", state: "OPEN" }],
            },
            byAge: { nodes: [{ number: 9 }, { number: 8 }] },
            blocking: { totalCount: 0 },
            issueDependenciesSummary: {
              blockedBy: 0,
              blocking: 0,
              totalBlockedBy: 0,
              totalBlocking: 0,
            },
          },
        },
      },
      errors: [],
    });
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path.endsWith("/family")),
    ).toHaveLength(1);
  });
});

describe("sub-issues (gh issue view)", () => {
  it("answers an issue's parent and sub-issues from one family read, and loads a sub-issue only for more", async () => {
    const w = world();
    const r = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { parent { number title state } subIssues(first: 10) { totalCount nodes { number title state stateReason } } subIssuesSummary { total completed percentCompleted } } } }',
    );
    bounded(r);
    expect(answerOf(r)).toEqual({
      data: {
        repository: {
          issue: {
            parent: { number: 7, title: "The epic", state: "OPEN" },
            subIssues: {
              totalCount: 2,
              nodes: [
                {
                  number: 8,
                  title: "One part",
                  state: "CLOSED",
                  stateReason: "COMPLETED",
                },
                {
                  number: 9,
                  title: "Another",
                  state: "OPEN",
                  stateReason: null,
                },
              ],
            },
            subIssuesSummary: { total: 2, completed: 1, percentCompleted: 50 },
          },
        },
      },
      errors: [],
    });
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path.endsWith("/family")),
    ).toHaveLength(1);
    // The parent's body isn't in its link: it loads the parent itself.
    const more = await gql(
      w,
      '{ repository(owner: "acceptance", name: "pin") { issue(number: 1) { parent { body } } } }',
    );
    bounded(more);
    expect(
      w.sent.filter((s) => s.to === "repo" && s.path === "/issues/7"),
    ).toHaveLength(1);
  });
});

describe("sub-issue mutations", () => {
  const sub = (n: number): string => nodeId("Issue", PIN, n);
  const add =
    "mutation($i:AddSubIssueInput!){ addSubIssue(input:$i){ clientMutationId issue{ number subIssuesSummary{ total } } subIssue{ id } } }";
  const writes = (w: FakeWorld) =>
    w.sent
      .filter((s) => s.to === "repo" && s.method !== "GET")
      .map((s) => [s.method, s.path, s.body]);

  it("adds a sub-issue by its id or its URL, one write on the parent each", async () => {
    const w = world();
    const byId = await gql(w, add, {
      i: { issueId: ISSUE_ID, subIssueId: sub(8), clientMutationId: "c" },
    });
    bounded(byId);
    expect(answerOf(byId).errors).toEqual([]);
    expect(answerOf(byId).data).toMatchObject({
      addSubIssue: {
        clientMutationId: "c",
        issue: { number: 1 },
        subIssue: { id: sub(8) },
      },
    });
    const byUrl = await gql(w, add, {
      i: {
        issueId: ISSUE_ID,
        subIssueUrl: "https://githost.test/Acceptance/pin/issues/9",
        replaceParent: true,
      },
    });
    bounded(byUrl);
    expect(answerOf(byUrl).errors).toEqual([]);
    expect(writes(w)).toEqual([
      [
        "POST",
        "/issues/1/sub_issues",
        { sub_issue_id: 8, replace_parent: false },
      ],
      [
        "POST",
        "/issues/1/sub_issues",
        { sub_issue_id: 9, replace_parent: true },
      ],
    ]);
  });

  it("removes a sub-issue, and moves one beside a sibling", async () => {
    const w = world();
    const gone = await gql(
      w,
      "mutation($i:RemoveSubIssueInput!){ removeSubIssue(input:$i){ issue{ number } subIssue{ id } } }",
      { i: { issueId: ISSUE_ID, subIssueId: sub(8) } },
    );
    bounded(gone);
    expect(answerOf(gone)).toEqual({
      data: {
        removeSubIssue: { issue: { number: 1 }, subIssue: { id: sub(8) } },
      },
      errors: [],
    });
    const move =
      "mutation($i:ReprioritizeSubIssueInput!){ reprioritizeSubIssue(input:$i){ issue{ number } } }";
    const moved = await gql(w, move, {
      i: { issueId: ISSUE_ID, subIssueId: sub(8), afterId: sub(9) },
    });
    bounded(moved);
    expect(answerOf(moved).errors).toEqual([]);
    expect(writes(w)).toEqual([
      ["DELETE", "/issues/1/sub_issue", { sub_issue_id: 8 }],
      [
        "PATCH",
        "/issues/1/sub_issues/priority",
        { sub_issue_id: 8, after_id: 9 },
      ],
    ]);
  });

  it("refuses another repository's issue, and an input that doesn't say which, before any write", async () => {
    const w = world();
    const move =
      "mutation($i:ReprioritizeSubIssueInput!){ reprioritizeSubIssue(input:$i){ clientMutationId } }";
    for (const [q, i, says] of [
      [
        add,
        {
          issueId: ISSUE_ID,
          subIssueUrl: "https://githost.test/acceptance/other/issues/8",
        },
        "parent's repository only",
      ],
      [
        add,
        { issueId: ISSUE_ID, subIssueUrl: "https://githost.test/acceptance" },
        "isn't an issue's URL",
      ],
      [add, { issueId: ISSUE_ID }, "one of subIssueId and subIssueUrl"],
      [
        move,
        { issueId: ISSUE_ID, subIssueId: sub(8) },
        "one of afterId and beforeId",
      ],
    ] as const) {
      const r = await gql(w, q, { i });
      expect(JSON.stringify(answerOf(r).errors)).toContain(says);
    }
    expect(writes(w)).toEqual([]);
  });
});

describe("search, and gh pr status", () => {
  const n = PULL.issue.number;
  const entry = (kind: "issue" | "pull", number: number) => ({
    repoId: PIN.id,
    kind,
    number,
  });
  /** A world whose merged reviews find pull `n` (and issue 1 when the search isn't for pulls alone). */
  const finding = (more: Record<string, unknown> = {}): FakeWorld =>
    fakeWorld({
      repo: graphqlRepo,
      service: (s) => {
        if (!s.path.startsWith("/reads/reviews?")) return undefined;
        const pulls = s.path.includes("kind=pull");
        const reviews = pulls
          ? [entry("pull", n)]
          : [entry("issue", 1), entry("pull", n)];
        return {
          status: 200,
          body: {
            reviews,
            cursor: null,
            total: { count: reviews.length, capped: false },
            ...more,
          },
        };
      },
      project: graphqlProject,
      tenant: graphqlTenant,
    });
  const reads = (w: FakeWorld, start: string): string[] =>
    w.sent.filter((s) => s.path.startsWith(start)).map((s) => s.path);
  const PR = `fragment pr on PullRequest{number title state url isDraft isCrossRepository headRefName headRepositoryOwner{id login ...on User{name}} mergeStateStatus baseRef{branchProtectionRule{requiresStrictStatusChecks}} autoMergeRequest{mergeMethod enabledBy{login}} statusCheckRollup: commits(last: 1){nodes{commit{statusCheckRollup{contexts{checkRunCount checkRunCountsByState{state count} statusContextCount statusContextCountsByState{state count}}}}}}}
    fragment prWithReviews on PullRequest{...pr reviewDecision latestReviews(first: 100){nodes{author{login} authorAssociation submittedAt body state}}}`;
  const SEARCHES = `viewerCreated: search(query: $mine, type: ISSUE, first: $per_page){ totalCount: issueCount edges{ node{ ...prWithReviews } } }
    reviewRequested: search(query: $asked, type: ISSUE, first: $per_page){ totalCount: issueCount edges{ node{ ...pr } } }`;
  const vars = {
    mine: "repo:acceptance/pin state:open is:pr author:mona",
    asked: "repo:acceptance/pin state:open review-requested:mona",
  };

  it("gh pr status, its branch's pulls by name: each list's pulls with their status, in one read a list", async () => {
    const w = finding();
    const r = await gql(
      w,
      PR +
        ` query PullRequestStatus($mine: String!, $asked: String!, $per_page: Int = 10){
          repository(owner: "acceptance", name: "pin"){ defaultBranchRef{ name }
            pullRequests(headRefName: "feature", first: $per_page, orderBy: {field: CREATED_AT, direction: DESC}){ totalCount edges{ node{ ...prWithReviews } } } } ` +
        SEARCHES +
        " }",
      vars,
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    const node = {
      number: n,
      mergeStateStatus: "CLEAN",
      baseRef: { branchProtectionRule: { requiresStrictStatusChecks: true } },
      statusCheckRollup: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                contexts: {
                  checkRunCount: 1,
                  checkRunCountsByState: [{ state: "FAILURE", count: 1 }],
                },
              },
            },
          },
        ],
      },
    };
    const reviewed = {
      ...node,
      reviewDecision: "REVIEW_REQUIRED",
      latestReviews: { nodes: [{ state: "APPROVED" }] },
    };
    expect(answerOf(r).data).toMatchObject({
      repository: { pullRequests: { edges: [{ node: reviewed }] } },
      viewerCreated: { totalCount: 1, edges: [{ node: reviewed }] },
      reviewRequested: { totalCount: 1, edges: [{ node }] },
    });
    // The branch's list, and both searches' pulls together; no view, no merge box.
    expect(reads(w, "/pulls")).toHaveLength(2);
    expect(reads(w, "/pulls").every((p) => p.includes("status=true"))).toBe(
      true,
    );
  });

  it("gh pr status on a branch that tracks a pull by number stays within the bound", async () => {
    const w = finding();
    const r = await gql(
      w,
      PR +
        ` query PullRequestStatus($mine: String!, $asked: String!, $per_page: Int = 10){
          repository(owner: "acceptance", name: "pin"){ defaultBranchRef{ name }
            pullRequest(number: ${String(n)}){ ...prWithReviews baseRef{ branchProtectionRule{ requiredApprovingReviewCount } } } } ` +
        SEARCHES +
        " }",
      vars,
    );
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(answerOf(r).data).toMatchObject({
      repository: {
        pullRequest: {
          number: n,
          baseRef: {
            branchProtectionRule: {
              requiresStrictStatusChecks: true,
              requiredApprovingReviewCount: 1,
            },
          },
        },
      },
    });
  });

  it("gh issue list and gh pr list --search: what a search finds, and the cursor of what's next", async () => {
    const w = finding({ cursor: "c1", total: { count: 7, capped: false } });
    const q =
      "query($q: String!, $after: String){ search(query: $q, type: ISSUE, last: 30, after: $after){ issueCount nodes{ __typename ... on Issue{ number title } ... on PullRequest{ number headRefName } } pageInfo{ hasNextPage endCursor } } }";
    const r = await gql(w, q, { q: "repo:acceptance/pin state:open words" });
    expect(answerOf(r).errors).toEqual([]);
    bounded(r);
    expect(answerOf(r).data).toMatchObject({
      search: {
        issueCount: 7,
        nodes: [
          { __typename: "Issue", number: 1 },
          { __typename: "PullRequest", number: n },
        ],
        pageInfo: { hasNextPage: true, endCursor: "S7:c1" },
      },
    });
    const next = finding({ total: undefined });
    const r2 = await gql(next, q, {
      q: "repo:acceptance/pin state:open words",
      after: "S7:c1",
    });
    expect(answerOf(r2).errors).toEqual([]);
    expect(answerOf(r2).data).toMatchObject({ search: { issueCount: 7 } });
    expect(reads(next, "/reads/reviews")[0]).toContain("cursor=c1");
  });

  it("finds nothing for a login nobody has, with no search made", async () => {
    const w = finding();
    const r = await gql(
      w,
      '{ search(query: "repo:acceptance/pin author:nobody-here", type: ISSUE, first: 10){ issueCount nodes{ __typename } } }',
    );
    expect(answerOf(r)).toEqual({
      data: { search: { issueCount: 0, nodes: [] } },
      errors: [],
    });
    expect(reads(w, "/reads/reviews")).toEqual([]);
  });

  it("says when the token can't read what was searched, not that there's none", async () => {
    const r = await gql(
      finding({ withheld: ["issues"] }),
      '{ search(query: "repo:acceptance/pin x", type: ISSUE, first: 10){ issueCount } }',
    );
    expect(answerOf(r).errors).toEqual([
      expect.objectContaining({ type: "FORBIDDEN" }),
    ]);
  });

  it.each([
    [
      "no repository",
      '{ search(query: "x", type: ISSUE, first: 5){ issueCount } }',
      "one repository",
    ],
    [
      "two repositories",
      '{ search(query: "repo:a/b repo:a/c", type: ISSUE, first: 5){ issueCount } }',
      "one repository",
    ],
    [
      "a qualifier it can't apply",
      '{ search(query: "repo:a/b reason:completed", type: ISSUE, first: 5){ issueCount } }',
      "reason:completed",
    ],
    [
      "the status of more than 30 pulls",
      '{ repository(owner:"a",name:"b"){ pullRequests(first: 31){ nodes{ mergeStateStatus } } } }',
      "at most 30",
    ],
    [
      "each listed pull's contexts",
      '{ repository(owner:"a",name:"b"){ pullRequests(first: 5){ nodes{ commits(last: 1){ nodes{ commit{ statusCheckRollup{ contexts(first: 5){ nodes{ __typename } } } } } } } } } }',
      "counts",
    ],
    [
      "the default branch's rule",
      '{ repository(owner:"a",name:"b"){ defaultBranchRef{ branchProtectionRule{ requiresStrictStatusChecks } } } }',
      "baseRef",
    ],
  ])("refuses %s before any call", async (_what, query, says) => {
    const w = finding();
    const r = await gql(w, query);
    expect(r.measured).toBe(0);
    expect(JSON.stringify(answerOf(r).errors)).toContain(says);
  });
});

describe("projectsV2: an owner's and a repository's Projects (listedProjects)", () => {
  // mona's Projects in the fake directory: 1 Board, 2 Secret plans (private, linked to
  // acceptance/pin), 3 Old road (closed), 4 Alpha. acceptance's 1 is linked to pin too.
  const outside = (): FakeWorld =>
    fakeWorld({
      repo: graphqlRepo,
      project: graphqlProject,
      tenant: (s) =>
        s.path === "/projects/standing"
          ? { status: 200, body: { standing: "outside" } }
          : graphqlTenant(s),
    });
  const hubot = (w: FakeWorld) => ({
    auth: "Bearer " + w.accounts.person.token,
  });
  const listed = async (
    w: FakeWorld,
    args: string,
    as?: { readonly auth: string },
  ) => {
    const r = await gql(
      w,
      `{ user(login:"mona"){ projectsV2(${args}){ totalCount nodes{ number closed } pageInfo{ hasNextPage endCursor } } } }`,
      {},
      as,
    );
    bounded(r);
    const { data, errors } = answerOf(r);
    expect(errors).toEqual([]);
    const c = (
      data as {
        user: {
          projectsV2: {
            totalCount: number;
            nodes: { number: number; closed: boolean }[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        };
      }
    ).user.projectsV2;
    return {
      numbers: c.nodes.map((n) => n.number),
      closed: c.nodes.filter((n) => n.closed).map((n) => n.number),
      total: c.totalCount,
      page: c.pageInfo,
    };
  };

  it("lists open and closed together, newest number first by default, as GitHub does", async () => {
    const w = world();
    const got = await listed(w, "first: 10");
    expect(got.numbers).toEqual([4, 3, 2, 1]);
    expect(got.closed).toEqual([3]);
    expect(got.total).toBe(4);
    // The owner asking: its own Projects, no Tenant asked.
    expect(w.sent.filter((s) => s.to === "tenant")).toEqual([]);
  });

  it.each([
    ["NUMBER", "ASC", [1, 2, 3, 4]],
    ["NUMBER", "DESC", [4, 3, 2, 1]],
    // Alpha, Board, Old road, Secret plans.
    ["TITLE", "ASC", [4, 1, 3, 2]],
    ["TITLE", "DESC", [2, 3, 1, 4]],
    ["UPDATED_AT", "DESC", [2, 4, 3, 1]],
    ["CREATED_AT", "ASC", [1, 2, 3, 4]],
  ] as const)("honors orderBy %s %s", async (field, direction, numbers) => {
    const got = await listed(
      world(),
      `first: 10, orderBy: {field: ${field}, direction: ${direction}}`,
    );
    expect(got.numbers).toEqual(numbers);
  });

  it("pages forward with no Project repeated or lost, in any order", async () => {
    for (const [order, all] of [
      ["", [4, 3, 2, 1]],
      [", orderBy: {field: TITLE, direction: ASC}", [4, 1, 3, 2]],
    ] as const) {
      const w = world();
      const one = await listed(w, "first: 3" + order);
      expect(one.page.hasNextPage).toBe(true);
      const two = await listed(
        w,
        `first: 3, after: "${String(one.page.endCursor)}"` + order,
      );
      expect(two.page.hasNextPage).toBe(false);
      expect([...one.numbers, ...two.numbers]).toEqual(all);
    }
  });

  it("refuses a cursor from the list before it took an order, rather than answer another page", async () => {
    const w = world();
    const r = await gql(
      w,
      `{ user(login:"mona"){ projectsV2(first: 2, after: "${btoa("P3").replace(/=+$/, "")}"){ nodes{ number } } } }`,
    );
    expect(JSON.stringify(answerOf(r).errors)).toContain(
      "cursor from an older list of Projects",
    );
  });

  it("hides a private Project from a stranger, and shows it to its owner", async () => {
    const w = outside();
    const stranger = await listed(w, "first: 10", hubot(w));
    expect(stranger.numbers).toEqual([4, 3, 1]);
    expect(stranger.total).toBe(3);
    // hubot asked mona's Tenant, which said outside.
    expect(w.sent.filter((s) => s.to === "tenant").length).toBe(1);
    expect((await listed(w, "first: 10")).numbers).toEqual([4, 3, 2, 1]);
  });

  it("lists a repository's linked Projects: another owner's private one to that owner alone", async () => {
    const repoList = async (w: FakeWorld, as?: { readonly auth: string }) => {
      const r = await gql(
        w,
        '{ repository(owner:"acceptance",name:"pin"){ projectsV2(first: 10){ totalCount nodes{ title } } } }',
        {},
        as,
      );
      bounded(r);
      expect(answerOf(r).errors).toEqual([]);
      return JSON.stringify(answerOf(r).data);
    };
    const w = outside();
    // mona isn't inside acceptance here, but Secret plans is her own.
    expect(await repoList(w)).toContain("Secret plans");
    expect(await repoList(w, hubot(w))).not.toContain("Secret plans");
    expect(await repoList(w, hubot(w))).toContain('"totalCount":1');
  });
});
