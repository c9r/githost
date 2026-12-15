// /api/graphql (docs/api/graphql.md, "GraphQL"): gh 2.107.0's operations end to end, in GitHub's shapes,
// as writers, a reader and an outsider, and the subrequest audit. Every GraphQL answer must
// carry the gateway's measured count (x-githost-subrequests) and the plan's worst case
// (x-githost-graphql-plan): measured ≤ plan ≤ 16 on every request, and each operation's plan
// within its ceiling below at the worst cases driven here (a full page of 100 issues with labels,
// 100 comments, 40 check runs and 20 status contexts on a head, 20 reviews). An operation with no
// ceiling fails: audit it, then add it. The texts are gh's (program repo
// projects/platform/gh/catalog-draft.json; tests/gh/catalog.json records them from the wire).
import { unthrottle } from "./unthrottle.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { must, type Helpers, type Principal, type Resp } from "./types.ts";
import { defaultOrder } from "./order.ts";
import { GRAPHQL_CEILINGS } from "../../apps/gateway/src/api/graphql/ceilings.ts";

export { GRAPHQL_CEILINGS };

// The shapes the checks read (GraphQL answers `{ data?, errors? }`; `D` is the query's data).
interface Gql<D> {
  data?: D;
  errors?: { type?: string; path?: string[]; message: string }[];
}
interface Page<T> {
  totalCount: number;
  nodes: T[];
  pageInfo: {
    hasNextPage: boolean;
    hasPreviousPage?: boolean;
    endCursor: string | null;
  };
}
interface RepoId {
  repository: { id: string };
}
interface Comment {
  body: string;
}
interface IssueView {
  repository: {
    issue: {
      __typename: string;
      comments: Page<Comment>;
      subIssues: { totalCount: number };
    };
  };
}
interface IssueRef {
  repository: { issue: { id: string } };
}
interface Ctx {
  __typename: string;
  name?: string;
  context?: string;
  isRequired?: boolean;
}
interface Rollup {
  nodes: { commit: { statusCheckRollup: { contexts: { nodes: Ctx[] } } } }[];
}
interface PrView {
  repository: {
    pullRequest: {
      state: string;
      mergeable: string;
      comments: { totalCount: number };
      reviews: { totalCount: number };
      commits: { totalCount: number };
      statusCheckRollup: Rollup;
      autoMergeRequest?: {
        mergeMethod: string;
        enabledBy?: { login: string };
      } | null;
    };
  };
}
interface MergeRef {
  repository: {
    pullRequest: {
      id: string;
      mergeStateStatus: string;
      headRefOid: string;
      commits: { nodes: { commit: { oid: string } }[] };
    };
  };
}
interface PrCreated {
  createPullRequest: { pullRequest: { url: string } };
}
interface CommitStatus {
  url: string;
  repository: { full_name: string };
  commit_url: string;
}
interface PullView {
  comments: { body: unknown };
  reviews: { body: unknown };
  check_runs: unknown;
  status: CommitStatus;
  pull: {
    body: { head: { sha: string }; mergeable: unknown; comments: unknown };
  };
  required_checks: { context: string }[];
}
interface Login {
  user: { login: string };
}
/** A REST object with the GraphQL id it carries (node_id), and the fields the node-id check reads. */
interface RestNode {
  node_id: string;
  number: number;
  id: number;
  check_suite: { id: number };
}
/** The ids GraphQL gives a pull request and what hangs on it (the node-id check). */
interface PrIds {
  repository: {
    pullRequest: {
      id: string;
      milestone: { id: string } | null;
      labels: { nodes: { id: string; name: string }[] };
      comments: { nodes: { id: string }[] };
      reviews: { nodes: { id: string }[] };
      commits: {
        nodes: {
          commit: {
            statusCheckRollup: {
              contexts: {
                nodes: (Ctx & { id: string; checkSuite?: { id: string } })[];
              };
            };
          };
        }[];
      };
    };
  };
}

const OP = /(?:^|[\s}])(?:query|mutation)\s+([A-Za-z_][A-Za-z0-9_]*)/;

