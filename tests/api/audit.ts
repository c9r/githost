// Collab's subrequest audit (charter: every Worker invocation makes a small, fixed number of
// subrequests). Every API response test:api sees goes through record() (run.ts's call()); for a
// collab route (issues, pulls, reviews, threads, labels, milestones, assignees, protection, and
// the cross-repository /api/pulls; the old /api/repos/:repo/reviews routes and /api/reviews were
// removed in v0.3.0 and answer 404, so they aren't audited) it keeps the most subrequests seen,
// read from x-githost-subrequests (a missing header fails). collabAudit() then drives the routes
// at their worst cases, and collabAuditCheck() holds each route to its ceiling below: a route not
// listed fails until it's audited. Queue invocations of the collab consumer are read from serve's
// log (`audit queue <queue> <kinds> <n>`, printed when serve runs with GITHOST_AUDIT=1); their
// ceilings are per job because githost-collab runs one message per invocation, which the check
// reads from the gateway's resources, local and production (a larger max_batch_size fails it).
// Why each ceiling is fixed: the table in the program repo, projects/collab/notebooks/model.md.

import { resources } from "../../apps/gateway/resources.ts";
import type { Helpers } from "./types.ts";

const costs = new Map<string, number>(); // route -> most seen
const missing: string[] = []; // collab responses without the header

/** `METHOD {repo}/…` for a collab API path, or null if it isn't one. */
export function routeOf(method: string, path: string): string | null {
  const q = path.indexOf("?");
  let p = q < 0 ? path : path.slice(0, q);
  let base: string;
  let m: RegExpExecArray | null;
  if ((m = /^\/api\/v3\/repos\/[^/]+\/[^/]+(\/.*)?$/.exec(p)) !== null) {
    base = "v3";
    p = m[1] ?? "";
  } else if ((m = /^\/api\/repos\/[^/]+(\/.*)?$/.exec(p)) !== null) {
    base = "api";
    p = m[1] ?? "";
  } else if (/^\/api\/pulls\/?$/.test(p)) return `${method} /api/pulls`;
  else if (/^\/api\/user\/decisions\/?$/.test(p))
    return `${method} /api/user/decisions`;
  else return null;
  if (
    !/^\/(conversations|issues|pulls|labels|milestones|assignees|branches\/.+\/protection|rules\/branches|rulesets|protected|merge-queue|overlaps|commits\/[^/]+\/pulls$|watches|projects|board$)(\/|$)/.test(
      p,
    )
  )
    return null;
  p = p
    .replace(/^\/branches\/.+\/protection/, "/branches/{branch}/protection")
    .replace(/^\/rules\/branches\/.+$/, "/rules/branches/{branch}")
    .replace(/^\/commits\/[^/]+\/pulls$/, "/commits/{sha}/pulls")
    .replace(/\/labels\/[^/]+$/, "/labels/{name}")
    .replace(/^\/assignees\/[^/]+$/, "/assignees/{login}")
    .replace(/\/reactions\/[^/]+$/, "/reactions/{id}")
    .replace(/^\/watches\/[^/]+$/, "/watches/{id}")
    .replace(/^\/projects\/.+$/, "/projects/{path}")
    .replace(
      /^\/conversations\/(?:file:.+\.md|[^/]+)(?=\/entries(?:\/.+)?$|\/promote$|$)/,
      "/conversations/{subject}",
    )
    .replace(/^(\/conversations\/\{subject\}\/entries)\/.+$/, "$1/{entry}")
    .replace(/\/\d+(?=\/|$)/g, "/{n}");
  return `${method} ${base === "v3" ? "{v3}" : "{repo}"}${p}`;
}

