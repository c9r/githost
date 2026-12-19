// Every route the Repo Domain serves (program design/repo.md, "Routes"). Paths are within the
// repository's object, `r<repoId>`. The edge reads the claims once and checks `aud`; then a Repo not
// constructed, or deleting, answers 404 to everything but `POST /`.
//
// Bounds: can() asks the payer's Tenant once (`GET /reach/role`) for anyone but a person who owns the
// repository and an anonymous reader; an agent's grant version is read inside that call. So a route
// that authorizes a principal counts 1. The sagas a route starts run later, from the alarm, one
// message per pass, each within its own bound (repo-actor.ts).
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

/** RepoService's `/repos`: no Domain addressed until the repository exists. */
const REPO_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "repo",
    method: "GET",
    path: "/-/vis/:owner/:name",
    accepts: [anonymous],
    subrequests: 1,
    summary:
      'The visibility beacon ({public: true, repoId} or {public: false}): forwarded to the cache-enabled Beacon entrypoint (1), whose own invocation makes BEACON_SUBREQUESTS on a miss. Only "public" is kept (max-age 60, tag repo:<id>); anything else is no-store.',
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/repos",
    accepts: [
      service(["api", "mcp", "web"], "create"),
      service(["api"], "acceptance"),
      service(["api"], "admin"),
    ],
    subrequests: 4,
    summary:
      "Create ({owner: {id}, name, visibility?, description?} → 201 {repoId, name, owner}): D1 claims the name, the payer's Tenant reserves the slot, RepoDomain constructs (and queues the slot's settle), D1 settles the row. 422 name taken, 409 a deleted repository holds it (restorable_until), 403 a caller the owner's Tenant doesn't let create there (an org's members may; it checks in the reserve, no call of its own) or over the limit, 404 no such owner.",
  },
];

