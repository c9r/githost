// Platform's subrequest audit (the charter: no request may make a number of subrequests that
// grows with anything; production enforces what local development doesn't). Every request this
// run makes to a platform route is recorded with the gateway's counter (`x-githost-subrequests`,
// required: a missing header fails), `budgetChecks` drives each route at its worst case (an org
// with 100 members and 50 teams, a repository with 100 collaborators and 50 team grants, 100+
// repositories at the largest page size, a token scoped to 100 repositories, 100 agents, an
// acceptance repository with 100 grants, the git auth path for each, a 50-ref push), and `auditCheck` holds every
// route to its ceiling. A platform route without a ceiling fails: audit it, then add it.
// Why each count is fixed: the table in the program repository, projects/platform/notebooks/api.md.

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { unthrottle } from "./unthrottle.ts";
import { join } from "node:path";
import { must, type CallOpts, type Helpers } from "./types.ts";
import { USER_ENDPOINTS } from "../../apps/gateway/src/accounts/names.ts";

/** A principal as the tests read it: its name and token. */
interface Account {
  name: string;
  token: string;
}
/** A response that says whether it was a restore (the admin restore routes). */
interface Restored {
  restore?: boolean;
}

const HEADER = "x-githost-subrequests";

/**
 * Each platform route's ceiling: the most it was measured at, at the worst cases below. Keys are
 * `<METHOD> <normalized path>` (see `routeOf`). The agents routes and token rotation are
 * plat-accounts' measured counts (apps/gateway/test/accounts-budget.test.ts), listed ahead of #29.
 */