/** Called for every response test:api gets. */
export function record(
  method: string,
  path: string,
  headers: Headers,
  status = 200,
  conditional = false,
) {
  const route = routeOf(method, path);
  if (route === null) return;
  // A 304 (an early conditional answer) is its own row: it should cost less than the 200.
  // GET pull as text (Accept: …diff/…patch, its 406 included) is its own row too: it reads the engine's text.
  const text =
    route.endsWith("/pulls/{n}") &&
    ((headers.get("content-type") ?? "").startsWith("text/plain") ||
      status === 406);
  // A conditional request that answered 200 pays its rate limit after the answer: one more call,
  // its own row, held to the route's ceiling + 1 (docs/api/rate-limits.md "Rate limits").
  const k =
    status === 304
      ? `${route} (304)`
      : text
        ? `${route} (text)`
        : conditional && status === 200
          ? `${route} (conditional 200)`
          : route;
  const h = headers.get("x-githost-subrequests");
  if (h === null || !/^\d+$/.test(h))
    return void missing.push(`${method} ${path}`);
  costs.set(k, Math.max(costs.get(k) ?? 0, Number(h)));
}

/** The collab queue's invocations, from serve's log: kind -> most subrequests. */
export function queueCosts(log: string) {
  const q = new Map<string, number>();
  for (const [line, kind, n] of log.matchAll(
    /audit queue githost-collab(?:-\d+)?(?:-preview)? (\S+) (\d+)/g,
  )) {
    if (kind === undefined || n === undefined)
      throw new Error(`queueCosts: unparsed ${line}`);
    q.set(kind, Math.max(q.get(kind) ?? 0, Number(n)));
  }
  return q;
}

