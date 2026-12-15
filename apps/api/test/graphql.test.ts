// POST /api/graphql through api, against the fakes (test/fakes.ts): every gh text plans within
// the route's bound; what a query makes is counted (the fakes' calls and the limiters' charges) and
// held at or under its plan (x-githost-graphql-plan) and the route's bound; and what's refused is
// refused before any call. What each Domain answers is its own, tested in repo.
import { describe, expect, it } from "vitest";
import { getOperationAST, parse } from "graphql";
import { nodeId } from "@githost/github-shapes/ids";
import * as RestPulls from "@githost/rest/pulls";
import * as RestRepos from "@githost/rest/repos";
import type * as Ci from "@githost/repo/ci";
import type * as Issues from "@githost/repo/issues";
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
  logExpiresAt: null,
  workflowName: "CI",
  runEvent: "pull_request",
  summaryBytes: null,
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
const VIEW: Pulls.View = {
  pull: PULL_VAL,
  reviews: { items: [REVIEW], next: null },
  comments: { items: [COMMENT], next: null },
  commentsLast: [COMMENT],
  rollup: ROLLUP,
  required: ["build"],
};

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
      body: { items: [PULL], next: null, counts: { open: 1, closed: 0 } },
    };
  if (s.method === "PATCH" && path === pull)
    return {
      status: 200,
      body: { ...PULL_VAL, issue: { ...PULL.issue, state: "closed" } },
    };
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

const world = (): FakeWorld => fakeWorld({ repo: graphqlRepo });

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
const ISSUE_ID = nodeId("Issue", PIN, 1);

/** A gh text's variable, pointed at acceptance/pin: its node ids, at any depth. */
function pinned(x: unknown): unknown {
  if (typeof x === "string") {
    if (/^PR_/.test(x)) return PR_ID;
    if (/^I_/.test(x)) return ISSUE_ID;
    if (/^R_/.test(x)) return nodeId("Repository", PIN);
    return x;
  }
  if (Array.isArray(x)) return x.map(pinned);
  if (typeof x === "object" && x !== null)
    return Object.fromEntries(
      Object.entries(x).map(([k, v]) => [k, pinned(v)]),
    );
  return x;
}

/** A gh text's variables, pointed at acceptance/pin: its repository names and node ids. */
function onPin(v: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === "owner") out[k] = PIN.owner;
    else if (k === "repo" || k === "name") out[k] = PIN.name;
    else if (k === "pr_number" || k === "number") out[k] = PULL.issue.number;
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
      const r = await gql(w, g.query, onPin(g.variables));
      expect(r.status).toBe(200);
      bounded(r);
      // Answered on acceptance/pin's data, with nothing refused.
      expect(answerOf(r).errors).toEqual([]);
    });
});

describe("the plan's sources", () => {
  it("charge what the rest functions they call may make (their BOUNDS)", () => {
    expect([
      sourceOf("createPullRequest").cost,
      sourceOf("createRepository").cost,
    ]).toEqual([
      RestPulls.BOUNDS.openStoredPull,
      RestRepos.BOUNDS.createUserRepo,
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