export const CEILINGS: Record<string, number> = {
  "DELETE /api/orgs/{org}/members/{u}": 7, // + hideRemoved: the tenants from the directory, the owner's tenant's revoke, and the hide in the person's home when it is another (src/events/tenant-reads.ts)
  "DELETE /api/principals/{n}/token": 3, // + the owner's agents list, for an agent a person or org owns (accounts-budget.test.ts)
  "DELETE /api/repos/{r}": 7, // + the directory's mark before the Repo DO's delete (src/accounts/create.ts)
  "DELETE /api/v3/notifications/threads/{id}": 2,
  "DELETE /api/v3/orgs/{org}/agents/{a}": 6,
  "DELETE /api/v3/orgs/{org}/members/{u}": 8, // + hideRemoved: the tenants from the directory, the owner's tenant's revoke, and the hide in the person's home when it is another (src/events/tenant-reads.ts)
  "DELETE /api/v3/orgs/{org}/memberships/{u}": 8, // + hideRemoved: the tenants from the directory, the owner's tenant's revoke, and the hide in the person's home when it is another (src/events/tenant-reads.ts)
  "DELETE /api/v3/orgs/{org}/teams/{t}": 4,
  "DELETE /api/v3/orgs/{org}/teams/{t}/memberships/{u}": 4,
  "DELETE /api/v3/orgs/{org}/teams/{t}/repos/{o}/{r}": 5,
  "DELETE /api/v3/repos/{o}/{r}": 6, // + the directory's mark before the Repo DO's delete
  "DELETE /api/v3/repos/{o}/{r}/collaborators/{u}": 7, // + hideRemoved: the tenants from the directory, the owner's tenant's revoke, and the hide in the person's home when it is another (src/events/tenant-reads.ts)
  // Delegation (api/decisions.ts): authorize ≤3 + 1 Repo DO call. The DO's own Account DO call
  // (≤1, a new principal's id) is reported in x-githost-do-subrequests and held in delegation.ts.
  "GET /api/v3/repos/{o}/{r}/decisions": 4,
  // Provenance (provenance/routes.ts): one commit's = authorize ≤3 + 1 Repo DO (ref and record
  // together) + 1 engine (its trailers); attach = authorize ≤3 + 1 Repo DO (all or nothing).
  "GET /api/v3/repos/{o}/{r}/provenance/{sha}": 5,
  "POST /api/v3/repos/{o}/{r}/provenance/sessions": 4,
  "GET /api/v3/repos/{o}/{r}/decisions/{id}": 4,
  "POST /api/v3/repos/{o}/{r}/decisions": 4,
  "POST /api/v3/repos/{o}/{r}/decisions/{id}": 4,
  "DELETE /api/v3/repos/{o}/{r}/hooks/{n}": 5,
  "DELETE /api/v3/user": 1, // a 405: unmatched methods authenticate, so they're charged and carry the rate headers
  "DELETE /api/v3/user/agents/{a}": 5,
  "DELETE /api/v3/user/tokens/{id}": 2,
  "GET /acceptance/repos/{n}/log": 1,
  // The image proxy (apps/gateway/src/imageproxy.ts): one Cache API match, at most three fetches
  // (the image and two redirects, each counted, as Cloudflare counts them), one Cache API put.
  // Held at its worst case in apps/gateway/test/imageproxy.test.ts.
  "GET /-/img/{mac}/{url}": 5,
  "HEAD /-/img/{mac}/{url}": 5,
  "GET /api/agents": 4, // step 4b: the caller's (or ?org='s) Tenant + the directory's rows; + 1 for an org's or an agent's home not on its credential
  "GET /api/agents/{n}": 4, // the same; a site administrator: the directory + the principal's home Tenant
  "GET /api/agents/{n}/activity": 2,
  // The feed (one Tenant DO, src/events/tenant-reads.ts): authenticate, + with `repo=` the
  // repository's tenant from the directory, + one probe; `wait=` long-polls by at most 3 probes
  // (reads.md decision 3), whatever the wait: 1 + 1 + 3.
  "GET /api/events": 5,
  "GET /api/me": 2, // verify; a token that doesn't verify is charged to its IP too (H4 4a: +1 AnonLimiter call)
  "GET /api/me/orgs": 2,
  // Sign-in settings and identities from D1 (src/registry-client.ts): the instance's facts are one
  // query (+1 AnonLimiter from outside); identities, verify + one D1 batch.
  "GET /api/instance": 2,
  "GET /api/signin": 2,
  "GET /api/me/identities": 2,
  "GET /api/orgs/{org}/teams/{t}/repos": 3,
  "GET /api/repos": 2,
  "GET /api/repos/{r}": 5,
  "GET /api/repos/{r}/events": 6, // authorize ≤3 (its policy names the tenant) + ≤3 Tenant probes (wait=)
  "GET /api/repos/{r}/log": 4,
  // The record summary (src/repo/record.ts), the root's page or a project's (`?project=`): authorize ≤3 + 1 Repo DO read. Computed by the Repo
  // DO's alarm after ref updates (engine 1 + D1 ≤1 there), never on a read.
  "GET /api/repos/{r}/record": 4,
  // A board (src/repo/record.ts readBoard): authorize ≤3 + 1 Repo DO read of the issue index.
  "GET /api/repos/{r}/record/board": 4,
  // A board's columns (src/conversations/routes.ts changeColumns): authorize ≤3, then ≤ 2 rounds of
  // the plan (1 Repo DO), the schema file and the issues it moves (1 engine read) and a commit.
  "POST /api/repos/{r}/record/board/columns": 9,
  "PATCH /api/repos/{r}/record/board/columns/{value}": 9,
  "DELETE /api/repos/{r}/record/board/columns/{value}": 9,
  // An issue file and a page of its comments (src/repo/record.ts readConversation): authorize ≤3 + 1 Repo DO read of the index.
  "GET /api/repos/{r}/record/conversation": 4,
  // A project's issues' front-matter value counts (src/repo/record.ts readValueCounts): authorize ≤3 + 1 Repo DO read.
  "GET /api/repos/{r}/record/counts": 4,
  // A project's issue schema (src/repo/issue-schema.ts): authorize ≤3 + 1 Repo DO read.
  "GET /api/repos/{r}/record/schema": 4,
  // One decision (src/repo/record.ts readDecision): authorize ≤3 + 1 Repo DO read of the index, its pusher joined there.
  "GET /api/repos/{r}/decisions/{path}": 4,
  // ?wait= too (events/slots.ts take): one Inbox call, which holds the wait itself.
  "GET /api/v3/notifications": 2,
  "POST /api/v3/notifications/deliveries/{id}/ack": 2,
  // Opening a subject reads it (MCP issue, pull_request): authenticate 1 + the Inbox DO 1.
  "POST /api/v3/notifications/read": 2,
  "GET /api/v3/notifications/count": 2,
  "GET /api/v3/notifications/threads/{id}": 2,
  "GET /api/v3/orgs/{org}": 3,
  "GET /api/v3/orgs/{org}/agents": 4,
  "GET /api/v3/orgs/{org}/members": 5,
  "GET /api/v3/orgs/{org}/members/{u}": 4,
  "GET /api/v3/orgs/{org}/memberships/{u}": 5,
  "GET /api/v3/orgs/{org}/repos": 4,
  "GET /api/v3/orgs/{org}/teams": 4,
  "GET /api/v3/orgs/{org}/teams/{t}": 4,
  "GET /api/v3/orgs/{org}/teams/{t}/members": 5,
  "GET /api/v3/orgs/{org}/teams/{t}/memberships/{u}": 5,
  "GET /api/v3/orgs/{org}/teams/{t}/repos": 5,
  "GET /api/v3/repos/{o}/{r}": 6,
  "GET /api/v3/repos/{o}/{r}/collaborators": 6, // + V2: the tenant once more for the page's agents' ancestors not on the page (their limited_by)
  "GET /api/v3/repos/{o}/{r}/collaborators/{u}": 6,
  "GET /api/v3/repos/{o}/{r}/collaborators/{u}/permission": 6,
  "GET /api/v3/repos/{o}/{r}/events": 5,
  "GET /api/v3/repos/{o}/{r}/hooks": 4,
  "GET /api/v3/repos/{o}/{r}/hooks/{n}": 4,
  "GET /api/v3/repos/{o}/{r}/hooks/{n}/config": 4,
  "GET /api/v3/repos/{o}/{r}/hooks/{n}/deliveries": 5,
  "GET /api/v3/repos/{o}/{r}/hooks/{n}/deliveries/{n}": 5,
  "GET /api/v3/repos/{o}/{r}/notifications": 4,
  "GET /api/v3/repos/{o}/{r}/teams": 6,
  "POST /api/v3/user/runners": 3,
  // verify, the goal repo's config, the agent, the runner's queue, an undo; with a role, its guide
  // (runners/guide.ts: the program's authorize ≤ 3, its tip, two engine reads): + 6.
  "POST /api/v3/users/{u}/sessions": 11,
  // verify, the old session's read, its role's guide (6), the goal's config, the start, the queue, an undo
  "POST /api/v3/users/{u}/sessions/{id}/renew": 12,
  "POST /api/v3/users/{u}/sessions/{id}/usage": 4, // verify, the agent, its owner's list (runners/usage-sql.ts), the turn that spent its budget tells its supervisor's Inbox
  "POST /api/v3/user/sessions/{id}/usage": 4, // the same, the caller's own
  // V9 (runners/budget-routes.ts): verify, the agent; funding: + the funder agent's allot, an org
  // owner not in its chain's ownerView and the agent again, and the release when refused.
  "GET /api/v3/users/{u}/budget": 2,
  "POST /api/v3/users/{u}/budget": 6,
  // The reach read (runners/reach-routes.ts): the viewer's authorize on ?repo= (≤ 3), the agent, its own
  // role there (authorizeAs: its profile, the Repo), the goal's title. Measured 6 (test/reach.test.ts).
  "GET /api/v3/users/{u}/reach": 7,
  "POST /api/v3/users/{u}/messages": 3, // verify, the recipient's Account (its root), its Inbox (events/messages.ts)
  "GET /api/v3/users/{u}/sessions": 2, // verify, the agent
  // A goal: verify, the agent, its Inbox (the goal line, events/goal.ts), an asleep one's runner
  // queue. A role: verify, the session's read, its guide (≤ 6), the agent, its Inbox: 10.
  "PATCH /api/v3/users/{u}/sessions/{id}": 10,
  "GET /api/v3/user": 2, // verify; a token that doesn't verify is charged to its IP too (H4 4a: +1 AnonLimiter call)
  // Plans (api/plan.ts): authenticate 1 + the Account DO 1 (an agent's owner is asked by its DO, not here).
  "GET /api/v3/user/plan": 2,
  // Account notices (events/notifications.ts): authenticate 1 + the Inbox DO 1.
  "GET /api/v3/user/notices": 2,
  // Watches and read markers (api/v3-watches.ts, events/notifications.ts): authenticate 1 + the Inbox DO 1.
  "GET /api/v3/user/watches": 2,
  // Mutes (api/v3-mutes.ts): authenticate 1 + the Inbox DO 1 (a page and its total; a scoped token's filter is in its query).
  "GET /api/v3/user/mutes": 2,
  "PUT /api/v3/user/marks/{thing}": 2,
  "GET /api/v3/orgs/{org}/plan": 2,
  "GET /api/v3/user/agents": 3,
  "GET /api/v3/user/orgs": 3,
  "GET /api/v3/user/repos": 3,
  "GET /api/v3/user/repository_invitations": 3,
  "PATCH /api/v3/user/repository_invitations/{id}": 6,
  "DELETE /api/v3/user/repository_invitations/{id}": 6,
  "GET /api/v3/repos/{o}/{r}/invitations": 4,
  "DELETE /api/v3/repos/{o}/{r}/invitations/{id}": 6,
  "GET /api/v3/users/{u}/repository_invitations": 5,
  "PATCH /api/v3/users/{u}/repository_invitations/{id}": 8,
  "DELETE /api/v3/users/{u}/repository_invitations/{id}": 8,
  "GET /api/v3/user/tokens": 2,
  // Authenticated since rate limits (verify, or anonymous from outside: the AnonLimiter binding),
  // then the profile; for the built-in `acceptance` org, its ensure call too.
  "GET /api/v3/users/{u}": 3,
  // Rate limits (docs/api/rate-limits.md "Rate limits"): GET /rate_limit is verify's answer; caps cost the
  // agent's Account DO (and for an org, its owner view); the admin form, the account's DO.
  "GET /api/v3/rate_limit": 1,
  "PATCH /api/v3/user/agents/{a}": 2,
  "PATCH /api/v3/orgs/{org}/agents/{a}": 3,
  "PATCH /api/v3/admin/users/{u}/rate_limit": 2,
  "GET /api/v3/users/{u}/repos": 4,
  // An agent's, by its owner: the caller's credential, the agent's profile, its tokens.
  "GET /api/v3/users/{u}/tokens": 3,
  // 4, plus a push's discovery prewarming the engine (src/prewarm.ts) the first time in a while.
  "GET {git}/info/refs": 4,
  "PATCH /api/orgs/{org}": 3,
  "PATCH /api/repos/{r}": 4,
  "PATCH /api/v3/notifications/threads/{id}": 2,
  "PATCH /api/v3/orgs/{org}": 4,
  "PATCH /api/v3/repos/{o}/{r}": 7,
  "PATCH /api/v3/repos/{o}/{r}/hooks/{n}": 5,
  "PATCH /api/v3/repos/{o}/{r}/hooks/{n}/config": 5,
  "PATCH /api/v3/user": 2,
  "POST /acceptance/agents": 3,
  // The directory's create is its primary read and its write, then the Repo DO, then the settle (src/accounts/create.ts).
  "POST /acceptance/repos": 4,
  // A site admin's named owners are invited, 3 calls each (threat review H6).
  "POST /api/orgs": 11,
  "POST /api/orgs/{org}/teams": 3,
  "POST /api/principals": 3,
  "POST /api/principals/{n}/token": 5, // + the owner's agents list, as DELETE
  "POST /api/repos": 6,
  "POST /api/session": 1,
  "POST /api/users": 3,
  "POST /api/v3/orgs/{org}/agents": 6,
  "POST /api/v3/orgs/{org}/agents/{a}/restore": 6,
  "POST /api/v3/orgs/{org}/repos": 7,
  "POST /api/v3/orgs/{org}/teams": 5,
  "POST /api/v3/repos/{o}/{r}/hooks": 5,
  "POST /api/v3/repos/{o}/{r}/hooks/{n}/deliveries/{n}/attempts": 5,
  "POST /api/v3/repos/{o}/{r}/hooks/{n}/pings": 5,
  // Authentication, the owner's Account, the caller's list (add, made) and D1; an agent
  // giving a grant with a repository list: + the directory's ids (one D1 query); an agent: + its
  // budget's allot (V9), and its release when the agent isn't made. Fixed: 8.
  "POST /api/v3/user/agents": 8,
  "POST /api/v3/user/agents/{a}/restore": 5,
  "POST /api/v3/user/repos": 6,
  "POST /api/v3/user/tokens": 2,
  "POST /api/v3/users/{u}/tokens": 4,
  // V2-3 (api/agents.ts retireAgent): authentication + the agent's Account + D1; an org's owner not in its chain: + the org's ownerView + the Account again.
  "POST /api/v3/users/{u}/retire": 6, // + its runner's queue, for the retire job
  // V2-2 (api/agents.ts adoptAgent): authentication + the agent's Account (+ the org's ownerView) + reparent + D1 + the owner's list.
  "POST /api/v3/users/{u}/adopt": 6,
  // A push: Account 1 + Repo 2 (authorize with its start; the CAS) + engine 1 + (an R2 delete if
  // refused, or a search send if the default branch moved). Push hooks (src/pushhooks/): +0 when
  // nothing matches; +1 Loader call when a program hook matches, +1 Repo DO (the code) on a cold
  // isolate; a push that registers a new register.ts +1 Loader call. Worst: 5 + 3 (tests/api/pushhooks.ts).
  "POST {git}/git-receive-pack": 8,
  "PUT /api/orgs/{org}/members/{u}": 9,
  // A restore (scripts/backup.ts), administrators only, measured at the org of 100 members and the
  // repository of 100 collaborators: the D1 read, then the org's DO and the member's
  // memberships copy; or the repository's authorization, the D1 read and the Repo DO's write.
  "PUT /api/admin/orgs/{org}/members/{u}": 3,
  "PUT /api/admin/repos/{r}/grants/{u}": 3,
  "GET /api/admin/repos/{r}/tree-mirror": 4, // authorize ≤ 3 + the Repo DO's read (tests/api/files.ts)
  "GET /api/admin/repos/{r}/reclaim": 4, // authorize ≤ 3 + the Repo DO's read (tests/api/reclaim.ts)
  "GET /api/admin/repos/{r}/check": 4, // authorize ≤ 3 + the Repo DO's check (tests/api/reclaim.ts)
  "POST /api/admin/repos/{r}/kept/expire": 4, // authorize ≤ 3 + the Repo DO's write (tests/api/reclaim.ts)
  // githost's MCP server (src/mcp/, tests/api/mcp.ts): a tool is its route called in-process, so
  // its ceiling is the route's (mcp.ts checks each call costs exactly what the route does). The
  // discover, notifications and refusals before any route cost nothing; tools/list verifies the
  // token (+ its meter charge), and so does an agent's initialize, for its "Commit as" line.
  "MCP initialize": 2,
  "MCP server/discover": 0,
  "MCP ping": 0,
  // The views' page: static, bundled with the gateway (a person's connection only).
  "MCP resources/list": 0,
  "MCP resources/read": 0,
  "MCP (notification)": 0,
  "MCP (not a request)": 0,
  "MCP (unknown method)": 0,
  "MCP tools/call (unknown tool)": 0,
  "MCP tools/list": 2,
  "MCP tools/call repos": 2, // GET /api/repos
  // The agents' record (GET /api/repos/{r}/record, 4), and the connector's record, one of the read
  // routes below by its `read` (history, GET …/commits, is the most: 5).
  "MCP tools/call record": 5,
  "MCP tools/call program_status": 4,
  "MCP tools/call show_decision": 4, // decision's one route; the binding is sealed in-process
  "MCP tools/call view_decide": 9, // GET …/blob (is it the file as shown?), then POST …/files // the connector's: GET /api/repos/{r}/record
  // The sum of its routes: the person (2), open decisions and the pull requests waiting (an Inbox page and
  // a Tenant page, 4 together), notifications (2), then ≤ 3 decision pages at 4 each, for the rows' bindings.
  "MCP tools/call show_for_you": 20,
  "MCP tools/call show_project": 16, // the repository, its record, the plan's blob, the board, then the person's marker, read
  "MCP tools/call view_mark_seen": 3, // the person, then PUT /api/v3/user/marks/{thing}
  "MCP tools/call read_file": 4, // GET /api/repos/{r}/blob
  "MCP tools/call list_tree": 4, // GET /api/repos/{r}/tree
  "MCP tools/call log": 5, // GET /api/repos/{r}/commits
  "MCP tools/call compare": 4, // GET /api/repos/{r}/compare
  "MCP tools/call pull_request": 9, // POST /api/v3/notifications/read (2), then GET /api/repos/{r}/pulls/{n}
  "MCP tools/call take_delivery": 2, // GET /api/v3/notifications?wait=
  "MCP tools/call ack_delivery": 2, // POST /api/v3/notifications/deliveries/{id}/ack
  // A supervisor's (src/mcp/supervise.ts; measured in apps/gateway/test/supervise.test.ts): the sum
  // of its routes. GET /api/v3/users/{u}/sessions is 2 (verify, the agent).
  "MCP tools/call start_agent": 19, // POST /api/v3/user/agents (8), then POST …/sessions (11)
  "MCP tools/call agents": 3, // GET /api/v3/user/agents
  "MCP tools/call agent": 2, // GET …/sessions
  "MCP tools/call set_goal": 6, // GET …/sessions, then PATCH …/sessions/{id} (4)
  "MCP tools/call stop_agent": 6, // GET …/sessions, then POST …/stop: verify, the agent, the runner's queue, the agent again
  "MCP tools/call renew_agent": 14, // GET …/sessions, then POST …/renew: verify, the agent's read, the goal's config, its role's guide (6), the start, the queue, an undo
  "MCP tools/call retire_agent": 6, // POST /api/v3/users/{u}/retire
  "MCP tools/call transcript": 12, // GET …/sessions, then GET …/transcript: verify, the agent, ≤ 8 R2 reads
  "MCP tools/call report_usage": 4, // POST /api/v3/user/sessions/{id}/usage
  "MCP tools/call budget": 2, // GET /api/v3/users/{u}/budget
  "MCP tools/call fund": 6, // POST /api/v3/users/{u}/budget
  "MCP tools/call whoami": 13, // GET /api/me (2), GET …/sessions?per_page=1, the goal's conversation (5), then its project's GET /api/repos/{r}/record?project= (4)
  "MCP tools/call send": 15, // POST /api/v3/users/{u}/messages (3) for each recipient, at most 5
  "MCP tools/call session": 7, // GET /api/v3/user (2), GET /api/v3/users/{u}/sessions, then the goal's GET /api/repos/{r}/conversations/{s}
  "MCP tools/call pull_files": 5, // GET /api/repos/{r}/pulls/{n}/files
  "MCP tools/call open_pull_request": 10, // POST /api/repos/{r}/pulls (a fork's head is its worst)
  "MCP tools/call update_pull_request": 7, // PATCH /api/repos/{r}/pulls/{n}
  "MCP tools/call review_pull_request": 8, // POST …/pulls/{n}/reviews, or …/reviews/{id}/events
  "MCP tools/call merge_pull_request": 12, // PUT …/pulls/{n}/merge (push hooks its worst), …/auto-merge or …/queue
  "MCP tools/call cancel_merge": 5, // DELETE …/pulls/{n}/auto-merge or …/queue
  "MCP tools/call overlaps": 3, // GET /api/v3/repos/{o}/{r}/overlaps
  "MCP tools/call search": 3, // GET /api/v3/search/code, one repository
  "MCP tools/call commit_files": 5, // POST …/files: ≤ 5 with a stale tree mirror (tests/api/files.ts)
  "MCP tools/call project": 4, // GET /api/repos/{r}/record?project=
  "MCP tools/call board": 4, // GET /api/repos/{r}/record/board
  "MCP tools/call issues": 4, // GET /api/repos/{r}/conversations
  "MCP tools/call issue": 7, // POST /api/v3/notifications/read (2), then GET /api/repos/{r}/conversations/{subject} (5, presence included)
  "MCP tools/call open_issue": 7, // POST …/conversations: the target, then ≤ 3 commits (a taken name the next)
  "MCP tools/call comment": 7, // POST …/conversations/{subject}/entries: the same
  "MCP tools/call edit_comment": 8, // PATCH …/conversations/{subject}/entries/{entry}: as PATCH
  "MCP tools/call delete_comment": 8, // DELETE …/entries/{entry}: the same
  "MCP tools/call promote": 8, // POST …/conversations/{subject}/promote: as PATCH
  "MCP tools/call decision": 4, // GET /api/repos/{r}/decisions/{path}
  "MCP tools/call ask_decision": 5, // POST …/files, one new file
  // The owner's connector: githost as the OAuth authorization server for /mcp (oauth/oauth.ts).
  "GET /.well-known/oauth-protected-resource/mcp": 0, // fixed JSON
  "GET /.well-known/oauth-protected-resource": 0,
  "GET /.well-known/oauth-authorization-server": 0,
  "GET /oauth/authorize": 2, // the per-address limiter, the client's metadata document (cached per isolate)
  "POST /oauth/token": 2, // the per-address limiter, the owner's Account DO
  "GET /api/oauth/request": 1, // the session's verify (the request is sealed, read here)
  "POST /api/oauth/consent": 2, // the session's verify, the owner's DO mints the code
  "GET /api/user/connections": 2, // the session's verify, the owner's DO lists
  "DELETE /api/user/connections/{id}": 2, // the session's verify, the owner's DO revokes
  "MCP tools/call decide": 12, // GET …/decisions/<path> (may the caller decide?), GET …/blob, then POST …/files
  "MCP tools/call record_reported_decision": 9, // GET /api/repos/{r}/blob, then POST …/files: the two routes' sum
  "MCP tools/call watch": 5, // PUT /api/v3/repos/{o}/{r}/watches/{id}
  "MCP tools/call unwatch": 5, // DELETE …/watches/{id}
  "MCP tools/call watches": 2, // GET /api/v3/user/watches
  "MCP tools/call notifications": 2, // GET /api/v3/notifications
  "MCP tools/call read_notification": 2, // PATCH /api/v3/notifications/threads/{id}
  "PUT /api/orgs/{org}/teams/{t}/members/{u}": 3,
  "PUT /api/repos/{r}/protected": 2,
  "PUT /api/v3/notifications": 2,
  // The agent check, the org's DO, the invitee's and an agent owner's DOs, the inbox (threat review H6).
  "PUT /api/v3/orgs/{org}/memberships/{u}": 10,
  "GET /api/v3/orgs/{org}/invitations": 5,
  "DELETE /api/v3/orgs/{org}/invitations/{id}": 6,
  "GET /api/v3/user/memberships/orgs": 5,
  "GET /api/v3/user/memberships/orgs/{org}": 4,
  "PATCH /api/v3/user/memberships/orgs/{org}": 6,
  "DELETE /api/v3/user/memberships/orgs/{org}": 6,
  "GET /api/v3/users/{u}/memberships/orgs": 6,
  "PATCH /api/v3/users/{u}/memberships/orgs/{org}": 8,
  "DELETE /api/v3/users/{u}/memberships/orgs/{org}": 8,
  "PUT /api/v3/orgs/{org}/teams/{t}/memberships/{u}": 4,
  "PUT /api/v3/orgs/{org}/teams/{t}/repos/{o}/{r}": 5,
  // authorize, D1, the agent's Account DO (agents), the Repo DO, and for an invitation
  // the invitee's and an agent's owner's Account DOs and the inbox (threat review H6).
  "PUT /api/v3/repos/{o}/{r}/collaborators/{u}": 9,
  "PUT /api/v3/repos/{o}/{r}/notifications": 4,
};