// Each route's ceiling: the most it can make at the worst cases collabAudit() drives (the table
// in model.md says why each is fixed). v3 and legacy share handlers; both are listed.
export const CEILINGS: Record<string, number> = {
  // Early 304s (v3; api/v3.ts conditional with the Repo DO's version from the read the route
  // makes anyway): auth 3 + that read. GET pull's skips the engine and settle (8–10 → 4).
  "GET {v3}/pulls (304)": 4,
  "GET {v3}/pulls/{n} (304)": 4,
  "GET {v3}/pulls/{n}/view (304)": 4,
  "GET {v3}/pulls/{n}/reviews (304)": 4,
  "GET {v3}/pulls/{n}/comments (304)": 4,
  "GET {v3}/pulls/{n}/threads (304)": 4,
  // GET pull as .diff or .patch: auth 3, the pull, the state, the engine's text (streamed; 406 past 300 files or 3 MB).
  "GET {v3}/pulls/{n} (text)": 6,
  "GET {repo}/pulls/{n} (text)": 6,
  "GET {v3}/issues (304)": 4,
  "GET {v3}/issues/{n} (304)": 4,
  "GET {v3}/issues/{n}/comments (304)": 4,
  // platform's automatic ETag over a built body (conditionalize): no saving, same count.
  "GET {v3}/labels (304)": 4,
  // GET pull (legacy and v3, both driven through a deleted fork): 8 from a branch (pullView, engine ×3, settlePull); a fork's pull adds its
  // fork check (1, and 1 more on the first read after the fork is deleted): 10.
  // Auto-merge (collab-engine's #35): enable/disable, one Repo DO call each plus pullOr404 and auth.
  "PUT {repo}/pulls/{n}/auto-merge": 7,
  "DELETE {repo}/pulls/{n}/auto-merge": 5,
  "PUT {v3}/pulls/{n}/auto-merge": 7,
  "DELETE {v3}/pulls/{n}/auto-merge": 5,
  // The merge queue (pulls/queue.ts): enter and leave are auth 3, the pull 1, the Repo DO 1; the
  // queue is auth 3 and one Repo DO read, however many entries it has. Entering adds a path
  // check's source 1 and changed paths (engine) 1 for a path-limited or non-admin caller.
  "PUT {v3}/pulls/{n}/queue": 7,
  "DELETE {v3}/pulls/{n}/queue": 5,
  "GET {v3}/merge-queue": 4,
  // Watches (api/v3-watches.ts): authorize 3, the Repo DO 1 (the index), and for PUT and DELETE
  // the caller's Inbox DO 1 (their list). The ring costs a push nothing (the alarm's local SQL).
  "PUT {v3}/watches/{id}": 5,
  "DELETE {v3}/watches/{id}": 5,
  "GET {v3}/watches": 4,
  "GET {v3}/watches/{id}": 4,
  // Decisions asked of you (api/user-decisions.ts): authenticate, the Inbox's repositories holding
  // open decisions (decisionRepos), the home Tenant's readable page narrowed to them (readableEach),
  // then one Inbox DO read, whatever the decisions or repositories.
  "GET /api/user/decisions": 4,
  // Overlap (V3; api/v3-overlaps.ts): authorize ≤ 3 + one Repo DO read (≤ 50 rows). The pull page
  // bundle's "Other branches changing these files" comes with its pullView read: +0.
  "GET {v3}/overlaps": 4,
  // POST pulls: 6 from a branch here; 10 from a fork (auth 3, the fork's auth, its source, the base's state,
  // the engine's adopt, the open; the base DO links the fork and returns the pull: was 12).
  "DELETE {repo}/branches/{branch}/protection": 2,
  "DELETE {repo}/issues/{n}/assignees": 5,
  "DELETE {repo}/issues/{n}/labels/{name}": 5,
  "DELETE {repo}/issues/{n}/reactions/{id}": 4,
  "DELETE {repo}/issues/comments/{n}": 9, // a comment file: the id read, then DELETE …/entries/{entry}
  "DELETE {repo}/pulls/{n}/requested_reviewers": 6, // as {v3}: the same handler
  "DELETE {repo}/pulls/{n}/threads/{n}/resolution": 6,
  "DELETE {v3}/branches/{branch}/protection": 2,
  "DELETE {v3}/issues/{n}": 1, // a 405: the router authenticates it (rate limits)
  "DELETE {v3}/pulls/{n}/requested_reviewers": 6,
  "DELETE {v3}/pulls/{n}/threads/{n}/resolution": 6,
  // The same handlers as their {repo} forms, audited there at the worst case (tests/api/conversation.ts calls these).
  "DELETE {v3}/issues/comments/{n}": 9,
  "PATCH {v3}/issues/comments/{n}": 10,
  "POST {v3}/pulls/{n}/comments": 8,
  "GET {repo}/assignees": 4,
  "GET {repo}/assignees/{login}": 4,
  "GET {repo}/branches/{branch}/protection": 3,
  "GET {repo}/issues": 4,
  // An issue folder's schema and value counts (repo/record.ts): authorize ≤3 + one Repo DO read.
  "GET {repo}/issues/schema": 4,
  "GET {repo}/issues/counts": 4,
  // Projects (repo/record.ts readProjects, readProject; projects/routes.ts): authorize ≤3 + one
  // Repo DO read, whatever the repository; making one adds its target read and one commit.
  "GET {repo}/projects": 4,
  "POST {repo}/projects": 5,
  // No such route (a project is read by `?path=`): the 404 after the repository's lookup.
  "GET {repo}/projects/{path}": 1,
  "GET {repo}/board": 4,
  "GET {repo}/issues/{n}": 5, // + the issue file by its number on a miss (Repo DO numberedIssue)
  "GET {repo}/issues/{n}/comments": 5, // as GET issue
  "GET {repo}/issues/{n}/events": 5,
  "GET {repo}/issues/{n}/timeline": 5,
  "GET {repo}/issues/comments": 4,
  "GET {repo}/issues/comments/{n}": 4,
  "GET {repo}/labels": 4,
  "GET {repo}/labels/{name}": 4,
  "GET {repo}/milestones": 4,
  "GET {repo}/milestones/{n}": 4,
  "GET {repo}/pulls": 4,
  "GET {repo}/pulls/{n}": 10,
  // The page bundles render their bodies' Markdown: + one issues lookup, one accounts lookup, one engine call (src/bodies.ts).
  "GET {repo}/pulls/{n}/page": 13,
  "GET {repo}/pulls/{n}/view": 10,
  "GET {repo}/issues/{n}/page": 11,
  "GET {repo}/issues/{n}/lists": 6,
  "GET {repo}/pulls/{n}/comments": 4,
  "GET {repo}/pulls/{n}/commits": 7,
  "GET {repo}/pulls/{n}/files": 6,
  "GET {repo}/pulls/{n}/merge": 4,
  "GET {repo}/pulls/{n}/requested_reviewers": 5,
  "GET {repo}/pulls/{n}/reviews": 4,
  "GET {repo}/pulls/{n}/reviews/{n}/comments": 4,
  "GET {repo}/pulls/{n}/threads": 4,
  "GET {repo}/pulls/{n}/threads/{n}": 5,
  "GET {repo}/pulls/comments": 4,
  "GET {repo}/rules/branches/{branch}": 4,
  "GET {v3}/assignees": 4,
  "GET {v3}/branches/{branch}/protection": 2,
  "GET {v3}/issues": 4,
  "GET {v3}/issues/{n}": 5,
  "GET {v3}/issues/{n}/comments": 5,
  "GET {v3}/issues/{n}/events": 5,
  "GET {v3}/issues/{n}/timeline": 5,
  "GET {v3}/issues/comments": 4,
  "GET {v3}/labels": 4,
  "GET {v3}/labels/{name}": 4,
  "GET {v3}/milestones": 4,
  "GET {v3}/pulls": 4,
  // List pull requests associated with a commit: auth 3 + one Repo DO read (commitPulls), as GET pulls.
  "GET {v3}/commits/{sha}/pulls": 4,
  "GET {v3}/commits/{sha}/pulls (304)": 4,
  "GET {v3}/pulls/{n}": 10,
  // The page bundles render their bodies' Markdown: + one issues lookup, one accounts lookup, one engine call (src/bodies.ts).
  "GET {v3}/pulls/{n}/page": 13,
  "GET {v3}/pulls/{n}/view": 10,
  "GET {v3}/issues/{n}/page": 11,
  "GET {v3}/issues/{n}/lists": 6,
  "GET {v3}/pulls/{n}/comments": 4,
  "GET {v3}/pulls/{n}/commits": 8,
  "GET {v3}/pulls/{n}/files": 6,
  "GET {v3}/pulls/{n}/requested_reviewers": 5,
  "GET {v3}/pulls/{n}/reviews": 4,
  "GET {v3}/pulls/{n}/reviews/{n}/comments": 4,
  "GET {v3}/pulls/{n}/threads": 4,
  "GET {v3}/pulls/{n}/threads/{n}": 5,
  "GET {v3}/pulls/comments": 4,
  "GET {v3}/rules/branches/{branch}": 4,
  "GET /api/pulls": 2,
  // Conversations (conversations/routes.ts): authorize ≤3 + one Repo DO read, both kinds of subject.
  "GET {repo}/conversations": 4,
  // + the viewer's Inbox on the first page (push/presence.ts viewing), and the entries' Markdown
  // as HTML (bodies.ts: linkFacts, the accounts directory, the engine: at most 3, whatever the page holds).
  "GET {repo}/conversations/{subject}": 8,
  // Writes: authorize ≤3 + the target (1) + a file's commits (≤ 3, a taken name the next), or its
  // blob and commit twice (a moved file re-read once); a database subject's is its issue route's.
  "POST {repo}/conversations": 7,
  "POST {repo}/conversations/{subject}/entries": 7,
  "PATCH {repo}/conversations/{subject}": 8,
  "POST {repo}/conversations/{subject}/promote": 8, // as PATCH: the target, then ≤ 2 rounds of the file read and one commit
  "PATCH {repo}/conversations/{subject}/entries/{entry}": 8, // as PATCH: a comment file's read and commit, ≤ 2 rounds
  "DELETE {repo}/conversations/{subject}/entries/{entry}": 8,
  "PATCH {repo}/issues/{n}": 11, // an issue file: the miss, the file, its conversation's PATCH (≤ 5 past auth), the file again
  "PATCH {repo}/issues/comments/{n}": 10, // a comment file: the id read, PATCH …/entries/{entry}, the read again
  "PATCH {repo}/labels/{name}": 4,
  "PATCH {repo}/pulls/{n}": 7,
  "PATCH {v3}/issues/{n}": 11,
  "PATCH {v3}/pulls/{n}": 7,
  "POST {repo}/issues": 6,
  "POST {repo}/issues/{n}/assignees": 6,
  "POST {repo}/issues/{n}/comments": 10, // an issue file: the miss, the file, its conversation's POST entries (≤ 4 past auth), the new comment's id
  "POST {repo}/issues/{n}/labels": 5,
  "POST {repo}/issues/{n}/reactions": 6,
  "POST {repo}/issues/comments/{n}/reactions": 6,
  "POST {repo}/labels": 4,
  "POST {repo}/milestones": 4,
  "POST {repo}/pulls": 10,
  "POST {repo}/pulls/{n}/comments": 8,
  "POST {repo}/pulls/{n}/comments/{n}/replies": 5,
  "POST {repo}/pulls/{n}/requested_reviewers": 7,
  "POST {repo}/pulls/{n}/reviews": 8,
  // Push hooks on the head branch's move: a Loader call, the code on a cold isolate, the runs: +3.
  "POST {repo}/pulls/{n}/suggestions": 12,
  "POST {v3}/issues": 6,
  "POST {v3}/issues/{n}/comments": 10,
  "POST {v3}/issues/{n}/labels": 5,
  "POST {v3}/labels": 4,
  "POST {v3}/milestones": 4,
  "POST {v3}/pulls": 10,
  "POST {v3}/pulls/{n}/comments/{n}/replies": 5,
  "POST {v3}/pulls/{n}/requested_reviewers": 7,
  "POST {v3}/pulls/{n}/reviews": 8,
  "PUT {repo}/branches/{branch}/protection": 3,
  "PUT {repo}/issues/{n}/lock": 4,
  "PUT {repo}/protected": 2,
  // Push hooks (pulls/merge.ts) add ≤2 to a merge: a Loader call and the code on a cold isolate.
  "PUT {repo}/pulls/{n}/merge": 12,
  "PUT {repo}/pulls/{n}/reviews/{n}/dismissals": 6,
  "PUT {repo}/pulls/{n}/threads/{n}/resolution": 6,
  "PUT {v3}/branches/{branch}/protection": 4,
  "PUT {v3}/issues/{n}/lock": 4,
  "PUT {v3}/pulls/{n}/merge": 10,
  "PUT {v3}/pulls/{n}/threads/{n}/resolution": 6,
  // Measured once each (their cost doesn't depend on size):
  "DELETE {v3}/issues/{n}/labels": 4,
  "DELETE {v3}/issues/{n}/lock": 4,
  "DELETE {v3}/issues/comments/{n}/reactions/{id}": 4,
  "DELETE {v3}/labels/{name}": 4,
  "DELETE {v3}/milestones/{n}": 4,
  "DELETE {v3}/pulls/comments/{n}": 5,
  "GET {v3}/issues/{n}/labels": 4,
  "GET {v3}/issues/{n}/reactions": 5,
  "GET {v3}/issues/comments/{n}/reactions": 5,
  "GET {v3}/pulls/{n}/reviews/{n}": 4,
  "GET {v3}/pulls/comments/{n}": 4,
  "GET {v3}/pulls/comments/{n}/reactions": 6,
  "PATCH {v3}/milestones/{n}": 4,
  "PATCH {v3}/pulls/comments/{n}": 6,
  "POST {v3}/issues/comments/{n}/reactions": 6,
  "POST {v3}/pulls/comments/{n}/reactions": 7,
  "PUT {v3}/issues/{n}/labels": 5,
  "PUT {v3}/pulls/{n}/reviews/{n}": 5,
  // Pending reviews (pulls/pending.ts): authorize, the pull request, one Repo DO write; a
  // comment's diff hunk is one engine read; submitting is a review made in one call.
  "POST {v3}/pulls/{n}/reviews/{n}/comments": 8,
  "POST {v3}/pulls/{n}/reviews/{n}/events": 8,
  "DELETE {v3}/pulls/{n}/reviews/{n}": 5,
  // Rulesets (pulls/protection.ts): authorize and one Repo DO read.
  "GET {v3}/rulesets": 4,
  "GET {v3}/rulesets/{n}": 4,
  // Ruleset writes (rest/branches.ts): authorize, the rules, the default branch (when asked),
  // the old pattern's removal (when it moves), the write.
  "POST {v3}/rulesets": 6,
  "PUT {v3}/rulesets/{n}": 7,
  "DELETE {v3}/rulesets/{n}": 5,
};
export const QUEUE_CEILINGS: Record<string, number> = {
  // pull_request opened/reopened/synchronize: mergeability, size, code owners and paths in one
  // engine call (state, engine, Repo DO).
  "pull_request.opened": 3,
  "pull_request.reopened": 3,
  "pull_request.synchronize": 3,
  // push: commit refs (closing keywords: state, merged pull request, engine log, Repo DO = 4), or
  // a fork's branch with outgoing pull requests re-synced (pulls/forks.ts syncForkPulls: state 1,
  // 3 pull requests, tenant and readers 2, 3 × (adopt, sync) = 12; the branch's pull requests past
  // 3 go on as one collab.fork_sync, 1 more = 13). A push that is both reads its commits and sends
  // the re-sync on as collab.fork_sync (4 + 1). The ceiling is the code's bound.
  // A push's commits past a page (pulls/consumer.ts MAX_PUSH_COMMITS, COMMIT_PAGE_CHARS) go on as
  // collab.commit_refs pages: each page 4 and the next page's send 1, so a push's own first page
  // is 5 when more follow (4 + 1 + the fork re-sync's send 1 is 6, under push's 13).
  // Closing numbers no database issue holds (issue files') go on as collab.close_files: one more
  // send (a page 6; a push's first page 7, under 13).
  push: 13,
  "collab.commit_refs": 6,
  "collab.fork_sync": 13,
  // Issue files a push closes (conversations/close.ts), one branch an envelope: Repo DO, engine
  // blobs, the commit; read again once if the branch moved (6); the rest on as one send (7).
  "collab.close_files": 7,
  // A deleted repository (pulls/forks.ts forkDeleted): one Repo DO call per outgoing pull request
  // and per incoming fork, FORK_LINKS_ON_DELETE (5) each: 10 by construction. test:api measures 5
  // (one of each kind, three repositories); the ceiling is the code's bound, not driven.
  "repository.deleted": 10,
  // One due pull per message: job 1 + authorizeAs 3 + mergePullNow ≤ 8 (push hooks' Loader and code
  // included) + autoMergeMissed or autoMergeRefused ≤ 1.
  "collab.auto_merge": 13,
  // A public repository's issue naming others: one Repo DO call per target, at most MAX_FOREIGN_REFS (3).
  "collab.cross_reference_out": 3,
  // The merge queue's steps (pulls/queue.ts), one entry each: build = queueBuildJob, engine merge,
  // queueBuilt; land = queueLandJob ‖ authorizeAs (3), the enqueuer's path check's changed paths
  // (engine) 1, queueLand; enqueue and tick one Repo DO call.
  // build + push hooks: a Loader call, the code on a cold isolate, a refused group's pack delete.
  "collab.queue.build": 6,
  "collab.queue.land": 6,
  "collab.queue.enqueue": 1,
  "collab.queue.tick": 1,
  // Mergeability after a base moved (pulls/mergeable.ts): a page queues its checks (Repo DO 1,
  // however many pull requests the base has); a pull's check is the job, engine, note (3).
  "collab.mergeable.page": 1,
  "collab.mergeable.pull": 3,
  // Auto-merge's re-check and a head's checks past their first page (pulls/automerge.ts,
  // pulls/store.ts): the next page and a step for the rest, one Repo DO call.
  "collab.mergeable.auto": 1,
  "collab.mergeable.head": 1,
};