const REPO_ROUTES: readonly Route[] = [
  // repo
  {
    aspect: "repo",
    method: "GET",
    path: "/version",
    // As the Tenant's: no seal, and only a commit prefix told.
    accepts: [anonymous],
    subrequests: 0,
    summary:
      "Which upload of the repo Worker this object runs: {tag, id} from its version metadata, null where there is none. Answered whatever the repository's state, before anything is read; code older than this route answers 404, which the deploy reads as not yet.",
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/",
    accepts: [service(["repo"], "construct")],
    subrequests: 1,
    summary:
      "Construct (RepoService's create, after the Tenant reserved and D1 claimed the name). 201, or 409 once constructed. The body must name this object. Its facts reach the owner's Tenant before the 201 (1), so the repository reads at once.",
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/roles/forget",
    accepts: [service(["repo"], "roles")],
    subrequests: 0,
    summary:
      "The owner's Tenant, when a role there changes: the answers held from it go, so a removal or a lowered role holds on the next read. 204.",
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/roles/changed",
    accepts: [service(["repo"], "roles")],
    subrequests: 0,
    summary:
      "The owner's Tenant, when a collaborator was added, changed or removed here ({accountId, from, to, by, at}): the event `members.added`, `.edited` or `.removed`, which the repository's webhooks and hooks hear and no feed shows. Once for each change, so a retry says nothing more. 204.",
    // The newest 100 events, for one told before, then the event's own write and its queued sends.
    rows: { read: 150, written: 8 },
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/facts/backfill",
    accepts: [service(["repo"], "facts-backfill")],
    subrequests: 0,
    summary:
      "The owner's Tenant's backfill (directory 0011, 0012): an archived repository records its facts for the Tenant again, so its review lists learn it's archived, and one that hasn't worked out whether its default branch passes does, and sends it. 204.",
    // The facts (a few rows) and, for a repository with no answer yet, its default branch worked out: the
    // ref, up to 20 tips with their code commits, each tip's checks by the rank indexes, and when the
    // deciding one finished. Written: the answer and the two sends.
    rows: { read: 300, written: 12 },
  },
  {
    aspect: "repo",
    method: "GET",
    path: "/agent-work/:agentId(\\d+)",
    accepts: [service(["repo"], "agent-work")],
    subrequests: 0,
    summary:
      "For an agent's home, whose page says what a stopped agent had going: {merging, pulls, running, runs}: the pull requests it has set to merge by themselves (auto-merge, or a place in a merge queue) and the CI runs it started that haven't finished, at most 20 of each named.",
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/hand-back",
    accepts: [service(["auth"], "retire")],
    subrequests: 1,
    summary:
      "auth's retire saga, for a retired agent ({agentId, ownerId, to: {accountId, ownerId, chain}}): its assignments, review requests and its open pull requests go to `to`, its creator, at most 25 of each, each event naming the agent (handedFrom), done with the role the Tenant gives `to` here (1). Where `to` may not be assigned here, the agent is only taken off. {handed, unreached, more}: visit again while more.",
  },
  {
    aspect: "repo",
    method: "GET",
    path: "/",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 2,
    summary:
      "The repository and the caller's permission, whether they're inside, whether it keeps a record, how many public forks it has (forks_count, one row), and for an administrator the payer's usage. Not-found for a caller who can't read it.",
    rows: { read: 11, written: 0 },
  },
  {
    aspect: "repo",
    method: "PATCH",
    path: "/",
    accepts: [principal, COLLAB],
    subrequests: 5,
    summary:
      "Edit the name, description, homepage, default branch, visibility or settings (admin). A rename claims the name in D1's directory first: 422 when the owner already has a repository by it. Made private or internal, its wiki is told before the answer: 503 with Retry-After if it couldn't be (the edit holds, and the wiki hears within seconds). A new default branch's .githost/register.ts is registered as a push of it would be (the engine and the hooks leaf): 422 when it doesn't load.",
  },
  {
    aspect: "repo",
    method: "DELETE",
    path: "/",
    accepts: [principal, COLLAB],
    subrequests: 2,
    summary:
      "Delete (admin): 204 at once, its wiki told first (503 with Retry-After if it couldn't be). Restorable for 90 days (POST /restore), then purged; the name stays held meanwhile.",
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/restore",
    accepts: [principal, COLLAB],
    subrequests: 2,
    summary:
      "Restore a deleted repository within its window (admin: its owner, or an organization's admin): the payer reserves its slot, then it's live again. 409 while the delete is still settling; 404 once purged.",
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/purge",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Purge a deleted repository before its window ends (its owner or its organization's, signed in: 403 `sign-in-required` for an agent or a token). `{name}`, when given, is what its caller confirmed: 409 when it names another. 202, recorded as repo.purged; its name is freed when the purge's parts finish.",
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/pitr",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "{at} | {bookmark}: point-in-time recovery (a site administrator, through api): the next session starts at that moment. 200 {bookmark, undo}; 422 when the storage refuses the moment (no history, past 30 days). Served whatever the repository's state.",
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/pitr/restart",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "End this session after /pitr, so the next request opens the recovered one. The call always fails.",
  },
  {
    aspect: "repo",
    method: "POST",
    path: "/transfer",
    accepts: [
      service(["api", "mcp", "web"], "transfer"),
      service(["auth"], "retire"),
    ],
    subrequests: 6,
    summary:
      "Transfer to a new owner, after the front authorized it at both ends (or auth's retire hand-back). Reserves at the new payer when it changes, then moves the directory row: 409 when the new owner has a repository by this name or isn't a live account. " +
      "A retire hand-back that collides is renamed `<name>-<agent>` (then -2 to -10) first: 4 more directory calls. A stale generation is a no-op.",
  },
  // events
  {
    aspect: "events",
    method: "GET",
    path: "/events",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The repository's events after `after`, oldest first, as recorded (contents:write).",
  },
  // refs
  {
    aspect: "refs",
    method: "GET",
    path: "/log",
    accepts: [anonymous, principal, service(["api"], "acceptance"), COLLAB],
    subrequests: 2,
    summary:
      "The ref log: `?before=` newest first (contents:read), `?after=` oldest first, or `?format=acceptance` (api's acceptance claim only): the whole log as the acceptance interface's JSON array, streamed in pages, whatever its size. What a later deletion or forced update took back has null ids for a reader who can't write (contents:write, asked when a page holds any: 1).",
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 1,
    summary:
      "Refs under `prefix`, by name, paged by `after` (contents:read); or, with `leads=<path>`, the branches and tags whose name the path starts with.",
  },
  {
    aspect: "refs",
    method: "DELETE",
    path: "/refs",
    accepts: [principal, COLLAB],
    subrequests: 5,
    summary:
      "Delete `?ref=`, a branch or tag (contents:write, checked as a push of its deletion: protection's allow_deletions; a protected one asks the role first, then the rule: 2), then the push hooks as git's deletion (judgeWrite: ≤ 1 engine call and ≤ 2 hooks calls, none when no hook covers the ref). 422 for the default branch, for a ref that doesn't exist, and \"Cannot delete this protected branch\" for one a rule keeps; 409 when it moved meanwhile. The tip is kept, so POST /refs/kept/:seq/restore undoes it. 200 `{ref, oid, kept}`.",
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs/branches",
    accepts: [anonymous, principal, COLLAB],
    subrequests: 1,
    summary:
      "GitHub's branches, by name, each with whether a protection rule covers it (contents:read): `?name=` one (404 Branch not found), else a page `?page=&per_page=` (≤100) with the total, `?protected=true|false` only those.",
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs/counts",
    accepts: [anonymous, principal, job, COLLAB],
    subrequests: 1,
    summary: "How many branches and tags (contents:read).",
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs/kept",
    accepts: [anonymous, principal, COLLAB],
    subrequests: 1,
    summary:
      "Kept tips, newest first: what deletions and force pushes replaced, for 90 days. `?ref=` one ref's, `?deleted=1` deleted refs only; paged by `before` (contents:write: it lists what was taken back).",
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs/kept/removed",
    accepts: [anonymous, principal, COLLAB],
    subrequests: 1,
    summary:
      "Removals of kept tips before they expired, newest first: who, when, and which ref's (null: every one's), never the ids. Paged by `before` (contents:write).",
  },
  {
    aspect: "refs",
    method: "POST",
    path: "/refs/kept/removals",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Remove a commit for good, by the repository's administrator (members:admin): `{commit}`, its full id. 202 the removal, looking: a look at what's in the way follows as the repository's pack job. 409 while another is under way.",
  },
  {
    aspect: "refs",
    method: "GET",
    path: "/refs/kept/removals/:id",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "A removal's state (members:admin): looking, shown (what's in the way, named), counting, ready (what confirming lets go of, named), confirmed, stopped, removing, refused or failed. 404 for no such removal.",
  },
  {
    aspect: "refs",
    method: "POST",
    path: "/refs/kept/removals/:id/confirm",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Confirm a ready removal, by the repository's administrator (members:admin), recorded with who: rounds let go of every kept tip, closed or merged pull and made object that holds the commit, then it's removed with the kept tips removed for good. 202; 409 unless ready.",
  },
  {
    aspect: "refs",
    method: "DELETE",
    path: "/refs/kept",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "Every kept tip removed for good, by the repository's administrator (members:admin, 1): on the expiry pass, now, with reclaim due. 202 `{removed}`.",
  },
  {
    aspect: "refs",
    method: "DELETE",
    path: "/refs/kept/:seq(\\d+)",
    accepts: [principal, COLLAB],
    subrequests: 1,
    summary:
      "One kept tip removed for good, by the repository's administrator (members:admin, 1), with reclaim due now: its commits are served by SHA until the packs are rewritten without them. `?name=` is its whole name; another for its seq is 404. 202 `{removed: 1}`.",
  },
  {
    aspect: "refs",
    method: "POST",
    path: "/refs/kept/expire",
    accepts: [service(["api"], "kept-expire")],
    subrequests: 0,
    summary:
      "`{before?}` (ms, at most now): an administrator's expiry, through api's `kept-expire` seal once auth says they're a site administrator. Every kept tip kept at or before it goes on the next pass, at once, and reclaim's scan is due now, so packs only they reached are released. 202 `{before, kept}`, kept counting the kept tips now.",
  },
  {
    aspect: "refs",
    method: "POST",
    path: "/refs/kept/:seq(\\d+)/restore",
    accepts: [principal, COLLAB],
    subrequests: 13,
    summary:
      "Put a kept tip back at its ref (replacing what's there), or at a new `ref` (contents:write, checked as a push): can (1), a path-limited writer's only to a new ref and only a commit that has been a branch's or tag's tip here (403), then the push hooks as a push of that tip (pushhooks-write.ts judgeWrite: ≤ 1 engine call and ≤ 2 hooks calls, none when no hook covers the ref and it isn't the default branch). `name` is the kept tip's whole name; another for its seq is 404. 422 with the hooks' refusal.",
  },
];

export { REPO_ROUTES, REPO_SERVICE_ROUTES };