const costs = new Map<string, { max: number; path: string; status: number }>(); // route → { max, path }
const missing: string[] = []; // platform requests that came back without the header
/**
 * GETs that wrote the directory (the gateway's `x-githost-directory-writes`, src/d1.ts): no read
 * may, so every read stays a replica's.
 */
const directoryWrites: string[] = [];

/** The platform route of a request path (no query), or null when it isn't platform's. */
export function routeOf(method: string, path: string): string | null {
  const bare = must(path.split("?")[0], "the path").replace(/\/+$/, "");
  let p = bare === "" ? "/" : bare;
  const v3 = /^\/api\/v3(\/.*)?$/.exec(p);
  if (v3 !== null) {
    let s = v3[1] ?? "/";
    // An owned agent's literal /users/owner/name is its /users/{u} (api/v3.ts scopedUserPath).
    const scoped = /^\/users\/[^/]+\/([^/]+)/.exec(s)?.[1];
    if (scoped !== undefined && !USER_ENDPOINTS.has(scoped.toLowerCase()))
      s = s.replace(/^\/users\/[^/]+\/[^/]+/, "/users/{u}");
    s = s
      .replace(/^\/repos\/[^/]+\/[^/]+/, "/repos/{o}/{r}")
      .replace(/^\/users\/[^/]+/, "/users/{u}")
      .replace(/^\/admin\/users\/[^/]+/, "/admin/users/{u}")
      .replace(/^\/orgs\/[^/]+/, "/orgs/{org}")
      .replace(/\/teams\/[^/]+/, "/teams/{t}")
      .replace(/\/memberships\/orgs\/[^/]+$/, "/memberships/orgs/{org}")
      .replace(
        /\/(members|memberships|collaborators)\/(?!orgs(\/|$))[^/]+/,
        "/$1/{u}",
      )
      .replace(/\/repos\/[^/]+\/[^/]+$/, "/repos/{o}/{r}")
      .replace(/\/tokens\/[^/]+/, "/tokens/{id}")
      .replace(/\/agents\/[^/]+/, "/agents/{a}")
      .replace(/\/threads\/[^/]+/, "/threads/{id}")
      .replace(/^(\/users\/\{u\}\/sessions)\/[^/]+$/, "$1/{id}")
      .replace(/^(\/users\/\{u\}\/sessions)\/[^/]+\/renew$/, "$1/{id}/renew")
      .replace(
        /^(\/(?:users\/\{u\}|user)\/sessions)\/[^/]+\/usage$/,
        "$1/{id}/usage",
      )
      .replace(/^\/user\/marks\/.+$/, "/user/marks/{thing}")
      .replace(/\/deliveries\/[0-9a-f]{16}\/ack$/, "/deliveries/{id}/ack")
      .replace(/\/(hooks|deliveries)\/\d+/g, "/$1/{n}")
      .replace(/\/provenance\/(?!sessions$).+$/, "/provenance/{sha}")
      .replace(/\/decisions\/[^/]+$/, "/decisions/{id}")
      .replace(/\/(repository_invitations|invitations)\/[^/]+$/, "/$1/{id}");
    const platform =
      /^\/(user|users\/\{u\}|orgs\/\{org\}|notifications|rate_limit|admin\/users\/\{u\}\/rate_limit)(\/|$)/.test(
        s,
      ) ||
      /^\/repos\/\{o\}\/\{r\}(\/(collaborators|invitations|teams|events|notifications|hooks|decisions|provenance)(\/|$)|$)/.test(
        s,
      );
    // Other streams' routes under /users and /orgs (none today) would show here as platform's.
    return platform ? `${method} /api/v3${s}` : null;
  }
  if (/^\/acceptance\/(agents|repos)(\/|$)/.test(p))
    return `${method} ${p.replace(/^\/acceptance\/repos\/[^/]+\/log$/, "/acceptance/repos/{n}/log")}`;
  const api = /^\/api(\/.*)$/.exec(p);
  if (api !== null) {
    let s = must(api[1], "the path under /api")
      .replace(
        /^\/admin\/(orgs|repos)\/[^/]+/,
        (_, k) => `/admin/${k}/${k === "orgs" ? "{org}" : "{r}"}`,
      )
      .replace(/^\/repos\/[^/]+/, (m) => (m === "/repos" ? m : "/repos/{r}"))
      .replace(/^\/(agents|principals)\/[^/]+/, "/$1/{n}")
      .replace(/^\/orgs\/[^/]+/, "/orgs/{org}")
      .replace(/\/teams\/[^/]+/, "/teams/{t}")
      .replace(/\/(members|grants)\/[^/]+/, "/$1/{u}")
      .replace(/\/repos\/\{r\}\/teams\/\{t\}$/, "/repos/{r}/teams/{t}")
      .replace(/^(\/repos\/\{r\}\/decisions)\/.+$/, "$1/{path}")
      .replace(/^(\/repos\/\{r\}\/record\/board\/columns)\/.+$/, "$1/{value}")
      .replace(/^\/user\/connections\/[^/]+$/, "/user/connections/{id}");
    const platform =
      /^\/(session|me|principals|users|agents|orgs|events|instance|signin)(\/|$)/.test(
        s,
      ) ||
      /^\/admin\/(orgs\/\{org\}\/members|repos\/\{r\}\/grants)\/\{u\}$/.test(
        s,
      ) ||
      /^\/repos(\/\{r\}(\/(grants|teams|protected|log|record|events)(\/|$)|$))?$/.test(
        s,
      ) ||
      /^\/repos\/\{r\}\/(record\/board|decisions\/\{path\})$/.test(s) ||
      /^\/(oauth\/(request|consent)|user\/connections(\/\{id\})?)$/.test(s);
    return platform ? `${method} /api${s}` : null;
  }
  // The authorization server for /mcp (oauth/oauth.ts): its metadata, authorize and token.
  if (
    /^\/(oauth\/(authorize|token)|\.well-known\/oauth-(authorization-server|protected-resource(\/mcp)?))$/.test(
      p,
    )
  )
    return `${method} ${p}`;
  // The image proxy (apps/gateway/src/imageproxy.ts): one key for every image.
  if (p.startsWith("/-/img/")) return `${method} /-/img/{mac}/{url}`;
  // git: the auth path (authorize's calls) is platform's; the transport is code's.
  if (!/^\/(api|internal|acceptance)\//.test(p)) {
    if (/\/info\/refs$/.test(p)) return `${method} {git}/info/refs`;
    if (/\/git-receive-pack$/.test(p))
      return `${method} {git}/git-receive-pack`;
  }
  return null;
}