export async function graphqlChecks(t: Helpers) {
  const { check, ok, call, git, eq, bearer, remote, mk, tmp, R } = t;
  const expect: Helpers["expect"] = t.expect;
  const measured: Record<
    string,
    { plan: number; used: number; over: string[] }
  > = {}; // op → { plan, used, worst }
  const missing: string[] = [];
  const G = `gql-${R}`;
  const [alice, bob, rita, oscar] = [
    await mk("gqa"),
    await mk("gqb"),
    await mk("gqr"),
    await mk("gqo"),
  ];
  await ok("POST", "/api/repos", {
    body: { name: G, writers: [alice.name, bob.name], readers: [rita.name] },
  });
  const v3 = (p: string) => `/api/v3/repos/acceptance/${G}${p}`;
  const token = (a: { token: string }) => `token ${a.token}`;

  /** POST /api/graphql as gh sends it (no operationName in the body); records the audit. */
  async function gql<D = unknown>(
    a: Principal | null,
    query: string,
    variables: Record<string, unknown> | null = null,
    name: string | null = null,
  ) {
    const r = await call<Gql<D>>("POST", "/api/graphql", {
      ...(a !== null ? { auth: token(a) } : {}),
      body: { query, variables },
    });
    const op = name ?? OP.exec(query)?.[1] ?? "(anonymous)";
    const used = r.headers.get("x-githost-subrequests");
    const plan = r.headers.get("x-githost-graphql-plan");
    if (used === null) missing.push(`${op}: no x-githost-subrequests`);
    if (r.status === 200 && plan === null)
      missing.push(`${op}: no x-githost-graphql-plan`);
    // Refused before execution (no data): no call made; the refusal checks hold those to 0.
    if (r.status === 200 && plan !== null && r.json.data !== undefined) {
      const m = (measured[op] ??= { plan: 0, used: 0, over: [] });
      m.plan = Math.max(m.plan, Number(plan));
      m.used = Math.max(m.used, Number(used));
      if (Number(used) > Number(plan)) m.over.push(`${used} > plan ${plan}`);
    }
    return r;
  }
  const data = <D>(r: Resp<Gql<D>>, what: string): D => {
    expect(
      r.status === 200,
      `${what}: HTTP ${r.status} ${r.text.slice(0, 300)}`,
    );
    expect(
      r.json.errors === undefined,
      `${what}: errors ${String(JSON.stringify(r.json.errors)).slice(0, 400)}`,
    );
    return r.json.data!;
  };

  // gh 2.107.0's texts (whitespace as gh sends them doesn't matter to the server).
  const Q = {
    repoView: `query RepositoryInfo($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {name,owner{id,login},description} }`,
    repoClone: `fragment repo on Repository { id databaseId name owner { login } sshUrl hasIssuesEnabled description hasWikiEnabled viewerPermission defaultBranchRef { name } } query RepositoryInfo($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ...repo parent { ...repo } mergeCommitAllowed rebaseMergeAllowed squashMergeAllowed } }`,
    repoCreate: `mutation RepositoryCreate($input: CreateRepositoryInput!) { createRepository(input: $input) { repository { id name owner { login } url } } }`,
    issueRepo: `query IssueRepositoryInfo($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id databaseId name owner { login } hasIssuesEnabled viewerPermission } }`,
    issueCreate: `mutation IssueCreate($input: CreateIssueInput!) { createIssue(input: $input) { issue { id url } } }`,
    issueList: `fragment issue on Issue {number,title,url,state,updatedAt,labels(first:100){nodes{id,name,description,color},totalCount},stateReason} query IssueList($owner: String!, $repo: String!, $limit: Int, $endCursor: String, $states: [IssueState!] = OPEN, $assignee: String, $author: String, $mention: String) { repository(owner: $owner, name: $repo) { hasIssuesEnabled issues(first: $limit, after: $endCursor, orderBy: {field: CREATED_AT, direction: DESC}, states: $states, filterBy: {assignee: $assignee, createdBy: $author, mentioned: $mention}) { totalCount nodes { ...issue } pageInfo { hasNextPage endCursor } } } }`,
    issueView: (comments: string) =>
      `query IssueByNumber($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { hasIssuesEnabled issue: issueOrPullRequest(number: $number) { __typename ...on Issue{number,url,state,createdAt,title,body,author{login,...on User{id,name}},milestone{number,title,description,dueOn},assignees(first:100){nodes{id,login,name,databaseId},totalCount},labels(first:100){nodes{id,name,description,color},totalCount},reactionGroups{content,users{totalCount}},${comments},stateReason,issueType{id,name,description,color},parent{id,number,title,url,state,repository{nameWithOwner}},subIssues(first:100){nodes{id,number,title,url,state,repository{nameWithOwner}},totalCount},subIssuesSummary{total,completed,percentCompleted},blockedBy(first:50){nodes{id,number,title,url,state,repository{nameWithOwner}},totalCount},blocking(first:50){nodes{id,number,title,url,state,repository{nameWithOwner}},totalCount},id} ...on PullRequest{number,url,state,createdAt,title,body,author{login,...on User{id,name}},milestone{number,title,description,dueOn},assignees(first:100){nodes{id,login,name,databaseId},totalCount},labels(first:100){nodes{id,name,description,color},totalCount},reactionGroups{content,users{totalCount}},${comments},id} } } }`,
    lastComment: `comments(last: 1) {nodes {author{login,...on User{id,name}},authorAssociation,body,createdAt,includesCreatedEdit,isMinimized,minimizedReason,reactionGroups{content,users{totalCount}}},totalCount}`,
    allComments: `comments(first: 100) {nodes {id,author{login,...on User{id,name}},authorAssociation,body,createdAt,includesCreatedEdit,isMinimized,minimizedReason,reactionGroups{content,users{totalCount}},url,viewerDidAuthor},pageInfo{hasNextPage,endCursor},totalCount}`,
    issueRef: `query IssueByNumber($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { hasIssuesEnabled issue: issueOrPullRequest(number: $number) { __typename ...on Issue{id,number,title,state} ...on PullRequest{id,number,title,state} } } }`,
    issueProjects: `query IssueProjectItems($endCursor:String$name:String!$number:Int!$owner:String!){repository(owner: $owner, name: $name){issue(number: $number){projectItems(first: 100, after: $endCursor){totalCount,nodes{id,project{id,title},status:fieldValueByName(name: "Status"){... on ProjectV2ItemFieldSingleSelectValue{optionId,name}}},pageInfo{hasNextPage,endCursor}}}}}`,
    comment: `mutation CommentCreate($input:AddCommentInput!){addComment(input: $input){commentEdge{node{url}}}}`,
    close: `mutation IssueClose($input:CloseIssueInput!){closeIssue(input: $input){issue{id}}}`,
    forBranch: `query PullRequestForBranch($owner: String!, $repo: String!, $headRefName: String!, $states: [PullRequestState!]) { repository(owner: $owner, name: $repo) { pullRequests(headRefName: $headRefName, states: $states, first: 30, orderBy: { field: CREATED_AT, direction: DESC }) { nodes {url,id,number,state,baseRefName,headRefName,isCrossRepository,headRepositoryOwner{id,login,...on User{name}}} } defaultBranchRef { name } } }`,
    prCreate: `mutation PullRequestCreate($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { id url } } }`,
    prList: `fragment pr on PullRequest{number,title,state,url,headRefName,headRepositoryOwner{id,login,...on User{name}},isCrossRepository,isDraft,createdAt} query PullRequestList( $owner: String!, $repo: String!, $limit: Int!, $endCursor: String, $baseBranch: String, $headBranch: String, $state: [PullRequestState!] = OPEN ) { repository(owner: $owner, name: $repo) { pullRequests( states: $state, baseRefName: $baseBranch, headRefName: $headBranch, first: $limit, after: $endCursor, orderBy: {field: CREATED_AT, direction: DESC} ) { totalCount nodes { ...pr } pageInfo { hasNextPage endCursor } } } }`,
    prView: `query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) {url,number,title,state,body,author{login,...on User{id,name}},autoMergeRequest {authorEmail,commitBody,commitHeadline,mergeMethod,enabledAt,enabledBy{login,...on User{id,name}}},isDraft,maintainerCanModify,mergeable,additions,deletions,commits{totalCount},baseRefName,headRefName,headRepositoryOwner{id,login,...on User{name}},headRepository{id,name,nameWithOwner},isCrossRepository,reviewRequests(first: 100) {nodes {requestedReviewer {__typename,...on User{login,name},...on Bot{login},...on Team{organization{login}name,slug}}}},reviews(first: 100) {nodes {id,author{login},authorAssociation,submittedAt,body,state,commit{oid},reactionGroups{content,users{totalCount}}}pageInfo{hasNextPage,endCursor}totalCount},assignees(first:100){nodes{id,login,name,databaseId},totalCount},labels(first:100){nodes{id,name,description,color},totalCount},milestone{number,title,description,dueOn},comments(first: 100) {nodes {id,author{login,...on User{id,name}},authorAssociation,body,createdAt,includesCreatedEdit,isMinimized,minimizedReason,reactionGroups{content,users{totalCount}},url,viewerDidAuthor},pageInfo{hasNextPage,endCursor},totalCount},reactionGroups{content,users{totalCount}},createdAt,statusCheckRollup: commits(last: 1) {nodes {commit {statusCheckRollup {contexts(first:100) {nodes {__typename...on StatusContext {context,state,targetUrl,createdAt,description},...on CheckRun {name,checkSuite{workflowRun{workflow{name}}},status,conclusion,startedAt,completedAt,detailsUrl}},pageInfo{hasNextPage,endCursor}}}}}},id} } }`,
    prProjects: `query PullRequestProjectItems($endCursor:String$name:String!$number:Int!$owner:String!){repository(owner: $owner, name: $name){pullRequest(number: $number){projectItems(first: 100, after: $endCursor){totalCount,nodes{id,project{id,title},status:fieldValueByName(name: "Status"){... on ProjectV2ItemFieldSingleSelectValue{optionId,name}}},pageInfo{hasNextPage,endCursor}}}}}`,
    prRef: (fields: string) =>
      `query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) {${fields}} } }`,
    fields: `query PullRequest_fields{PullRequest: __type(name: "PullRequest"){fields(includeDeprecated: true){name}},StatusCheckRollupContextConnection: __type(name: "StatusCheckRollupContextConnection"){fields(includeDeprecated: true){name}}}`,
    fields2: `query PullRequest_fields2{WorkflowRun: __type(name: "WorkflowRun"){fields(includeDeprecated: true){name}}}`,
    checks: `query PullRequestStatusChecks($id: ID!, $endCursor: String) { node(id: $id) { ...on PullRequest { statusCheckRollup: commits(last: 1) {nodes {commit {statusCheckRollup {contexts(first:100,after:$endCursor) {nodes {__typename...on StatusContext {context,state,targetUrl,createdAt,description,isRequired(pullRequestId: $id)},...on CheckRun {name,checkSuite{workflowRun{event,workflow{name}}},status,conclusion,startedAt,completedAt,detailsUrl,isRequired(pullRequestId: $id)}},pageInfo{hasNextPage,endCursor}}}}}} } } }`,
    review: `mutation PullRequestReviewAdd($input:AddPullRequestReviewInput!){addPullRequestReview(input:$input){clientMutationId}}`,
    merge: `mutation PullRequestMerge($input:MergePullRequestInput!){mergePullRequest(input: $input){clientMutationId}}`,
    auto: `mutation PullRequestAutoMerge($input:EnablePullRequestAutoMergeInput!){enablePullRequestAutoMerge(input: $input){clientMutationId}}`,
    forRun: `query PullRequestForRun($owner: String!, $repo: String!, $headRefName: String!) { repository(owner: $owner, name: $repo) { pullRequests(headRefName: $headRefName, first: 1, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number headRepository { owner { login } name } } } } }`,
  };
  const mergeRef = `id,number,state,title,commits(last:1){nodes{commit{oid}}},mergeStateStatus,headRefName,baseRefName,headRefOid,isCrossRepository,isInMergeQueue,isMergeQueueEnabled`;
  const V = { owner: "acceptance", name: G, repo: G };

  // A repository with main, three topic branches, labels and 100 issues.
  const w = join(tmp, "gql");
  await git(tmp, "init", "-q", "-b", "main", w);
  writeFileSync(join(w, "README.md"), "gql\n");
  await git(w, "add", ".");
  await git(w, "commit", "-qm", "first");
  await git(w, "push", "-q", remote(G, alice), "main");
  const heads: Record<string, string> = {};
  for (const b of ["feat", "auto", "late", "many"]) {
    await git(w, "checkout", "-q", "-b", b, "main");
    mkdirSync(join(w, b), { recursive: true });
    writeFileSync(join(w, b, "f.txt"), `${b}\n`);
    await git(w, "add", ".");
    await git(w, "commit", "-qm", b);
    await git(w, "push", "-q", remote(G, alice), b);
    heads[b] = await git(w, "rev-parse", "HEAD");
  }

  await check(
    "graphql: the pull's view on a repository CI has never seen names it as CI's routes do",
    async () => {
      const F = `${G}-fresh`;
      await ok("POST", "/api/repos", {
        body: { name: F, writers: [alice.name], readers: [rita.name] },
      });
      for (const b of ["main", "late"])
        await git(w, "push", "-q", remote(F, alice), b);
      const f3 = (p: string) => `/api/v3/repos/acceptance/${F}${p}`;
      const late = await ok<{ number: number }>("POST", f3("/pulls"), {
        auth: bearer(alice),
        body: { title: "late", head: "late", base: "main" },
      });
      const view = await ok<PullView>("GET", f3(`/pulls/${late.number}/view`), {
        auth: bearer(rita),
      });
      const status = await ok<CommitStatus>(
        "GET",
        f3(`/commits/${heads.late}/status`),
        { auth: bearer(rita) },
      );
      eq(
        [
          view.status.url,
          view.status.repository.full_name,
          view.status.commit_url,
        ],
        [status.url, status.repository.full_name, status.commit_url],
        "status names the repository",
      );
    },
  );

  await check(
    "graphql: viewer, repository, and refusals (outsider NOT_FOUND as GitHub words it; 401s)",
    async () => {
      eq(
        data(
          await gql<{ viewer: { login: string } }>(
            alice,
            `query UserCurrent{viewer{login}}`,
          ),
          "viewer",
        ).viewer.login,
        alice.name,
        "viewer",
      );
      const v = data(
        await gql<{
          repository: {
            name: string;
            owner: { login: string };
            description: string | null;
          };
        }>(alice, Q.repoView, V),
        "repo view",
      ).repository;
      eq(
        [v.name, v.owner.login, v.description],
        [G, "acceptance", null],
        "repo view",
      );
      const c = data(
        await gql<{
          repository: {
            id: string;
            databaseId: number;
            viewerPermission: string;
            defaultBranchRef: { name: string };
            hasIssuesEnabled: boolean;
            parent: null;
          };
        }>(rita, Q.repoClone, V),
        "repo clone",
      ).repository;
      eq(
        [
          c.viewerPermission,
          c.defaultBranchRef.name,
          c.hasIssuesEnabled,
          c.parent,
        ],
        ["READ", "main", true, null],
        "repo clone as reader",
      );
      expect(
        /^R_/.test(c.id) && c.databaseId > 0,
        `ids: ${c.id} ${c.databaseId}`,
      );
      const out = await gql<{ repository: null }>(
        oscar,
        `query ViewerAndRepo { viewer { login } repository(owner: "acceptance", name: "${G}") { nameWithOwner isPrivate } }`,
      );
      eq(out.json.data!.repository, null, "outsider's repository");
      eq(
        out.json.errors,
        [
          {
            type: "NOT_FOUND",
            path: ["repository"],
            locations: [{ line: 1, column: 40 }],
            message: `Could not resolve to a Repository with the name 'acceptance/${G}'.`,
          },
        ],
        "outsider's error",
      );
      const mine = data(
        await gql<{
          repository: { nameWithOwner: string; isPrivate: boolean };
        }>(
          alice,
          `query ViewerAndRepo { viewer { login } repository(owner: "acceptance", name: "${G}") { nameWithOwner isPrivate } }`,
        ),
        "gh api graphql",
      );
      eq(
        mine.repository,
        { nameWithOwner: `acceptance/${G}`, isPrivate: true },
        "gh api graphql",
      );
      eq(
        (
          await call("POST", "/api/graphql", {
            auth: null,
            body: { query: "{ viewer { login } }" },
          })
        ).status,
        401,
        "anonymous",
      );
      eq(
        (
          await call("POST", "/api/graphql", {
            auth: "token ghp_nope",
            body: { query: "{ viewer { login } }" },
          })
        ).status,
        401,
        "bad token",
      );
    },
  );

  await check(
    "graphql: createRepository (gh repo create NAME --private) creates the viewer's repository",
    async () => {
      const r = data(
        await gql<{
          createRepository: {
            repository: { name: string; owner: { login: string } };
          };
        }>(alice, Q.repoCreate, {
          input: {
            name: `made-${R}`,
            visibility: "PRIVATE",
            hasIssuesEnabled: true,
            hasWikiEnabled: false,
          },
        }),
        "create",
      ).createRepository.repository;
      eq([r.name, r.owner.login], [`made-${R}`, alice.name], "created");
      const got = await ok<{ private: boolean }>(
        "GET",
        `/api/v3/repos/${alice.name}/made-${R}`,
        { auth: bearer(alice) },
      );
      eq(got.private, true, "REST sees it");
    },
  );

  // Worst cases: 30 labels, 100 issues with 3 labels each, 100 comments on #1. That many writes
  // in a burst pass the secondary rate limit, as on GitHub (tests/api/unthrottle.ts).
  await unthrottle(call, alice.name, bob.name);
  for (let i = 0; i < 30; i++)
    await ok("POST", v3("/labels"), {
      auth: bearer(alice),
      body: { name: `l${i}`, color: "aaaaaa" },
    });
  for (let i = 0; i < 100; i++)
    await ok("POST", v3("/issues"), {
      auth: bearer(alice),
      body: { title: `i${i}`, body: "b", labels: ["l0", "l1", "l2"] },
    });
  for (let i = 0; i < 100; i++)
    await ok("POST", v3("/issues/1/comments"), {
      auth: bearer(i % 2 === 1 ? bob : alice),
      body: { body: `c${i}` },
    });

  await check(
    "graphql: issue create, list, view (--comments), comment, close (gh issue …), as REST sees them",
    async () => {
      const repo = data(
        await gql<RepoId>(rita, Q.issueRepo, V),
        "issue repo",
      ).repository;
      // GitHub lets readers open issues (MODEL.md §2: issues:write is read).
      const made = data(
        await gql<{ createIssue: { issue: { url: string } } }>(
          rita,
          Q.issueCreate,
          {
            input: { repositoryId: repo.id, title: "from gql", body: "hello" },
          },
        ),
        "create",
      ).createIssue.issue;
      const n = Number(made.url.split("/").pop());
      eq(
        (await ok<Login>("GET", v3(`/issues/${n}`), { auth: bearer(alice) }))
          .user.login,
        rita.name,
        "REST author",
      );
      const list = data(
        await gql<{
          repository: {
            issues: Page<{ number: number; labels: { totalCount: number } }>;
          };
        }>(alice, Q.issueList, { ...V, limit: 100, states: ["OPEN"] }),
        "list",
      ).repository.issues;
      eq(
        [list.totalCount, list.nodes.length, list.pageInfo.hasNextPage],
        [101, 100, true],
        "issue list page 1",
      );
      eq(
        must(list.nodes[1], "issue list node 2").labels.totalCount,
        3,
        "labels",
      );
      const page2 = data(
        await gql<{ repository: { issues: Page<{ number: number }> } }>(
          alice,
          Q.issueList,
          { ...V, limit: 100, endCursor: list.pageInfo.endCursor },
        ),
        "list 2",
      ).repository.issues;
      eq(
        [
          page2.nodes.length,
          must(page2.nodes[0], "issue list page 2 node").number,
          page2.pageInfo.hasNextPage,
        ],
        [1, 1, false],
        "issue list page 2",
      );
      const view = data(
        await gql<IssueView>(alice, Q.issueView(Q.lastComment), {
          ...V,
          number: 1,
        }),
        "view",
      ).repository.issue;
      eq(
        [
          view.__typename,
          view.comments.totalCount,
          view.comments.nodes.length,
          must(view.comments.nodes[0], "issue view comment").body,
          view.subIssues.totalCount,
        ],
        ["Issue", 100, 1, "c99", 0],
        "issue view",
      );
      const all = data(
        await gql<IssueView>(alice, Q.issueView(Q.allComments), {
          ...V,
          number: 1,
        }),
        "view --comments",
      ).repository.issue;
      eq(
        [
          all.comments.nodes.length,
          must(all.comments.nodes[0], "issue view --comments comment").body,
          all.comments.pageInfo.hasNextPage,
        ],
        [100, "c0", false],
        "issue view --comments",
      );
      data(
        await gql(alice, Q.issueProjects, { ...V, number: 1 }),
        "project items",
      );
      const ref = data(
        await gql<IssueRef>(alice, Q.issueRef, { ...V, number: n }),
        "ref",
      ).repository.issue;
      data(
        await gql(bob, Q.comment, {
          input: { subjectId: ref.id, body: "via gql" },
        }),
        "comment",
      );
      eq(
        (
          await ok<(Login & Comment)[]>("GET", v3(`/issues/${n}/comments`), {
            auth: bearer(alice),
          })
        ).map((c) => [c.user.login, c.body]),
        [[bob.name, "via gql"]],
        "REST comment",
      );
      // Two identical mutations in one request are two changes (writes aren't memoized).
      data(
        await gql(
          bob,
          `mutation CommentCreate($input:AddCommentInput!){a: addComment(input: $input){commentEdge{node{url}}} b: addComment(input: $input){commentEdge{node{url}}}}`,
          { input: { subjectId: ref.id, body: "twice" } },
        ),
        "two comments",
      );
      eq(
        (
          await ok<Comment[]>("GET", v3(`/issues/${n}/comments`), {
            auth: bearer(alice),
          })
        ).filter((c) => c.body === "twice").length,
        2,
        "both comments made",
      );
      data(await gql(alice, Q.close, { input: { issueId: ref.id } }), "close");
      eq(
        (
          await ok<{ state: string }>("GET", v3(`/issues/${n}`), {
            auth: bearer(alice),
          })
        ).state,
        "closed",
        "REST closed",
      );
      // An outsider can't reach it by id, and a reader can't close someone else's issue.
      const o = await gql(oscar, Q.comment, {
        input: { subjectId: ref.id, body: "x" },
      });
      eq(o.json.errors?.[0]?.type, "NOT_FOUND", "outsider comment");
      const other = data(
        await gql<IssueRef>(alice, Q.issueRef, { ...V, number: 2 }),
        "ref 2",
      ).repository.issue;
      const rc = await gql(rita, Q.close, { input: { issueId: other.id } });
      eq(rc.json.errors?.[0]?.type, "FORBIDDEN", "reader close");
      const missingIssue = await gql(alice, Q.issueRef, { ...V, number: 9999 });
      eq(
        missingIssue.json.errors?.[0]?.message,
        "Could not resolve to an issue or pull request with the number of 9999.",
        "missing issue",
      );
    },
  );

  // Checks on the feat head: 40 check runs, 20 status contexts; `build` required on main.
  // Protection is the administrator's (call's default credential).
  await ok("PUT", v3("/branches/main/protection"), {
    body: {
      required_status_checks: { strict: false, contexts: ["build"] },
      enforce_admins: false,
      required_pull_request_reviews: null,
      restrictions: null,
    },
  });
  for (let i = 0; i < 40; i++)
    await ok("POST", v3("/check-runs"), {
      auth: bearer(alice),
      body: {
        name: i !== 0 ? `c${i}` : "build",
        head_sha: heads.feat,
        status: "completed",
        conclusion: "success",
      },
    });
  for (let i = 0; i < 20; i++)
    await ok("POST", v3(`/statuses/${heads.feat}`), {
      auth: bearer(alice),
      body: { state: "success", context: `s${i}` },
    });

  let feat: number;
  await check(
    "graphql: pr create, list, view, checks (isRequired), review --approve, merge (gh pr …)",
    async () => {
      const empty = data(
        await gql<{
          repository: {
            pullRequests: { nodes: unknown[] };
            defaultBranchRef: { name: string };
          };
        }>(alice, Q.forBranch, { ...V, headRefName: "feat", states: ["OPEN"] }),
        "for branch",
      ).repository;
      eq(
        [empty.pullRequests.nodes, empty.defaultBranchRef.name],
        [[], "main"],
        "no PR yet",
      );
      const repoId = data(await gql<RepoId>(alice, Q.issueRepo, V), "repo")
        .repository.id;
      const made = data(
        await gql<PrCreated>(alice, Q.prCreate, {
          input: {
            repositoryId: repoId,
            title: "feat",
            body: "B",
            draft: false,
            baseRefName: "main",
            headRefName: "feat",
            maintainerCanModify: true,
          },
        }),
        "pr create",
      ).createPullRequest.pullRequest;
      feat = Number(made.url.split("/").pop());
      eq(
        (
          await ok<{ head: { ref: string } }>("GET", v3(`/pulls/${feat}`), {
            auth: bearer(alice),
          })
        ).head.ref,
        "feat",
        "REST pull",
      );
      const list = data(
        await gql<{
          repository: {
            pullRequests: Page<{
              number: number;
              headRefName: string;
              isCrossRepository: boolean;
              headRepositoryOwner: { login: string };
            }>;
          };
        }>(alice, Q.prList, { ...V, limit: 30 }),
        "pr list",
      ).repository.pullRequests;
      const pr0 = must(list.nodes[0], "pr list node");
      eq(
        [
          list.totalCount,
          pr0.number,
          pr0.headRefName,
          pr0.isCrossRepository,
          pr0.headRepositoryOwner.login,
        ],
        [1, feat, "feat", false, alice.name],
        "pr list",
      );
      for (let i = 0; i < 20; i++)
        await ok("POST", v3(`/issues/${feat}/comments`), {
          auth: bearer(bob),
          body: { body: `p${i}` },
        });
      for (let i = 0; i < 20; i++)
        await ok("POST", v3(`/pulls/${feat}/reviews`), {
          auth: bearer(bob),
          body: { body: `r${i}`, event: "COMMENT" },
        });
      const pr = data(
        await gql<PrView>(rita, Q.prView, { ...V, pr_number: feat }),
        "pr view",
      ).repository.pullRequest;
      const ctx = must(pr.statusCheckRollup.nodes[0], "pr view rollup node")
        .commit.statusCheckRollup.contexts.nodes;
      eq(
        [
          pr.state,
          pr.mergeable,
          pr.comments.totalCount,
          pr.reviews.totalCount,
          pr.commits.totalCount,
          ctx.length,
          ctx.filter((c) => c.__typename === "StatusContext").length,
        ],
        ["OPEN", "MERGEABLE", 20, 20, 1, 60, 20],
        "pr view",
      );
      // The view bundle answers as the separate routes do (pull, reviews, comments, head checks, required contexts).
      const view = await ok<PullView>("GET", v3(`/pulls/${feat}/view`), {
        auth: bearer(rita),
      });
      const same = async (what: string, got: unknown, path: string) =>
        eq(
          JSON.stringify(got),
          JSON.stringify(await ok("GET", v3(path), { auth: bearer(rita) })),
          `view ${what} = GET ${path}`,
        );
      await same(
        "comments",
        view.comments.body,
        `/issues/${feat}/comments?per_page=100`,
      );
      await same(
        "reviews",
        view.reviews.body,
        `/pulls/${feat}/reviews?per_page=100`,
      );
      await same(
        "check runs",
        view.check_runs,
        `/commits/${heads.feat}/check-runs?per_page=100`,
      );
      await same(
        "status",
        view.status,
        `/commits/${heads.feat}/status?per_page=100`,
      );
      const lone = await ok<{
        head: { sha: string };
        mergeable: unknown;
        comments: unknown;
      }>("GET", v3(`/pulls/${feat}`), { auth: bearer(rita) });
      eq(
        [
          view.pull.body.head.sha,
          view.pull.body.mergeable,
          view.pull.body.comments,
          view.required_checks.map((x) => x.context),
        ],
        [lone.head.sha, lone.mergeable, lone.comments, ["build"]],
        "view pull, required contexts",
      );
      // Past 100 comments: comments(last: 1) from the view's tail, first: 100 from its head, no more calls.
      for (let i = 20; i < 105; i++)
        await ok("POST", v3(`/issues/${feat}/comments`), {
          auth: bearer(bob),
          body: { body: `p${i}` },
        });
      const ends = await gql<{
        repository: {
          pullRequest: {
            last: { totalCount: number; nodes: Comment[] };
            last50: {
              nodes: Comment[];
              pageInfo: { hasPreviousPage: boolean };
            };
            first: { nodes: Comment[]; pageInfo: { hasNextPage: boolean } };
          };
        };
      }>(
        rita,
        `query PullRequestCommentEnds($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) { last: comments(last: 1) { totalCount nodes { body } } last50: comments(last: 50) { nodes { body } pageInfo { hasPreviousPage } } first: comments(first: 100) { nodes { body } pageInfo { hasNextPage } } } } }`,
        { ...V, pr_number: feat },
      );
      const ce = data(ends, "comment ends").repository.pullRequest;
      eq(
        [
          ce.last.totalCount,
          ce.last.nodes.map((c) => c.body),
          ce.first.nodes.length,
          must(ce.first.nodes[99], "comment 100").body,
          ce.first.pageInfo.hasNextPage,
        ],
        [105, ["p104"], 100, "p99", true],
        "comments past 100",
      );
      eq(
        [
          ce.last50.nodes.length,
          must(ce.last50.nodes[0], "last50 first comment").body,
          must(ce.last50.nodes[49], "last50 last comment").body,
          ce.last50.pageInfo.hasPreviousPage,
        ],
        [50, "p55", "p104", true],
        "comments(last: 50) past 100",
      );
      eq(
        Number(ends.headers.get("x-githost-subrequests")) <=
          Number(ends.headers.get("x-githost-graphql-plan")),
        true,
        "comment ends within the plan",
      );
      data(
        await gql(alice, Q.prProjects, { ...V, number: feat }),
        "pr project items",
      );
      const ref = data(
        await gql<{ repository: { pullRequest: { id: string } } }>(
          alice,
          Q.prRef("number,headRefName,id"),
          { ...V, pr_number: feat },
        ),
        "pr checks ref",
      ).repository.pullRequest;
      expect(
        data(
          await gql<{ PullRequest: { fields: { name: string }[] } }>(
            alice,
            Q.fields,
          ),
          "fields",
        ).PullRequest.fields.some((f) => f.name === "isInMergeQueue"),
        "introspection lists isInMergeQueue",
      );
      expect(
        data(
          await gql<{ WorkflowRun: { fields: { name: string }[] } }>(
            alice,
            Q.fields2,
          ),
          "fields2",
        ).WorkflowRun.fields.some((f) => f.name === "event"),
        "introspection lists event",
      );
      const checks = must(
        data(
          await gql<{ node: { statusCheckRollup: Rollup } }>(alice, Q.checks, {
            id: ref.id,
            endCursor: null,
          }),
          "pr checks",
        ).node.statusCheckRollup.nodes[0],
        "pr checks rollup node",
      ).commit.statusCheckRollup.contexts.nodes;
      eq(
        checks
          .filter((c) => c.isRequired === true)
          .map((c) => c.name ?? c.context),
        ["build"],
        "required checks",
      );
      data(
        await gql(alice, Q.prRef("number,id"), { ...V, pr_number: feat }),
        "pr diff ref",
      );
      // A reader can't approve or merge; a writer approves; the author merges.
      eq(
        (
          await gql(rita, Q.review, {
            input: { pullRequestId: ref.id, body: "", event: "APPROVE" },
          })
        ).json.errors?.[0]?.type,
        "FORBIDDEN",
        "reader review",
      );
      // 100 comment-only reviews first, so the approval is the 101st review: latestReviews reads
      // every review, not the first 100 a page holds.
      for (let i = 0; i < 100; i++)
        await ok("POST", v3(`/pulls/${feat}/reviews`), {
          auth: bearer(bob),
          body: { event: "COMMENT", body: `Note ${i}.` },
        });
      data(
        await gql(bob, Q.review, {
          input: { pullRequestId: ref.id, body: "", event: "APPROVE" },
        }),
        "approve",
      );
      eq(
        data(
          await gql<{
            repository: {
              pullRequest: {
                latestReviews: {
                  nodes: { state: string; author: { login: string } }[];
                };
              };
            };
          }>(
            alice,
            `query PullRequestByNumber($owner: String!, $repo: String!, $pr_number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr_number) { latestReviews(first: 10) { nodes { state author { login } } } } } }`,
            { ...V, pr_number: feat },
          ),
          "latest reviews",
        ).repository.pullRequest.latestReviews.nodes.map(
          (r) => `${r.author.login} ${r.state}`,
        ),
        [`${bob.name} APPROVED`],
        "latestReviews past the first 100 reviews",
      );
      expect(
        (
          await ok<{ state: string; user: { login: string } }[]>(
            "GET",
            // The approval is the 101st review (100 comments before it): page 2.
            v3(`/pulls/${feat}/reviews?per_page=100&page=2`),
            { auth: bearer(alice) },
          )
        ).some((r) => r.state === "APPROVED" && r.user.login === bob.name),
        "REST approval",
      );
      eq(
        (
          await gql(rita, Q.merge, {
            input: { pullRequestId: ref.id, mergeMethod: "MERGE" },
          })
        ).json.errors?.[0]?.type,
        "FORBIDDEN",
        "reader merge",
      );
      const m = data(
        await gql<MergeRef>(alice, Q.prRef(mergeRef), {
          ...V,
          pr_number: feat,
        }),
        "merge ref",
      ).repository.pullRequest;
      eq(
        [
          m.mergeStateStatus,
          m.headRefOid,
          must(m.commits.nodes[0], "merge ref commit").commit.oid,
        ],
        ["CLEAN", heads.feat, heads.feat],
        "merge lookup",
      );
      data(
        await gql(alice, Q.merge, {
          input: { pullRequestId: ref.id, mergeMethod: "MERGE" },
        }),
        "merge",
      );
      eq(
        (
          await ok<{ merged: boolean }>("GET", v3(`/pulls/${feat}`), {
            auth: bearer(alice),
          })
        ).merged,
        true,
        "REST merged",
      );
      const forRun = data(
        await gql<{
          repository: {
            pullRequests: {
              nodes: {
                number: number;
                headRepository: { owner: { login: string }; name: string };
              }[];
            };
          };
        }>(alice, Q.forRun, { ...V, headRefName: "feat" }),
        "pr for run",
      ).repository.pullRequests.nodes;
      eq(
        forRun.map((p) => [
          p.number,
          p.headRepository.owner.login,
          p.headRepository.name,
        ]),
        [[feat, "acceptance", G]],
        "pr for run",
      );
    },
  );

  await check(
    "graphql: pr merge --auto waits on a required check, then merges as the enabler",
    async () => {
      const repoId = data(await gql<RepoId>(alice, Q.issueRepo, V), "repo")
        .repository.id;
      const made = data(
        await gql<PrCreated>(alice, Q.prCreate, {
          input: {
            repositoryId: repoId,
            title: "auto",
            body: "",
            draft: false,
            baseRefName: "main",
            headRefName: "auto",
            maintainerCanModify: true,
          },
        }),
        "pr create",
      ).createPullRequest.pullRequest;
      const n = Number(made.url.split("/").pop());
      const run = await ok<{ id: number }>("POST", v3("/check-runs"), {
        auth: bearer(alice),
        body: { name: "build", head_sha: heads.auto, status: "in_progress" },
      });
      const m = data(
        await gql<MergeRef>(alice, Q.prRef(mergeRef), { ...V, pr_number: n }),
        "merge ref",
      ).repository.pullRequest;
      expect(
        !["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(m.mergeStateStatus),
        `gh sends auto-merge only when not clean: ${m.mergeStateStatus}`,
      );
      data(
        await gql(alice, Q.auto, {
          input: { pullRequestId: m.id, mergeMethod: "SQUASH" },
        }),
        "auto-merge",
      );
      const on = data(
        await gql<PrView>(alice, Q.prView, { ...V, pr_number: n }),
        "pr view",
      ).repository.pullRequest;
      eq(
        [
          on.autoMergeRequest?.mergeMethod,
          on.autoMergeRequest?.enabledBy?.login,
          on.state,
        ],
        ["SQUASH", alice.name, "OPEN"],
        "auto-merge on",
      );
      await ok("PATCH", v3(`/check-runs/${run.id}`), {
        auth: bearer(alice),
        body: { status: "completed", conclusion: "success" },
      });
      await t.until(
        () =>
          ok<{ merged: boolean }>("GET", v3(`/pulls/${n}`), {
            auth: bearer(alice),
          }),
        (p) => p.merged,
        "auto-merge",
      );
    },
  );

  await check(
    "graphql: REST node_id is GraphQL's id: a REST pull request's resolves through node() and enablePullRequestAutoMerge; the repository's matches",
    async () => {
      await git(w, "checkout", "-q", "-B", "rest", "main");
      writeFileSync(join(w, "rest.txt"), "rest\n");
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "rest");
      await git(w, "push", "-q", remote(G, alice), "rest");
      const sha = await git(w, "rev-parse", "HEAD");
      const pr = await ok<RestNode>("POST", v3("/pulls"), {
        auth: bearer(alice),
        body: { title: "rest ids", head: "rest", base: "main" },
      });
      // gh's own query by id: the REST node_id names the same pull request.
      const node = data(
        // A node that isn't a pull request is {} (the query's fragment is on PullRequest).
        await gql<{ node: { statusCheckRollup?: Rollup | undefined } | null }>(
          alice,
          Q.checks,
          { id: pr.node_id },
        ),
        "node(id: REST node_id)",
      ).node;
      expect(
        node !== null && node.statusCheckRollup !== undefined,
        `node(${pr.node_id}) resolved: ${JSON.stringify(node).slice(0, 200)}`,
      );
      eq(
        (
          await ok<RestNode>("GET", v3(`/issues/${pr.number}`), {
            auth: bearer(alice),
          })
        ).node_id,
        pr.node_id,
        "the issue view of a pull request has its node_id",
      );
      // Auto-merge by the REST id waits on the required check (build), then merges.
      const run = await ok<RestNode>("POST", v3("/check-runs"), {
        auth: bearer(alice),
        body: { name: "build", head_sha: sha, status: "in_progress" },
      });
      // One of each conversation and CI type on it, by REST: each REST node_id is the id GraphQL gives the same object.
      const label = await ok<RestNode>("POST", v3("/labels"), {
        auth: bearer(alice),
        body: { name: "ids", color: "ededed" },
      });
      const ms = await ok<RestNode>("POST", v3("/milestones"), {
        auth: bearer(alice),
        body: { title: "ids" },
      });
      await ok("PATCH", v3(`/issues/${pr.number}`), {
        auth: bearer(alice),
        body: { labels: ["ids"], milestone: ms.number },
      });
      const comment = await ok<RestNode>(
        "POST",
        v3(`/issues/${pr.number}/comments`),
        { auth: bearer(alice), body: { body: "ids" } },
      );
      const review = await ok<RestNode>(
        "POST",
        v3(`/pulls/${pr.number}/reviews`),
        { auth: bearer(bob), body: { event: "COMMENT", body: "ids" } },
      );
      const status = await ok<RestNode>("POST", v3(`/statuses/${sha}`), {
        auth: bearer(alice),
        body: { state: "pending", context: "ids" },
      });
      const suite = await ok<RestNode>(
        "GET",
        v3(`/check-suites/${run.check_suite.id}`),
        { auth: bearer(alice) },
      );
      const g = data(
        await gql<PrIds>(
          alice,
          Q.prRef(
            "id,milestone{id},labels(first:10){nodes{id,name}},comments(first:10){nodes{id}},reviews(first:10){nodes{id}},commits(last:1){nodes{commit{statusCheckRollup{contexts(first:20){nodes{__typename,...on CheckRun{id,name,checkSuite{id}},...on StatusContext{id,context}}}}}}}",
          ),
          { ...V, pr_number: pr.number },
        ),
        "pr ids",
      ).repository.pullRequest;
      const ctx = must(g.commits.nodes[0], "pr ids commit").commit
        .statusCheckRollup.contexts.nodes;
      const cr = ctx.find(
        (x) => x.__typename === "CheckRun" && x.name === "build",
      );
      const sc = ctx.find(
        (x) => x.__typename === "StatusContext" && x.context === "ids",
      );
      eq(
        [
          g.id,
          g.labels.nodes.find((l) => l.name === "ids")?.id,
          g.milestone?.id,
          g.comments.nodes.map((x) => x.id).includes(comment.node_id),
          g.reviews.nodes.map((x) => x.id).includes(review.node_id),
          cr?.id,
          cr?.checkSuite?.id,
          sc?.id,
        ],
        [
          pr.node_id,
          label.node_id,
          ms.node_id,
          true,
          true,
          run.node_id,
          suite.node_id,
          status.node_id,
        ],
        "REST node_id = GraphQL id: PullRequest, Label, Milestone, IssueComment, PullRequestReview, CheckRun, CheckSuite, StatusContext",
      );
      // node(id:) answers for the types it resolves, with their type.
      const issue = await ok<RestNode>("POST", v3("/issues"), {
        auth: bearer(alice),
        body: { title: "ids" },
      });
      const repo = await ok<RestNode>("GET", v3(""), { auth: bearer(alice) });
      for (const [id, type] of [
        [pr.node_id, "PullRequest"],
        [issue.node_id, "Issue"],
        [repo.node_id, "Repository"],
      ]) {
        const r = data(
          await gql<{ node: { __typename: string } | null }>(
            alice,
            `query NodeType($id: ID!) { node(id: $id) { __typename } }`,
            { id },
          ),
          `node(${type})`,
        );
        eq(r.node?.__typename, type, `node(${type}'s REST node_id)`);
      }
      data(
        await gql(alice, Q.auto, {
          input: { pullRequestId: pr.node_id, mergeMethod: "SQUASH" },
        }),
        "auto-merge by REST node_id",
      );
      eq(
        (
          await ok<{ auto_merge?: { merge_method: string } | null }>(
            "GET",
            v3(`/pulls/${pr.number}`),
            { auth: bearer(alice) },
          )
        ).auto_merge?.merge_method,
        "squash",
        "auto-merge on",
      );
      await ok("PATCH", v3(`/check-runs/${run.id}`), {
        auth: bearer(alice),
        body: { status: "completed", conclusion: "success" },
      });
      await t.until(
        () =>
          ok<{ merged: boolean }>("GET", v3(`/pulls/${pr.number}`), {
            auth: bearer(alice),
          }),
        (p) => p.merged,
        "auto-merge by REST node_id",
      );
      // The repository: GET /repos and GraphQL give one id.
      const repoId = data(await gql<RepoId>(alice, Q.issueRepo, V), "repo")
        .repository.id;
      eq(
        (await ok<RestNode>("GET", v3(""), { auth: bearer(alice) })).node_id,
        repoId,
        "repository node_id",
      );
    },
  );

  await check(
    "graphql: createPullRequest from a reader's fork (gh pr create -H owner:branch) opens it on the parent",
    async () => {
      const forkName = `${G}-fork`;
      const made = await call("POST", v3("/forks"), {
        auth: bearer(rita),
        body: { name: forkName },
      });
      eq(made.status, 202, `fork ${made.text}`);
      await git(
        w,
        "push",
        "-q",
        remote(`${rita.name}/${forkName}`, rita),
        "late:fromfork",
      );
      const parent = data(await gql<RepoId>(rita, Q.issueRepo, V), "parent")
        .repository.id;
      const fork = data(
        await gql<RepoId>(rita, Q.issueRepo, {
          owner: rita.name,
          name: forkName,
          repo: forkName,
        }),
        "fork",
      ).repository.id;
      const input = {
        repositoryId: parent,
        headRepositoryId: fork,
        title: "from a fork",
        body: "F",
        draft: false,
        baseRefName: "main",
        headRefName: `${rita.name}:fromfork`,
        maintainerCanModify: true,
      };
      const r = await gql<PrCreated>(rita, Q.prCreate, { input });
      const pr = data(r, "fork pr create").createPullRequest.pullRequest;
      const j = await ok<{
        head: {
          label: string;
          repo?: { full_name: string } | null;
          sha: string;
        };
        user: { login: string };
        base: { ref: string };
      }>("GET", v3(`/pulls/${pr.url.split("/").pop()}`), {
        auth: bearer(alice),
      });
      eq(
        [
          j.head.label,
          j.head.repo?.full_name,
          j.head.sha,
          j.user.login,
          j.base.ref,
        ],
        [
          `${rita.name}:fromfork`,
          `${rita.name}/${forkName}`,
          heads.late,
          rita.name,
          "main",
        ],
        "REST sees the fork's pull",
      );
      eq(r.headers.get("x-githost-graphql-plan"), "10", "fork create plans 10");
      eq(
        (
          await gql(oscar, Q.prCreate, {
            input: { ...input, headRefName: `${oscar.name}:fromfork` },
          })
        ).json.errors?.[0]?.type,
        "NOT_FOUND",
        "an outsider can't open one",
      );
    },
  );

  await check(
    "graphql: cost is refused before any call, in GitHub's error shape",
    async () => {
      const r = await gql(
        alice,
        `query Big { repository(owner: "acceptance", name: "${G}") { a: pullRequest(number: 1) { title } b: pullRequest(number: 2) { title } } }`,
      );
      eq(
        [
          r.status,
          r.json.errors?.[0]?.type,
          r.headers.get("x-githost-subrequests"),
        ],
        [200, "RESOURCE_LIMITS_EXCEEDED", "0"],
        "over budget",
      );
      const p = await gql(
        alice,
        `query Pages { repository(owner: "acceptance", name: "${G}") { issues { nodes { number } } } }`,
      );
      eq(
        [
          p.json.errors?.[0]?.type,
          p.json.errors?.[0]?.path,
          p.headers.get("x-githost-subrequests"),
        ],
        ["MISSING_PAGINATION_BOUNDARIES", ["repository", "issues"], "0"],
        "no first",
      );
      const e = await gql(
        alice,
        `query Pages { repository(owner: "acceptance", name: "${G}") { pullRequests(first: 5) { nodes { reviews(first: 5) { totalCount } } } } }`,
      );
      eq(
        [e.json.errors?.[0]?.type, e.headers.get("x-githost-subrequests")],
        ["RESOURCE_LIMITS_EXCEEDED", "0"],
        "per-object call on a list",
      );
    },
  );

  await check(
    "graphql: a rollup past 100 check runs counts every one (the 101st failing is FAILURE), and gh pr checks pages to it",
    async () => {
      const pr = await ok<{ number: number }>("POST", v3("/pulls"), {
        auth: bearer(alice),
        body: { title: "many checks", head: "many", base: "main" },
      });
      // 101 check runs, the oldest failing: they list newest first, so the first 100 are all
      // green and the failure is the 101st, where a read of the first 100 missed it.
      for (let i = 0; i < 101; i++)
        await ok("POST", v3("/check-runs"), {
          auth: bearer(alice),
          body: {
            name: `m${i}`,
            head_sha: heads.many,
            status: "completed",
            conclusion: i === 0 ? "failure" : "success",
          },
        });
      for (const context of ["s0", "s1"])
        await ok("POST", v3(`/statuses/${heads.many}`), {
          auth: bearer(alice),
          body: { state: "success", context },
        });
      const id = data(
        await gql<{ repository: { pullRequest: { id: string } } }>(
          alice,
          Q.prRef("number,id"),
          { ...V, pr_number: pr.number },
        ),
        "many ref",
      ).repository.pullRequest.id;
      type Page = {
        node: {
          commits: {
            nodes: {
              commit: {
                statusCheckRollup: {
                  state: string;
                  contexts: {
                    totalCount: number;
                    checkRunCount: number;
                    statusContextCount: number;
                    nodes: { name?: string; context?: string }[];
                    pageInfo: { hasNextPage: boolean; endCursor: string };
                  };
                };
              };
            }[];
          };
        };
      };
      const rollup = async (after: string | null) => {
        const r = await gql<Page>(
          alice,
          `query PullRequestRollup($id: ID!, $after: String) { node(id: $id) { ...on PullRequest { commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100, after: $after) { totalCount checkRunCount statusContextCount nodes { ...on CheckRun { name } ...on StatusContext { context } } pageInfo { hasNextPage endCursor } } } } } } } } }`,
          { id, after },
        );
        return must(data(r, "rollup page").node.commits.nodes[0], "head").commit
          .statusCheckRollup;
      };
      const one = await rollup(null);
      eq(
        [
          one.state,
          one.contexts.totalCount,
          one.contexts.checkRunCount,
          one.contexts.statusContextCount,
          one.contexts.nodes.length,
          one.contexts.pageInfo.hasNextPage,
          one.contexts.nodes.some((n) => n.name === "m0"),
        ],
        ["FAILURE", 103, 101, 2, 100, true, false],
        "the first page misses the failing run; the state doesn't",
      );
      const two = await rollup(one.contexts.pageInfo.endCursor);
      eq(
        [
          two.state,
          two.contexts.nodes.map((n) => n.name ?? n.context),
          two.contexts.pageInfo.hasNextPage,
        ],
        ["FAILURE", ["m0", "s0", "s1"], false],
        "the second page is the rest: the failing run, then the statuses",
      );
      // gh pr checks' own text pages the same way, within its ceiling.
      const gh = data(
        await gql<{ node: { statusCheckRollup: Rollup } }>(alice, Q.checks, {
          id,
          endCursor: one.contexts.pageInfo.endCursor,
        }),
        "gh pr checks page 2",
      ).node.statusCheckRollup;
      eq(
        must(gh.nodes[0], "gh head").commit.statusCheckRollup.contexts.nodes
          .length,
        3,
        "gh pr checks page 2",
      );
      // Another commit's rollup (not a pull's head): GET …/commits/:sha/rollup, every one counted.
      const rest = await ok<{
        check_runs_total: number;
        check_counts: { conclusion: string | null; count: number }[];
        check_runs: { name: string }[];
        statuses: { context: string }[];
      }>("GET", v3(`/commits/${heads.many}/rollup?offset=100`), {
        auth: bearer(rita),
      });
      eq(
        [
          rest.check_runs_total,
          rest.check_counts.find((c) => c.conclusion === "failure")?.count,
          rest.check_runs.map((c) => c.name),
          rest.statuses.map((s) => s.context),
        ],
        [101, 1, ["m0"], ["s0", "s1"]],
        "the rollup route",
      );
    },
  );

  await check(
    "graphql: subrequests per operation, measured ≤ plan ≤ ceiling ≤ 10 (an unaudited operation fails)",
    async () => {
      const rows = Object.entries(measured).sort(defaultOrder);
      const bad = [
        ...missing,
        ...rows.flatMap(([op, m]) => {
          const ceiling = GRAPHQL_CEILINGS[op];
          return [
            ...m.over.map((o) => `${op}: measured ${o}`),
            ...(ceiling === undefined
              ? [`${op}: no ceiling: audit it`]
              : m.plan > ceiling
                ? [`${op}: plan ${m.plan} > ceiling ${ceiling}`]
                : []),
            ...(m.plan > 10 ? [`${op}: plan ${m.plan} > 10`] : []),
          ];
        }),
      ];
      writeFileSync(
        join(tmp, "graphql-audit.txt"),
        rows
          .map(
            ([op, m]) =>
              `${op}\tplan ${m.plan}\tmeasured ${m.used}\tceiling ${GRAPHQL_CEILINGS[op] ?? "-"}`,
          )
          .join("\n") + "\n",
      );
      console.log(
        `INFO graphql audit: ${rows.map(([op, m]) => `${op} ${m.used}/${m.plan}`).join(", ")}`,
      );
      expect(bad.length === 0, bad.join("; "));
    },
  );
}