// Every collab route (issues/routes.ts, pulls/routes.ts, pulls/protection.ts, issues
// timeline/events): each must be measured, under /api/repos or /api/v3.
export const ROUTES = [
  "PUT /pulls/{n}/auto-merge",
  "DELETE /pulls/{n}/auto-merge",
  "PUT /pulls/{n}/queue",
  "DELETE /pulls/{n}/queue",
  "GET /merge-queue",
  "GET /assignees",
  "GET /assignees/{login}",
  "GET /branches/{branch}/protection",
  "PUT /branches/{branch}/protection",
  "DELETE /branches/{branch}/protection",
  "GET /rules/branches/{branch}",
  "PUT /protected",
  "GET /issues",
  "POST /issues",
  "GET /issues/{n}",
  "PATCH /issues/{n}",
  "POST /issues/{n}/assignees",
  "DELETE /issues/{n}/assignees",
  "GET /issues/{n}/comments",
  "POST /issues/{n}/comments",
  "GET /issues/{n}/timeline",
  "GET /issues/{n}/events",
  "GET /issues/{n}/labels",
  "POST /issues/{n}/labels",
  "PUT /issues/{n}/labels",
  "DELETE /issues/{n}/labels",
  "DELETE /issues/{n}/labels/{name}",
  "PUT /issues/{n}/lock",
  "DELETE /issues/{n}/lock",
  // Ours: the pages' bundles, each a fixed set of parts (pull page: GET pull's calls exactly, fork check included; conversation; menus;
  // the pull's view for GraphQL: the page's calls, with comments, head checks and required contexts from the same Repo DO read).
  "GET /issues/{n}/page",
  "GET /issues/{n}/lists",
  "GET /pulls/{n}/page",
  "GET /pulls/{n}/view",
  "GET /issues/{n}/reactions",
  "POST /issues/{n}/reactions",
  "DELETE /issues/{n}/reactions/{id}",
  "GET /issues/comments",
  "GET /issues/comments/{n}",
  "PATCH /issues/comments/{n}",
  "DELETE /issues/comments/{n}",
  "GET /issues/comments/{n}/reactions",
  "POST /issues/comments/{n}/reactions",
  "DELETE /issues/comments/{n}/reactions/{id}",
  "GET /labels",
  "POST /labels",
  "GET /labels/{name}",
  "PATCH /labels/{name}",
  "DELETE /labels/{name}",
  "GET /milestones",
  "POST /milestones",
  "GET /milestones/{n}",
  "PATCH /milestones/{n}",
  "DELETE /milestones/{n}",
  "GET /pulls",
  "GET /commits/{sha}/pulls",
  "POST /pulls",
  "GET /pulls/{n}",
  "PATCH /pulls/{n}",
  "GET /pulls/{n}/comments",
  "POST /pulls/{n}/comments",
  "POST /pulls/{n}/comments/{n}/replies",
  "GET /pulls/{n}/commits",
  "GET /pulls/{n}/files",
  "GET /pulls/{n}/merge",
  "PUT /pulls/{n}/merge",
  "GET /pulls/{n}/requested_reviewers",
  "POST /pulls/{n}/requested_reviewers",
  "DELETE /pulls/{n}/requested_reviewers",
  "GET /pulls/{n}/reviews",
  "POST /pulls/{n}/reviews",
  "GET /pulls/{n}/reviews/{n}",
  "PUT /pulls/{n}/reviews/{n}",
  "GET /pulls/{n}/reviews/{n}/comments",
  "PUT /pulls/{n}/reviews/{n}/dismissals",
  "POST /pulls/{n}/reviews/{n}/comments",
  "POST /pulls/{n}/reviews/{n}/events",
  "DELETE /pulls/{n}/reviews/{n}",
  "GET /rulesets",
  "GET /rulesets/{n}",
  "POST /rulesets",
  "PUT /rulesets/{n}",
  "DELETE /rulesets/{n}",
  "POST /pulls/{n}/suggestions",
  "GET /pulls/{n}/threads",
  "GET /pulls/{n}/threads/{n}",
  "PUT /pulls/{n}/threads/{n}/resolution",
  "DELETE /pulls/{n}/threads/{n}/resolution",
  "GET /pulls/comments",
  "GET /pulls/comments/{n}",
  "PATCH /pulls/comments/{n}",
  "DELETE /pulls/comments/{n}",
  "GET /pulls/comments/{n}/reactions",
  "POST /pulls/comments/{n}/reactions",
  // Overlap (V3, overlap/store.ts): who else is changing these files.
  "GET /overlaps",
  "GET /projects",
  "POST /projects",
  "GET /board",
  "GET /issues/schema",
  "GET /issues/counts",
  "GET /conversations",
  "GET /conversations/{subject}",
  "POST /conversations",
  "POST /conversations/{subject}/entries",
  "PATCH /conversations/{subject}",
  "POST /conversations/{subject}/promote",
  "PATCH /conversations/{subject}/entries/{entry}",
  "DELETE /conversations/{subject}/entries/{entry}",
];