/**
 * githost's MCP server (apps/gateway/src/mcp/): one path, so a request's key is its JSON-RPC
 * method, and a tool call's is its tool: `MCP tools/call <name>`, `MCP <method>`.
 */
function mcpRouteOf(body: unknown): string {
  type Req = { method?: unknown; params?: { name?: string } };
  let m: Req | null;
  try {
    m = typeof body === "string" ? (JSON.parse(body) as Req | null) : null;
  } catch {
    m = null;
  }
  if (m === null || Array.isArray(m) || typeof m.method !== "string")
    return "MCP (not a request)";
  const method = m.method;
  if (method === "tools/call") {
    const k = `MCP tools/call ${m.params?.name ?? ""}`;
    return k in CEILINGS ? k : "MCP tools/call (unknown tool)";
  }
  if (method.startsWith("notifications/")) return "MCP (notification)";
  return `MCP ${method}` in CEILINGS ? `MCP ${method}` : "MCP (unknown method)";
}

/** Wrap the process's fetch so every platform request to `base` is recorded. */
export function installRecorder(base: string) {
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const res = await inner(input, init);
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.startsWith(base)) {
      const u = new URL(url);
      const method = (
        init?.method ??
        (typeof input === "object" && "method" in input ? input.method : "GET")
      ).toUpperCase();
      const r =
        u.pathname === "/mcp" && method === "POST"
          ? mcpRouteOf(init?.body)
          : routeOf(method, u.pathname);
      // A 304 is its own entry, held to its route's ceiling (it must never cost more than the 200).
      // A conditional request that answered 200 is charged its rate limit after the answer: one
      // more call, its own entry, held to the route's ceiling + 1 (docs/api/rate-limits.md "Rate limits").
      const hdrs = new Headers(
        init?.headers ??
          (typeof input === "object" && "headers" in input
            ? input.headers
            : undefined),
      );
      const cond = hdrs.has("if-none-match") || hdrs.has("if-modified-since");
      const k =
        r !== null && res.status === 304
          ? `${r} (304)`
          : r !== null && cond && res.status === 200
            ? `${r} (conditional 200)`
            : r;
      if (
        (method === "GET" || method === "HEAD") &&
        res.headers.has("x-githost-directory-writes")
      )
        directoryWrites.push(
          `${method} ${u.pathname}${u.search} → ${res.status} (${res.headers.get("x-githost-directory-writes")})`,
        );
      if (k !== null) {
        const h = res.headers.get(HEADER);
        if (h === null || !/^\d+$/.test(h))
          missing.push(`${k} (${u.pathname}${u.search}) → ${res.status}`);
        else {
          const n = Number(h);
          const c = costs.get(k);
          if (c === undefined || n > c.max)
            costs.set(k, {
              max: n,
              path: `${u.pathname}${u.search}`,
              status: res.status,
            });
        }
      }
    }
    return res;
  };
}

/** Drive platform's routes at their worst cases. */
export async function budgetChecks(h: Helpers) {
  const { BASE, TOKEN, call, ok, check, eq, until, git, tmp, R } = h;
  const expect: Helpers["expect"] = h.expect; // an assertion function must be called through an annotated name
  const bearer = (a: Account) => ({ auth: `Bearer ${a.token}` });
  const basic = (a: Account) => ({
    auth: `Basic ${btoa(`${a.name}:${a.token}`)}`,
  });
  // At most `n` at once: setup is hundreds of writes.
  const par = async <T, U>(
    xs: T[],
    f: (x: T) => Promise<U>,
    n = 8,
  ): Promise<U[]> => {
    const out: U[] = [];
    for (let i = 0; i < xs.length; i += n)
      out.push(...(await Promise.all(xs.slice(i, i + n).map(f))));
    return out;
  };
  const range = (n: number) => [...Array(n).keys()];
  const owner = await ok<Account>("POST", "/api/users", {
    body: { login: `bw-own-${R}` },
  });
  // Hundreds of writes as one owner: past the secondary limit, as on GitHub (tests/api/unthrottle.ts).
  await unthrottle(call, owner.name);
  const org = `bw-org-${R}`;
  const V = "/api/v3";
  let people: Account[] = [];
  let agents: Account[] = [];
  /** people[i] and agents[i], once setup has made them: missing fails the test. */
  const person = (i: number) => must(people[i], `person ${i}`);
  const agent = (i: number) => must(agents[i], `agent ${i}`);
  const TEAMS = 50;
  const big = `${org}/big`;

  await check(
    "budget: setup: an org with 100 members and 50 teams; a repository with 100 collaborators and 50 team grants; 105 repositories of one user; 100 agents",
    async () => {
      await ok("POST", "/api/orgs", {
        ...bearer(owner),
        body: { login: org, baseRole: "none" },
      });
      await ok("POST", `${V}/orgs/${org}/repos`, {
        ...bearer(owner),
        body: { name: "big" },
      });
      people = await par(range(100), (i) =>
        ok<Account>("POST", "/api/users", { body: { login: `bw-p${i}-${R}` } }),
      );
      // 100 members: 45 people, invited and accepting (an org makes at most 50 new invitations a
      // day), and 55 of the org's agents, who join at once (threat review H6).
      await par(people.slice(0, 45), async (p) => {
        eq(
          (
            await ok<{ state: string }>(
              "PUT",
              `${V}/orgs/${org}/memberships/${p.name}`,
              { ...bearer(owner), body: { role: "member" } },
            )
          ).state,
          "pending",
          `${p.name} invited`,
        );
        await ok("PATCH", `${V}/user/memberships/orgs/${org}`, {
          ...bearer(p),
          body: { state: "active" },
        });
      });
      await par(range(55), async (i) => {
        const { login } = await ok<{ login: string }>(
          "POST",
          `${V}/orgs/${org}/agents`,
          { ...bearer(owner), body: { login: `bw-oa${i}-${R}` } },
        );
        eq(
          (
            await ok<{ state: string }>(
              "PUT",
              `${V}/orgs/${org}/memberships/${encodeURIComponent(login)}`,
              { ...bearer(owner), body: { role: "member" } },
            )
          ).state,
          "active",
          `${login} joins at once`,
        );
      });
      await par(range(TEAMS), (i) =>
        ok("POST", `${V}/orgs/${org}/teams`, {
          ...bearer(owner),
          body: { name: `t${String(i).padStart(2, "0")}` },
        }),
      );
      // people[0] is on every team, and every team has a grant on big.
      await par(range(TEAMS), (i) =>
        ok(
          "PUT",
          `${V}/orgs/${org}/teams/t${String(i).padStart(2, "0")}/memberships/${person(0).name}`,
          bearer(owner),
        ),
      );
      await par(range(TEAMS), async (i) => {
        const r = await call(
          "PUT",
          `${V}/orgs/${org}/teams/t${String(i).padStart(2, "0")}/repos/${big}`,
          { ...bearer(owner), body: { permission: "pull" } },
        );
        expect(r.status === 204, `team grant ${i}: ${r.status} ${r.text}`);
      });
      // 100 collaborators: 45 people, invited and accepting (a repository makes at most 50 new
      // invitations a day), and 55 agents the owner owns, added at once (threat review H6).
      await par(people.slice(0, 45), async (p) => {
        const r = await call<{ id: number }>(
          "PUT",
          `${V}/repos/${big}/collaborators/${p.name}`,
          { ...bearer(owner), body: { permission: "push" } },
        );
        expect(
          r.status === 201,
          `collaborator ${p.name}: ${r.status} ${r.text}`,
        );
        await ok(
          "PATCH",
          `${V}/user/repository_invitations/${r.json.id}`,
          bearer(p),
        );
      });
      await par(range(55), async (i) => {
        const { login } = await ok<{ login: string }>(
          "POST",
          `${V}/user/agents`,
          { ...bearer(owner), body: { login: `bw-own${i}-${R}` } },
        );
        const r = await call(
          "PUT",
          `${V}/repos/${big}/collaborators/${encodeURIComponent(login)}`,
          { ...bearer(owner), body: { permission: "push" } },
        );
        expect(
          r.status === 204,
          `collaborator ${login}: ${r.status} ${r.text}`,
        );
      });
      await par(range(105), (i) =>
        ok("POST", `${V}/user/repos`, {
          ...bearer(owner),
          body: { name: `r${String(i).padStart(3, "0")}` },
        }),
      );
      agents = await par(range(100), (i) =>
        ok<Account>("POST", "/api/principals", {
          body: { name: `bw-a${i}-${R}`, kind: "agent" },
        }),
      );
      await until(
        async () =>
          (
            await call<unknown[] | null>(
              "GET",
              `${V}/users/${owner.name}/repos?per_page=100&page=2`,
              bearer(owner),
            )
          ).json?.length,
        (n) => n === 5,
        "index: budget repos",
      );
    },
  );

  await check(
    "budget: v3 accounts, orgs, teams and repositories at the largest pages",
    async () => {
      const get = async (path: string, who: Account | null = owner) => {
        const r = await call(
          "GET",
          path,
          who !== null ? bearer(who) : { auth: "" },
        );
        expect(
          r.status === 200,
          `GET ${path} → ${r.status} ${r.text.slice(0, 200)}`,
        );
        return r;
      };
      await get(`${V}/user`);
      await get(`${V}/user/repos?per_page=100`);
      await get(`${V}/user/repos?per_page=100&page=2`);
      const p1 = await get(`${V}/user/repos?per_page=100`);
      const next = /<([^>]+)>; rel="next"/.exec(
        p1.headers.get("link") ?? "",
      )?.[1];
      expect(next !== undefined, "a next link");
      await get(new URL(next).pathname + new URL(next).search);
      await get(`${V}/user/orgs?per_page=100`, person(0));
      await get(`${V}/users/${owner.name}`, null);
      await get(`${V}/users/${owner.name}/repos?per_page=100`, person(0));
      await get(`${V}/users/${owner.name}/repos?per_page=100`, null);
      await get(`${V}/orgs/${org}`, person(0));
      await get(`${V}/orgs/${org}/repos?per_page=100`, person(0));
      await get(`${V}/orgs/${org}/members?per_page=100`, person(0));
      await get(`${V}/orgs/${org}/members?per_page=100&page=2`, person(0));
      await get(`${V}/orgs/${org}/teams?per_page=100`, person(0));
      await get(`${V}/orgs/${org}/teams/t49`, person(0));
      await get(`${V}/orgs/${org}/teams/t00/members?per_page=100`, person(0));
      await get(`${V}/orgs/${org}/teams/t00/repos?per_page=100`, person(0));
      await get(
        `${V}/orgs/${org}/teams/t49/memberships/${person(0).name}`,
        person(0),
      );
      await get(`${V}/orgs/${org}/memberships/${person(44).name}`);
      expect(
        (
          await call(
            "GET",
            `${V}/orgs/${org}/members/${person(44).name}`,
            bearer(person(0)),
          )
        ).status === 204,
        "is a member",
      );
      // The member on 50 teams, reading the repository 50 teams and 100 collaborators reach.
      await get(`${V}/repos/${big}`, person(0));
      await get(`${V}/repos/${big}/collaborators?per_page=100`, person(0));
      // Every page: the owner's 55 agents' chain (the owner) is on at most one of them, so the others ask the tenant for it.
      for (const page of [2, 3])
        await get(
          `${V}/repos/${big}/collaborators?per_page=100&page=${page}`,
          person(0),
        );
      await get(
        `${V}/repos/${big}/collaborators/${person(44).name}/permission`,
        person(0),
      );
      expect(
        (
          await call(
            "GET",
            `${V}/repos/${big}/collaborators/${person(44).name}`,
            bearer(person(0)),
          )
        ).status === 204,
        "is a collaborator",
      );
      await get(`${V}/repos/${big}/teams?per_page=100`, person(0));
      await get(`${V}/repos/${big}/events?per_page=100`, owner);
      const patch = await call("PATCH", `${V}/repos/${big}`, {
        ...bearer(owner),
        body: { description: "budget" },
      });
      expect(patch.status === 200, `PATCH ${patch.status}`);
      const po = await call("PATCH", `${V}/orgs/${org}`, {
        ...bearer(owner),
        body: { default_repository_permission: "none" },
      });
      expect(po.status === 200, `PATCH org ${po.status}`);
      // Notifications for the member on 50 teams (a hundred-collaborator repository's events).
      await get(`${V}/notifications?per_page=50&all=true`, person(0));
      await get(
        `${V}/repos/${big}/notifications?per_page=50&all=true`,
        person(0),
      );
      await get(`${V}/repos/${big}/hooks?per_page=100`, owner);
    },
  );

  await check(
    "budget: a token scoped to 100 repositories; the git auth path at the worst cases",
    async () => {
      const repos = range(100).map(
        (i) => `${owner.name}/r${String(i).padStart(3, "0")}`,
      );
      const tk = await ok<{ token: string; id: number }>(
        "POST",
        `${V}/user/tokens`,
        {
          ...bearer(owner),
          body: {
            name: "hundred",
            permissions: { contents: "read", metadata: "read" },
            repositories: repos,
          },
        },
      );
      const scoped = { name: owner.name, token: tk.token };
      for (const path of [
        `${V}/user`,
        `${V}/user/repos?per_page=100`,
        `${V}/repos/${repos[99]}`,
      ]) {
        const r = await call("GET", path, bearer(scoped));
        expect(
          r.status === 200,
          `scoped GET ${path} → ${r.status} ${r.text.slice(0, 200)}`,
        );
      }
      const info = async (path: string, who: Account) => {
        const r = await fetch(
          `${BASE}${path}/info/refs?service=git-upload-pack`,
          { headers: { authorization: basic(who).auth } },
        );
        await r.arrayBuffer();
        return r.status;
      };
      eq(
        await info(`/${repos[99]}.git`, scoped),
        200,
        "git with the scoped token",
      );
      eq(
        await info(`/${big}.git`, person(0)),
        200,
        "git: a member on 50 teams, 100 collaborators",
      );
      eq(await info(`/${big}.git`, agent(0)), 404, "git: an outsider agent");
      expect(
        (await call("DELETE", `${V}/user/tokens/${tk.id}`, bearer(owner)))
          .status === 204,
        "revoked",
      );
    },
  );

  await check(
    "budget: /api lists at their largest pages; the acceptance endpoints with 100 grants",
    async () => {
      const admin = { auth: `Bearer ${TOKEN}` };
      const lists: [string, CallOpts][] = [
        ["/api/instance", {}],
        ["/api/signin", {}],
        ["/api/me/identities", bearer(person(0))],
        ["/api/me", bearer(person(0))],
        ["/api/me/orgs", bearer(person(0))],
        ["/api/agents?limit=500", admin],
        [`/api/agents/${agent(99).name}`, admin],
        [`/api/agents/${agent(99).name}/activity?limit=100`, admin],
        ["/api/events?limit=100", bearer(person(0))],
        ["/api/repos?limit=500", bearer(person(0))],
        [`${V}/user/tokens?per_page=100`, bearer(owner)],
      ];
      for (const [path, who] of lists) {
        const r = await call("GET", path, who);
        expect(
          r.status === 200,
          `GET ${path} → ${r.status} ${r.text.slice(0, 200)}`,
        );
      }
      const r = await call("GET", "/api/repos?limit=500", bearer(owner));
      expect(r.status === 200, `owner /api/repos ${r.status}`);
      // An admin creating an org with 2 owners (MAX_OWNERS) and a base role: each owner is invited,
      // 3 calls each (threat review H6), capped; plat-accounts pins the cap in accounts-budget.test.ts.
      const o3 = await call("POST", "/api/orgs", {
        ...admin,
        body: {
          login: `bw-org3-${R}`,
          owners: people.slice(0, 2).map((p) => p.name),
          baseRole: "read",
        },
      });
      expect(o3.status === 201, `org with 2 owners: ${o3.status} ${o3.text}`);
      // A restore puts a member and a collaborator back at once (the org of 100 members, big's 100 collaborators).
      const rm = await call<Restored>(
        "PUT",
        `/api/admin/orgs/${org}/members/${person(99).name}`,
        { ...admin, body: { role: "member" } },
      );
      expect(
        rm.status === 200 && rm.json.restore === true,
        `restore member: ${rm.status} ${rm.text}`,
      );
      const rg = await call<Restored>(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(big)}/grants/${person(98).name}`,
        { ...admin, body: { role: "reader" } },
      );
      expect(
        rg.status === 200 && rg.json.restore === true,
        `restore grant: ${rg.status} ${rg.text}`,
      );
      const name = `bw-acc-${R}`;
      const writers = agents.slice(0, 50).map((a) => a.name);
      const readers = agents.slice(50).map((a) => a.name);
      const made = await call("POST", "/acceptance/repos", {
        ...admin,
        body: { name, writers, readers },
      });
      expect(
        made.status === 201,
        `acceptance repo ${made.status} ${made.text}`,
      );
      const a = await call("POST", "/acceptance/agents", {
        ...admin,
        body: { name: `bw-acc-agent-${R}` },
      });
      expect(a.status === 201, `acceptance agent ${a.status}`);
      const log = await call("GET", `/acceptance/repos/${name}/log`, admin);
      expect(log.status === 200, `log ${log.status}`);
      for (const path of [
        `/api/repos/${name}`,
        `/api/repos/${name}/log?limit=1000`,
        `/api/repos/${encodeURIComponent(big)}`,
        `/api/repos/${encodeURIComponent(big)}/events?limit=100`,
        `/api/repos/${name}/record`,
        `/api/repos/${name}/record?project=projects/x`,
        `/api/repos/${name}/record/board`,
        `/api/repos/${name}/record/conversation?path=issues/x.md`,
        `/api/repos/${name}/record/counts`,
        `/api/repos/${name}/record/schema`,
        `/api/repos/${name}/decisions/decisions/x.md`,
        `/api/repos/${encodeURIComponent(big)}/record`,
        `/api/repos/${name}/projects`,
        `/api/repos/${name}/projects?path=`,
        `/api/repos/${name}/projects?path=projects/x`,
        `/api/repos/${encodeURIComponent(big)}/projects?path=`,
        `/api/repos/${name}/board`,
        `/api/repos/${name}/issues/schema`,
        `/api/repos/${name}/issues/counts`,
      ]) {
        const g = await call("GET", path, admin);
        // Every repository answers, its parts empty without their files, at the same cost; only a
        // project, issue or decision that isn't there is a 404.
        expect(
          g.status === 200 ||
            (/(project=projects\/x|projects\?path=projects\/x|conversation\?path=|decisions\/x\.md)/.test(
              path,
            ) &&
              g.status === 404),
          `GET ${path} → ${g.status} ${g.text.slice(0, 200)}`,
        );
      }
      const st = await fetch(
        `${BASE}/${name}.git/info/refs?service=git-receive-pack`,
        { headers: { authorization: basic(agent(99)).auth } },
      );
      await st.arrayBuffer();
      eq(st.status, 403, "a reader's receive-pack");
      const w = await fetch(
        `${BASE}/${name}.git/info/refs?service=git-receive-pack`,
        { headers: { authorization: basic(agent(49)).auth } },
      );
      await w.arrayBuffer();
      eq(w.status, 200, "a writer's receive-pack among 100 grants");
      // A push of many refs authorizes once: its count is a 1-ref push's. A commit to point them at
      // (git), then receive-pack requests made here (so the counter is seen): ref creations to that
      // commit with an empty pack.
      const work = join(tmp, "budget-push");
      await git(tmp, "init", "-q", "-b", "main", work);
      writeFileSync(join(work, "a.txt"), "a\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "a");
      await git(
        work,
        "push",
        "-q",
        `http://${agent(49).name}:${encodeURIComponent(agent(49).token)}@${new URL(BASE).host}/${name}.git`,
        "main",
      );
      const oid = await git(work, "rev-parse", "HEAD");
      const push = async (refs: string[]) => {
        const pkt = (l: string) =>
          (l.length + 4).toString(16).padStart(4, "0") + l;
        const zero = "0".repeat(40);
        const cmds =
          refs
            .map((r, i) =>
              pkt(`${zero} ${oid} ${r}${i === 0 ? "\0report-status" : ""}\n`),
            )
            .join("") + "0000";
        const head = Buffer.from([
          0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0,
        ]);
        const pack = Buffer.concat([
          head,
          createHash("sha1").update(head).digest(),
        ]);
        const res = await fetch(`${BASE}/${name}.git/git-receive-pack`, {
          method: "POST",
          headers: {
            authorization: basic(agent(49)).auth,
            "content-type": "application/x-git-receive-pack-request",
          },
          body: Buffer.concat([Buffer.from(cmds), pack]),
        });
        const text = await res.text();
        expect(
          res.status === 200 && /unpack ok/.test(text) && !/\bng /.test(text),
          `receive-pack ${refs.length} refs: ${res.status} ${text.slice(0, 300)}`,
        );
        return Number(res.headers.get("x-githost-subrequests"));
      };
      const one = await push(["refs/heads/one"]);
      const many = await push(range(50).map((i) => `refs/heads/many/${i}`));
      eq(many, one, `a 50-ref push's subrequests (a 1-ref push's: ${one})`);
    },
  );
}