export function collabAuditCheck(t: Helpers, log: string) {
  const check: Helpers["check"] = t.check;
  const expect: Helpers["expect"] = t.expect;
  return check(
    "collab: subrequests per route at the worst cases, each within its ceiling (an unaudited route fails)",
    async () => {
      expect(
        missing.length === 0,
        `collab responses without x-githost-subrequests: ${missing.slice(0, 5).join(", ")}`,
      );
      const table = [...costs].sort(([a], [b]) => a.localeCompare(b));
      const queue = [...queueCosts(log)].sort(([a], [b]) => a.localeCompare(b));
      console.log(
        `collab subrequests (most seen per route):\n${table.map(([k, n]) => `  ${String(n).padStart(2)}  ${k}`).join("\n")}`,
      );
      console.log(
        `collab queue (most seen per job kind):\n${queue.map(([k, n]) => `  ${String(n).padStart(2)}  ${k}`).join("\n")}`,
      );
      const ceiling = (k: string): number | undefined => {
        const c = CEILINGS[k.replace(/ \(conditional 200\)$/, "")];
        return c === undefined
          ? undefined
          : / \(conditional 200\)$/.test(k)
            ? c + 1
            : c;
      };
      const over = table
        .filter(([k, n]) => ceiling(k) === undefined || n > ceiling(k)!)
        .map(
          ([k, n]) =>
            `${k}: ${n}, ceiling ${ceiling(k) ?? "none: audit the route"}`,
        );
      const qover = queue
        .filter(([k, n]) => !(k in QUEUE_CEILINGS) || n > QUEUE_CEILINGS[k]!)
        .map(
          ([k, n]) =>
            `queue ${k}: ${n}, ceiling ${QUEUE_CEILINGS[k] ?? "none: audit the job"}`,
        );
      const seen = new Set(
        table.map(([k]) => k.replace(/ \{(repo|v3)\}/, " ")),
      );
      const unmeasured = ROUTES.filter((r) => !seen.has(r));
      expect(
        unmeasured.length === 0,
        `collab routes never measured: ${unmeasured.join(", ")}`,
      );
      expect(
        queue.length > 0,
        "no collab queue invocations in serve's log (serve without GITHOST_AUDIT=1?)",
      );
      // The queue ceilings are per job: hold githost-collab to one message per invocation.
      for (const mode of ["local", "production"] as const) {
        const sizes = resources(mode)
          .queues.consumers.filter((c) => c.queue === "githost-collab")
          .map((c) => c.maxBatchSize);
        expect(
          sizes.length >= 1 && sizes.every((n) => n === 1),
          `${mode}: githost-collab's consumer must have max_batch_size 1 (the queue ceilings are per job), found ${JSON.stringify(sizes)}`,
        );
      }
      expect(
        queue.every(([k]) => !k.includes("+")),
        "a collab queue invocation carried more than one job kind",
      );
      expect(over.length + qover.length === 0, [...over, ...qover].join("; "));
    },
  );
}