/** Hold every platform route seen in the run to its ceiling. */
/**
 * Routes that make one more call when PLANS is set (plans, src/plans): the
 * owner's Account DO, asked for its repository limit at creation (only when a plan has one), and
 * at a push's discovery and start. tests/api/plans.ts audits with these; every other run has no PLANS.
 */
export const PLANS_EXTRA: Record<string, number> = {
  "POST /api/v3/user/repos": 1,
  "POST /api/v3/orgs/{org}/repos": 1,
  "POST /api/repos": 1,
  "GET {git}/info/refs": 1,
  "POST {git}/git-receive-pack": 1,
};

export async function auditCheck(opts: {
  check: Helpers["check"];
  expect: Helpers["expect"];
  plans?: boolean;
}) {
  const { check, plans = false } = opts;
  const expect: Helpers["expect"] = opts.expect; // an assertion function must be called through an annotated name
  const table = [...costs.entries()].sort(([a], [b]) => a.localeCompare(b));
  if ((process.env.BUDGET_TABLE ?? "") !== "")
    for (const [k, c] of table)
      console.log(`budget ${c.max}\t${k}\t${c.path} → ${c.status}`);
  await check(
    `budget: ${table.length} platform routes held to their ceilings; the counter header on every response`,
    async () => {
      expect(
        missing.length === 0,
        `no ${HEADER} header: ${missing.slice(0, 10).join("; ")}`,
      );
      expect(
        directoryWrites.length === 0,
        `reads that wrote the directory: ${[...new Set(directoryWrites)].slice(0, 10).join("; ")}`,
      );
      // A 304, and HEAD (GET without the body), are held to the GET's ceiling; a conditional 200 to
      // the ceiling + 1 (its late rate-limit charge).
      const ceiling = (k: string) => {
        const c =
          CEILINGS[
            k
              .replace(/ \((304|conditional 200)\)$/, "")
              .replace(/^HEAD /, "GET ")
          ];
        const base = k
          .replace(/ \((304|conditional 200)\)$/, "")
          .replace(/^HEAD /, "GET ");
        const extra = plans ? (PLANS_EXTRA[base] ?? 0) : 0;
        return c === undefined
          ? undefined
          : (/ \(conditional 200\)$/.test(k) ? c + 1 : c) + extra;
      };
      const over = table.filter(
        ([k, c]) => ceiling(k) === undefined || c.max > ceiling(k)!,
      );
      expect(
        over.length === 0,
        over
          .map(
            ([k, c]) =>
              `${k}: ${c.max} (${c.path}), ceiling ${ceiling(k) ?? "none: audit the route"}`,
          )
          .join("; "),
      );
    },
  );
}
