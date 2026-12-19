// Every route the api Worker serves, with what it accepts and its subrequest bound (lib's
// route-table; system-design.md, "Each route declares what it accepts"). api is a front: its routes
// take a raw bearer (an account's credential, which auth's verify turns into a seal, or the
// acceptance interface's ACCEPTANCE_TOKEN, which api checks itself) and turn it into service
// claims. config's `limits.subrequests` for api is the most of these (resources.ts).
import {
  anonymous,
  report,
  maxSubrequests,
  raw,
  service,
  type Route,
} from "@githost/lib/route-table";

/**
 * An authenticated caller's fixed calls before its route's own: the limiter (two when a cached seal
 * no longer opens: its credential's bucket, then its address's), then auth's verify on a cache miss,
 * which charges the account's rate, or auth's POST /rate/charge on a hit; and both, with the one
 * limiter, when an agent's grant changed since its seal was cached. A conditional
 * read (If-None-Match, If-Modified-Since) that doesn't answer 304 makes one more, past its route's
 * number: its late charge, auth's POST /rate/late (rate-http.ts settleRate).
 */
const CALLER_CALLS = 2 + 1;

/**
 * The instance's scheduled backup (admin/instance-export.ts): the engine's claim, through the backup
 * Container's egress, on the reads a backup makes and nothing else, served as for the site
 * administrator it acts for. Its own calls are CALLER_CALLS' three (the limiter, the directory for
 * the administrator, auth's site-admin), and it skips the route's own site-admin check, so no bound
 * grows. Documentation: exportReader checks it, before any route.
 */
const INSTANCE_EXPORT = service(["engine"], "instance-export");

/**
 * POST /api/graphql's bound: the most any query's plan may make (graphql-plan.ts refuses a plan
 * past it before any call), the caller's three and opening its repositories included.
 */
const GRAPHQL_SUBREQUESTS = 11;

/** GET /api/runner/keys with no repository: the keys objects of this many repositories, at most. */
const SESSION_REPOS = 8;

const GRAPHQL_ROUTES: readonly Route[] = [
  {
    aspect: "graphql",
    method: "POST",
    path: "/api/graphql",
    accepts: [raw],
    subrequests: GRAPHQL_SUBREQUESTS,
    summary:
      "The GraphQL gh sends (graphql/): parsed, validated and planned with no call; a plan past the bound, or no credential, refused. Then the caller charged the plan's points to its graphql bucket (CALLER_CALLS), the repositories asked opened (one directory batch, each one's GET /), and one Domain call per source on the caller's seal: at most GRAPHQL_SUBREQUESTS in all, x-githost-graphql-plan the plan's own.",
  },
];

const ACCEPTANCE_ROUTES: readonly Route[] = [
  {
    aspect: "acceptance",
    method: "POST",
    path: "/acceptance/agents",
    accepts: [raw],
    subrequests: 1,
    summary:
      "ACCEPTANCE_TOKEN, then auth's POST /service/acceptance/agents with S(api, acceptance) (1): 201 {name, token}; 400 invalid name, 409 agent exists.",
  },
  {
    aspect: "acceptance",
    method: "POST",
    path: "/acceptance/repos",
    accepts: [raw],
    subrequests: 4,
    summary:
      "ACCEPTANCE_TOKEN, then the admins, writers and readers by login, one directory query (≤1); repo's POST /repos (1); their grants, one Tenant POST /reach/access/:repoId, tried once more if it fails (≤2). 201 {url}; 502 when granting fails twice; 400 invalid name or lists, 422 unknown names (nothing made), 409 repo exists.",
  },
  {
    aspect: "acceptance",
    method: "GET",
    path: "/acceptance/repos/:name/log",
    accepts: [raw],
    subrequests: 2,
    summary:
      "ACCEPTANCE_TOKEN, then the repository by name, one directory query (1), and repo's GET /log?format=acceptance (1), streamed through whatever its length: repo names each update's agent. 200 [{agent, ref, old, new}]; 404 not found.",
  },
];

const ADMIN_ROUTES: readonly Route[] = [
  {
    aspect: "rest",
    method: "GET",
    path: "/api/events",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "?repo=owner/name&actor=login&after=cursor&wait=s&before=older&limit=: what happened in the repositories the caller reads, oldest first, {events, cursor, older, omitted?, joined?}: the names asked for (1), Repo's GET / with repo= (1), repo's merged reads, which wait (1), and the page's names, or the head for a 410 (1) (rest feed). 410 {cursor} past the feed's window; 401 for anonymous without repo=; 503 when an owner's feed doesn't answer a first page.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/user/decisions",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?state=open&per_page=&page=: the open decisions asked of the caller in repositories they read now, oldest asked first, {items, total, incomplete_results}: the Inbox's repositories (1), repo's readable (1), the Inbox's page (1) (rest userDecisions). 401 for anonymous; 422 for another state.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/repos",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?limit (≤500)&after (an id): every ready repository on the instance, by id, from the directory's primary (1), after the caller and auth's GET /service/site-admin (1). 200 [{name, full_name, id, createdAt}], a full page linking the next.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/repos",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{owner, name}: an empty private repository made under any person or organization, for a backup to be restored into; the administrator gets no role on it. After the caller and auth's site-admin (1): the owner from the directory's primary (1), RepoService's create on S(api, admin) (1). 201 {name, full_name, id}. With wiki: true, {name}.wiki is that repository's wiki, made in it on S(api, admin): the repository from the directory's primary (1), its object's POST /wiki (1), 200 when it has one, 404 with no such repository; 422 a name ending .wiki without it. 400 a malformed body; 403 over the owner's limit; 404 no such owner; 409 a deleted repository holds the name; 422 a name taken or invalid.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/projects",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?limit (≤500)&after (an id): every Project on the instance, by id, from the directory's primary (1), after the caller and auth's site-admin (1). 200 [{id, owner, number}], a full page linking the next.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/projects/:id/export",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A snapshot of the Project started, after auth's site-admin (1): the Project on S(api, admin) (1). A backup token's is recorded in its administrator's audit log (auth, 1). 201 the manifest; 404 no such Project.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/projects/:id/export/:export",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The open snapshot's manifest, after auth's site-admin (1): the Project (1). 404 when it's gone.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/projects/:id/export/:export/tables/:table",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?after=: a page of a table at the snapshot's moment {columns, rows, next}, after auth's site-admin (1): the Project (1).",
  },
  {
    aspect: "admin",
    method: "DELETE",
    path: "/api/admin/projects/:id/export/:export",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The snapshot ended, after auth's site-admin (1): the Project (1). 204.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/projects/restore",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{manifest}: a backup's Project begun again under its owner and number, after auth's site-admin (1): RepoService on S(api, admin) (1). 201 {id, restore}; 404 no such owner; 409 the number is taken, or an export from a newer githost.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/projects/:id/restore/:restore/tables/:table",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{columns, rows}: a page of the backup staged, after auth's site-admin (1): the Project (1). {staged}.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/projects/:id/restore/:restore/commit",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The staged rows made the Project, private, after auth's site-admin (1): the Project (1). {rows, repositories}.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/projects/:id/restore/:restore/repositories/:repo",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One repository told its issues that are items there, and linked again, after auth's site-admin (1): the Project (1). 204.",
  },
  {
    aspect: "admin",
    method: "DELETE",
    path: "/api/admin/projects/:id/restore/:restore",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The restore over, after auth's site-admin (1): the Project (1), which gives its number back if it wasn't committed. 204.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/export/accounts",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?limit (≤500)&after (a login): every person and organization, by login, from the directory's primary (1), after the caller and auth's site-admin (1). A backup token's first page is recorded in its administrator's audit log (auth, 1). 200 [{name, id, type, revoked, createdAt}], a full page linking the next.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/restore",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The instance's restore from a backup: after the caller and auth's site-admin (1), the engine's GET /restore on S(api, restore) for them (1). 200 {running, last: {id, by, source: {host, dir}, startedAt, step, counts, starts, ended?} | null, failed: [{what, error}], wasPublic}; failures name repositories and accounts.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/restore",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{host?, dir?}: restore the instance from a backup in its bucket, by a Container beside it that writes as the caller (admin/instance-restore.ts): this instance's own host and its newest verified backup by default. After the caller and auth's site-admin (1), the engine's POST /restore/start on S(api, restore) for them (1). 200 {started: true, id} or {started: false, why}: never while a restore or a backup runs; 400 a malformed start; 413 over 1 KiB.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/backup",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The instance's scheduled backup: after the caller and auth's site-admin (1), the engine's GET /backup on S(api, backup) for them (1). 200 {running, last: {startedAt, sha, ended?: {at, ok, why}} | null, report: {at, sha, accounts, done, failed: [{what, error}], uploaded, stopped} | null}; the report names repositories.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/backup",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Start the scheduled backup now (?force=1 passes over the schedule, never over a run that's going): after the caller and auth's site-admin (1), the engine's POST /backup/run on S(api, backup) for them (1). 200 {started: true, sha} or {started: false, why}, in the cron's words; 400 for another force.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/instance",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The instance's line for a site administrator (program#393, Home): after the caller and auth's site-admin (1), the engine's GET /instance on S(api, backup) for them (1). 200 {version, deployed_at, backup: {at, repositories, of, failed} | null, backup_running, deploy: {at, version, outcome: held | rolled_back, why} | null}, times in epoch ms; the newest backup that verified, in counts, never names.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/instance/deploy",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{version, outcome: held | rolled_back, why}: a deploy, as the deploying tool records it at its end (why a sentence when it rolled back, null when it held). After the caller and auth's site-admin (1), the engine's POST /instance/deploy on S(api, backup) for them (1). 201 the record with its at; 400 another shape; 413 past 4 KB.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/pitr",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{object: repo | account, name, at | bookmark}: point-in-time recovery of one repository's or account's object. After the caller and auth's site-admin (1): the name on the directory's primary (1), the object's POST /pitr and /pitr/restart (2). 200 {object, name, bookmark, undo}; 400 for a malformed ask (the registry pointed at D1 time travel); 404 for no such name; 422 when the storage refuses the moment.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/accounts/:login/identities",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{provider, issuer, subject, email?, createdAt?, lastUsedAt?}: a person's sign-in identity restored from a backup (scripts/backup.ts), checked here (400), then auth's POST /service/signin/accounts/:login/identities with S(api, admin) for the caller (1), which checks they're a site administrator. 201 {provider, subject, status: linked}, 200 already theirs; 404 for no such person; 409 when it signs in as another account, or they have as many as they may.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/principals",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "main's people and agents for a restore (scripts/backup.ts), {name, kind?, admin?, owner?, fullName?, bio?, token?, restore?, placeholder?}: a site administrator (auth's site-admin, 1). A person: auth's POST /service/accounts on the caller's seal (1), their Account's PUT /site-admin when admin (≤1); token is null and message points to POST /api/admin/signin/links, since only the person makes their full token. An agent `owner/name`: the owner on the directory's primary (1), then the owner's Account POST /agents/restore with S(api, admin) (1), its creator by login and its grant to come empty; or, with placeholder, its POST /agents/placeholders (1), already retired, for a backup's history to name. 201 {name, kind, admin, id, type, owner, token, restore?, message?}; 400 kind or name, 409 taken, 422 no such owner.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/orgs",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "main's organization create (scripts/backup.ts's restore), {login | name, fullName?, bio?, baseRole?, owners?}: a person or a site administrator (403). After the caller: auth's site-admin (1); an administrator's owners on the directory's primary (≤1); auth's POST /service/accounts on the caller's seal (1), ownerless only for an administrator's `owners: []`; the base role when it isn't the Tenant's own, PUT /reach/base on the owner's seal or PUT /reach/restore/base with S(api, admin) (≤1). 201 {login, id, type, baseRole, owners, invited}; 400 a bad login or body, 409 taken, 422 owners not people (or not the caller).",
  },
  {
    aspect: "admin",
    method: "PUT",
    path: "/api/admin/accounts/:login/grant",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "{grant: {permissions, repositories, refs?, paths?, expires_at?}, chosen?: {by, at, grant}}: a restored agent's grant (an agent as `owner%2Fname`), once its repositories are back (scripts/backup.ts's regrantAgents), with the choice a person made of it (#105). After the caller and auth's site-admin (1): the agent and the chooser on the directory's primary (1), both grants' repositories by name in one batch (≤1), the agent's GET /tree when the chooser is a person but not its owner (≤1: one outside its chain gives way to its owner if a person, else the administrator), its Account's PUT /grant with S(api, admin) (1), which sets it only while it has the restore's empty grant (409). 200 {login, grant, chosen}; 404 no such agent; 422 a grant or choice malformed or naming a repository not here.",
  },
  {
    aspect: "admin",
    method: "DELETE",
    path: "/api/principals/:name/token",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "main's revoke of an account and the agents it made (scripts/backup.ts restores a revoked account so), a person by login or an agent as `owner%2Fname`. After the caller and auth's site-admin (1): the account from the directory's primary (1), its Account's POST /revoke on the caller's seal (1), which marks it an administrator's. 200 {login, organizations_without_owner: [{id, login}], more, complete}: the organizations this leaves with no owner who can act, which it never refuses for; `complete` false while some organization's owners aren't known yet. 404 for no such live account.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/accounts/:login/owns-alone",
    accepts: [raw],
    // admin-owners BOUNDS.settled (7), which test/routes.test.ts holds it to.
    subrequests: CALLER_CALLS + 2 + 7,
    summary:
      "{organizations: [{id, login}], more, complete}: the organizations a revoke of this person would leave with no owner who can act, asked before it. After the caller and auth's site-admin (1): the person from the directory's primary (1), the directory's copy of every organization's owners (1), and, while some organizations haven't told it theirs, which (1), up to 4 of their Tenants asked (4) and the read again (1). 404 for no such person.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/orgs/without-owner",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1 + 7,
    summary:
      "{organizations: [{id, login}], next, complete}: the organizations with no owner who can act, newest first, 100 a page (`?cursor=` the page before's `next`). Calls as GET /api/admin/accounts/:login/owns-alone, less the person. An owner is named with PUT /api/v3/orgs/:org/memberships/:username.",
  },
  {
    aspect: "admin",
    method: "PUT",
    path: "/api/admin/repos/:repo/grants/:login",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{role, refs?, paths?, giverRoot?}: a direct grant restored from a backup, with no invitation; giverRoot (an agent, owner/name) the first agent of its own tree that gave it, so it still counts as its maker in a required review, 422 when it isn't the agent or one above it (the repository as `owner%2Fname`, an agent as `owner/name`). After the caller and auth's site-admin (1): the repository and grantee from the directory's primary (1), its Tenant (1), the Tenant's PUT /reach/restore (1). 200 {name, role, permission, refs, paths, restore: true}. `{role: null}` shuts an agent out again as the backup had it: 200 {name, role: null, restore: true}. 400 for a malformed grant, or a person shut out; 404 for no such repository, user or agent.",
  },
  {
    aspect: "admin",
    method: "PUT",
    path: "/api/admin/orgs/:org/members/:login",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{role: member|owner}: an org's member restored from a backup, with no invitation. After the caller and auth's site-admin (1): the org and the person from the directory's primary (1), the Tenant's PUT /reach/members/:id/restore (1, which tells the member's home). 200 {login, role, restore: true}; 400 for a role; 404 for no such organization or user.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/repos/:repo/kept/expire",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{before?} (ISO 8601, at most now): the repository's kept tips kept by then expire now, and reclaim's scan is due. Not a removal of commits: what the last scan found reachable through them may still be fetched by SHA until the next scan (removing a commit at once is POST /repos/:o/:r/archived-refs/removals). After the caller and auth's site-admin (1): the directory's repository (1), repo's POST /refs/kept/expire with S(api, kept-expire) for the caller (1). 202 {before, kept}; 404 for no such repository.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/repos/:repo/reclaim",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Reclaim's state, for measurements and operators, after the caller and auth's site-admin (1): the directory's repository (1), repo's GET /packs/reclaim with S(api, reclaim-state) for the caller (1). 200 {packs (the first 200, oldest first, each with what the last scan found, whether it's hidden and whether it's marked), packs_total, bytes_total, live_total, scanned_at, due_at, job, collect, cap, error, why}; 404 for no such repository.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/repos/:repo/reclaim",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Reclaim's next step due now and nothing else changed, for operators (a scan looks at every pack again, and a rewrite follows where one is due), after the caller and auth's site-admin (1): the directory's repository (1), repo's POST /packs/reclaim with S(api, reclaim-due) for the caller (1). 202 with reclaim's state; 404 for no such repository.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/repos/:repo/check",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The read-only connectivity check, after the caller and auth's site-admin (1): ?id= must match ^[A-Za-z0-9-]{1,64}$ (400); the directory's repository (1); repo's POST /packs/check (no id: starts one) or GET /packs/check/:id with S(api, check) for the caller (1). 202 {id, running} while it runs; 200 {objects, roots, missing_total, complete, missing, set_apart_total, set_apart, names}, names counting the walked trees' entries a push is now refused for, by kind (dot_git, linked_gitmodules, too_long, other), never a name, or {id, error} once it ends; 200 {id: null, empty} for a repository storing nothing; 404 for no such repository or check; 409 while another pack job runs.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/signin/links",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{login, hours?}: the caller (the limiter, auth's verify on a miss), then auth's POST /service/signin/links with S(api, admin) for the caller (1), which checks they're a site administrator. 201 {login, url, expiresAt}.",
  },
  {
    aspect: "admin",
    method: "DELETE",
    path: "/api/admin/signin/links/:login",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "The caller, then auth's DELETE /service/signin/links/:login with S(api, admin) for the caller (1). 204, or 404 when the person has no link.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/signin",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The caller, then auth's GET /service/signin/settings with S(api, admin) for the caller (1), which checks they're a site administrator, and one directory batch naming each invite's people by login (1). {name, join, domains, verifiedEmail, invites, providers}.",
  },
  {
    aspect: "admin",
    method: "PUT",
    path: "/api/admin/signin",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{join, domains, verifiedEmail}: the caller, then auth's PUT /service/signin/settings (1). 400 a malformed policy, before auth.",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/signin/invites",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{email, invitedBy?, createdAt?, usedBy?, usedAt?}: given createdAt, an invite restored as it was, its logins resolved in one directory batch (1); then auth's POST /service/signin/invites (1). 201 the invite.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/me",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{name, login, id, type, kind, admin, git: {name, email}, owner?, creator?, chain?, session?}, main's (docs/api/auth.md): auth's GET /whoami at the caller's Account; an agent's GET /tree with it, and one directory batch of the names it answers to (≤3). 401 signed out.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/instance",
    accepts: [raw, anonymous],
    subrequests: 2,
    summary:
      "{name, join, providers, claim, plans, version}, main's and the commit it was deployed from (VERSION's tag, no call): the instance as a signed-out client sees it, no credential read: the client address's limit (1), then auth's GET /service/signin/info on a stranger's claim (1) (rest/instance-ops.ts).",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/signin",
    accepts: [raw, anonymous],
    subrequests: 2,
    summary:
      "{name, join, providers, claim, plans, version}, main's and the commit it was deployed from (VERSION's tag, no call): the instance as a signed-out client sees it, no credential read: the client address's limit (1), then auth's GET /service/signin/info on a stranger's claim (1) (rest/instance-ops.ts).",
  },
  {
    aspect: "admin",
    method: "PUT",
    path: "/api/admin/instance",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{name}: the caller, then auth's PUT /service/signin/instance (1). {name}.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/admin/accounts/:name",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 7,
    summary:
      "An account as a backup carries it (`owner%2Fname` for an agent): the caller, auth's site-admin check (1), the directory (1), the Account object on the caller's seal (1); a person's rate caps (1) and sign-in identities (auth, 1); an agent's tree, grant and caps (3) and one directory batch for its owner's, creator's and repositories' names (1). 403 for anyone not a site administrator; 404 no such account.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/v3/admin/accounts/:login/refused",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?after=&limit=(≤100): the events the account's Tenant refused from its streams and keeps, oldest first, each whole: {refused: [{stream, seq, type, refused_at, event}], next}. The caller, auth's site-admin check (1), the directory (1), the Tenant's GET /ingest/refused on S(api, admin) (1). 404 for anyone not a site administrator; 422 for an agent (its events are its owner's).",
  },
  {
    aspect: "admin",
    method: "POST",
    path: "/api/v3/admin/accounts/:login/refused/replay",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{stream: {kind, id}, seq}: a refused event applied again, once a deploy has fixed its cause: {applied: true} forgets it; {applied: false, why} keeps it. The caller, auth's site-admin check (1), the directory (1), the Tenant's POST /ingest/replay on S(api, admin) (1). 404 for anyone not a site administrator or no such refused event.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/v3/admin/accounts/:login/caps",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The caps on what the account makes, whatever its plan (docs/using/limits.md): each one's limit, default and the change that set it, and the latest changes. The caller, auth's site-admin check (1), the directory (1), the Account's GET /caps on the caller's seal (1). 404 for anyone not a site administrator.",
  },
  {
    aspect: "admin",
    method: "PUT",
    path: "/api/v3/admin/accounts/:login/caps",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{organizations?, agents?, tokens?, runners?, repositories?, reason?}, each a whole number up to its ceiling or null for the default: the caller, the site-admin check (1), the directory (1), the Account's PUT /caps on the caller's seal (1), which takes only a session the administrator signed in to (403 sign-in-required for a token) and keeps each change with who made it. Answers as GET. 404 for anyone not a site administrator; 422 a cap unknown or out of range, or an agent's.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/v3/admin/accounts/:login/plan",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The account's plan and usage as it sees them, and `assignment`, the plan set for it: the caller, auth's site-admin check (1), the directory (1), the Account's GET /plan/usage (1). 404 for anyone not a site administrator, or with plans off.",
  },
  {
    aspect: "admin",
    method: "PUT",
    path: "/api/v3/admin/accounts/:login/plan",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{plan, reason?, changed_at?}: an administrator's assignment (a restored one keeps its reason and time): the caller, the site-admin check (1), the directory (1), the Account's PUT /plan (1). 404 for anyone not a site administrator; 422 an unknown plan.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/v3/admin/accounts/:login/places",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{account, jobs, sessions}, each {places, taken, waiting}: what runs at once for a paying account. The caller, auth's site-admin check (1), the directory (1), the Tenant's GET /places with S(api, places) (1). 404 for anyone not a site administrator; 422 for an agent, whose work counts against its owner.",
  },
  {
    aspect: "admin",
    method: "PUT",
    path: "/api/v3/admin/accounts/:login/places",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{jobs?, sessions?}, each 0 to 10,000 or null for the default: the caller, the site-admin check (1), the directory (1), the Tenant's PUT /places with S(api, places), once for each number given (≤2). Answers as GET. 404 for anyone not a site administrator; 422 a bad number, or neither.",
  },
  {
    aspect: "admin",
    method: "PATCH",
    path: "/api/v3/admin/users/:login/rate_limit",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{rate_limit: {core?, graphql?, writes_per_minute?, writes_per_hour?} | null} (main's names; the backup's camelCase too; another field 422): the caller, the site-admin check (1), the directory (1), the Account's PUT /rate (1). 403 for anyone not a site administrator; 422 a cap that isn't a positive whole number.",
  },
  {
    aspect: "admin",
    method: "GET",
    path: "/api/v3/admin/users/:login/notification-stats",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?hours= (1 to 168, 24 when not given): how much reached the principal (an agent as owner/name), by the hour, main's {login, hours: [{hour, deliveries, lines, nil, fold}]}: the caller, the site-admin check (1), the directory (1), its Inbox's GET /stats on api's notification-stats seal (1). 403 for anyone not a site administrator; 404 for no such account; 422 another hours.",
  },
];

/**
 * REST v3's reads. Each bound is the caller's (CALLER_CALLS) plus the @githost/rest function's own
 * (its BOUNDS, repeated here as numbers: config reads this table, and must not reach rest's runtime
 * code; test/routes.test.ts checks each against rest's BOUNDS). An anonymous caller makes one
 * limiter call instead of the caller's three; signing S(api, reads) is local.
 */
const REST_ROUTES: readonly Route[] = [
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS,
    summary:
      "The API's root, as GitHub's: where its main resources are. gh reads it for the credential's headers (gh auth status).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/meta",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS,
    summary:
      "The instance's meta, in GitHub's shape: verifiable_password_authentication false, and githost's own githost_version (the commit deployed, VERSION's tag, no call), never GHES's installed_version, which clients parse as a release. GitHub.com's address ranges and SSH keys have no counterpart here.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/rate_limit",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS,
    summary:
      "The caller's buckets, in GitHub's shape: free, and answered even when nothing remains (its charge is auth's, costing 0). An anonymous caller's are its address's limit.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The caller as GitHub's authenticated user (gh's first call): a person, or an agent (`owner/name`, type Bot) with its owner: rest getViewer (≤2). 401 signed out.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/apps/:slug",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The program a person acted through, as GitHub's app (githost#112), by the slug its acts' performed_via_github_app carries: apps getApp (auth's app, the person's account; 2). One 404 for any other slug.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/users/:username",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "A person, an organization (as anyone sees it) or an owned agent (`owner/name`, retired too; its tree included for an account, its public face to a stranger): rest getUser (≤4).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/users/:agent/reach",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "?repo=owner/name: what a comment box shows about an agent, for the viewer on that repository (rest/reach-ops.ts). The repository and the agent by name (one directory batch), the agent's Account GET /session/reach with S(api, reach) (1), its owner's and creator's names with the repository's Tenant (one batch), the Tenant's GET /reach/mentioned (1), and an issue goal's title (1). Someone outside (neither its tree nor a writer where it works) gets one fixed answer. 401 anonymous; 404 a repository the viewer can't read, and the same for an agent that neither works there nor is one whose sessions they read, as for a name that's nobody's; 422 no repo.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/users/:username/repos",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The account's repositories the caller reaches, by name, Link-paged: rest userRepos (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/repos",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The repositories the caller reads, from repo's merged reads, Link-paged; [] for anonymous: rest accountRepos (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/codespaces",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "GitHub's codespaces, as the caller's agents' machines they may open (program#394): ?repository_id= (the directory, 1), the person's GET /codespaces (1), the agents' names and their goals' repositories as the caller reads them (3). {total_count, codespaces}, Link-paged by cursor; none for an agent. rest listOwnCodespaces.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/codespaces",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "The caller's agents' machines whose latest goal is in this repository: the person's GET /codespaces?repo= (1), names and the repositories the caller reads (3). rest listOwnCodespaces (its bound counts a repository_id's lookup this path doesn't make).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/codespaces/machines",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's machine types (the agent sizes) for a repository the caller reads: the directory and the Repo (2). rest repoMachines.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/codespaces/:codespace_name",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "One codespace, an agent's machine, named <owner>-<name>-<id base36> (?internal=true: with connection.tunnelProperties, its tokens minted at the Account, no call more): the agent's GET /codespace (1, its machine rule; an asleep agent's container asked), its names and repository, if the caller reads it (3); 404 when the name's words aren't the agent's. rest getOwnCodespace.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/user/codespaces/:codespace_name/start",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "GitHub's start: the name checked (the directory, 1), the agent's POST /codespace/start (1: its machine woken by an `open` job, the agent left asleep), names and repository, if the caller reads it (3). 409 no-machine with no live session. rest actOnCodespace.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/user/codespaces/:codespace_name/stop",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "GitHub's stop: the name checked (1), the agent's POST /codespace/stop (1: an asleep agent's machine woken for a visit sent down; 409 agent-working while its agent works), names and repository, if the caller reads it (3). rest actOnCodespace.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/codespaces/:codespace_name/machines",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "The machine types a codespace may run on, for one who may open it (getOwnCodespace's 4). {total_count, machines}.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/agents",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "A person's agents, by name, with what each reaches and when it last acted (the directory's name, the Account's list, the owner's Tenant's stats); an agent's, those it made (its Account, its owner's name, the owner's list by creator): rest listOwnAgents (≤3). Link-paged. With ?sort=tree|changed|status|incident (status: the live ones and the retired that said something (retired_at), the one that spoke last first; below=<agent>; creator=<agent> with status, those it made itself, as an agent gets its own; ready_for_you=true; cause=&about= for incident; per_page ≤100), the listing rows of MECHANISMS.md §1, each with creator, depth, agents_count, suspended, run, stopped_by, unreachable, machine, spend, status, ready_for_you and changed_at: the owner's Tenant's GET /agents/listing (1, one index range: ≤ per_page + 1 rows), the owner's and creators' names (1), the Tenant's activity counts (1); an agent's own Account first (1): rest listOwnListing (≤4).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/user/agents/:login",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Revoke one of a person's agents and those it made, by name or owner/name: the directory's name, auth's resolveAgent and POST /revoke (≤3). 204; 403 for an agent; 404 another's.",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/user/agents/:login",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{rate_limit: {core?, graphql?} | null}: cap one of a person's agents' rate limits, up to the defaults: the directory's name, auth's resolveAgent and the agent's PUT /rate, which decides (≤3). {login, rate_limit}.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/user/agents/:login/restore",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Restore one of a person's revoked agents: the directory's name, auth's resolveAgent and POST /restore (≤3); answers it with its new token, shown once.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/home/spend",
    accepts: [raw],
    subrequests: CALLER_CALLS + 6,
    summary:
      "Home, read 2 (MECHANISMS.md), ?time_zone=<IANA, default UTC>: what the agents the person answers for spent today and the 7 days before in the reader's days, `since` when it's counted, `basis: estimate`, what's left of their budgets, when that runs out at the last hour's pace, how many made by a person have no budget, and the leads (≤20) with their days, `filling` and `left_out` as /user/home/stops: the person's organizations (1), each owner's Tenant GET /agents/spend (≤4, at once), the owners' names (1): rest homeSpend (≤6). An agent is 403; none read is 503.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/home/statuses",
    accepts: [raw],
    subrequests: CALLER_CALLS + 6,
    summary:
      "The agents the person answers for, live and retired (retired_at) ones that said something, over every owner, by when each last spoke, newest first (?per_page=≤100&cursor=): `agents`, each as /user/agents?sort=status answers it without what it reaches, `next` (a cursor, or null), and `left_out` as /user/home/stops: the person's organizations (1), each owner's Tenant GET /agents/listing (≤4, at once), then the names of the owners and creators (1): rest homeStatuses (≤6). An agent is 403; none read is 503.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/home/stops",
    accepts: [raw],
    subrequests: CALLER_CALLS + 6,
    summary:
      "Home, read 1 (MECHANISMS.md): what stopped the agents the person answers for that nobody chose, by cause and what it's about, most agents first (≤20), with how many incidents and agents in all, `filling` while an owner's listing is still being filled in, and `left_out` for an owner unread or past the fourth: the person's organizations (1), each owner's Tenant GET /agents/incidents (≤4, at once), the owners' names (1): rest homeStops (≤6). An agent is 403; none read is 503.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/push",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS,
    summary:
      "{enabled, application_server_key, max_devices}: whether this instance pushes, from api's VAPID_PUBLIC_KEY (no call). 401 signed out.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/push/devices",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary: "The caller's push devices, from their Inbox (1). 401 signed out.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/user/push/devices",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{subscription, name?, renews?, quiet_hours?}: subscribe this browser, or update it (its endpoint's digest is its id), at the caller's Inbox (1). 201 the device; 422 when this instance doesn't push, a subscription that isn't one, or past the Inbox's limit.",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/user/push/devices/:id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{name?, quiet_hours?}: rename a device, or set or clear its quiet hours, at the caller's Inbox (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/user/push/devices/:id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary: "Remove a device, at the caller's Inbox (1). 204.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/user/push/devices/:id/test",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "One push, now, from the caller's Inbox (1; its one outside call is the Inbox's own): {result}, 202 when sent, else 200.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/mutes",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "What the caller muted, newest first, Link-paged: rest listMutes (≤2). 401 signed out.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/user/mutes",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "?kind=&target=: unmute, at the caller's Inbox: rest deleteMute (1). 204; 422 a kind that isn't one.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/watches",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The caller's watches everywhere, Link-paged: rest listWatches (≤2). 401 signed out.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/subscriptions",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The repositories the caller watches, Link-paged: rest listUserSubscriptions (≤2). 401 signed out.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/user/marks/*thing",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{at?} (ms or ISO; now by default): move the caller's read marker for thing forward, never back, at their Inbox (1). {thing, at, previous}.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/plan",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The caller's plan and this month's usage, main's shape (an agent's: its payer's): auth's GET /plan/usage at the caller's Account, which decides and answers 404 with plans off (1), the payer's login (1): rest viewerPlan (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/orgs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary: "The caller's organizations, Link-paged: rest userOrgs (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "An organization, with the caller's standing in it: rest getOrg (≤4).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/repos",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The organization's repositories the caller reaches, Link-paged: rest orgRepos (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/members",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "The organization's members (`?role=all|admin|member`), Link-paged: rest orgMembers (≤4).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/audit-log",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "GitHub's org audit log, newest first (`?per_page=≤100&before=&what=&why=`), Link-paged: for its owners and site administrators, 404 outside, 403 for a member (rest-org-people getAuditLog: the org from the directory 1, the caller's standing 1, auth's site-admin 1 for someone not an owner, the Tenant's GET /audit 1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/teams",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary: "The organization's teams, Link-paged: rest orgTeams (≤3).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/members/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204 when they're the organization's member; members ask (anyone else 404, as for no such member), anonymous 401: rest orgMember (≤2: the org and the login in one directory query, the Tenant's membersWhich).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/memberships/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Their membership (`admin` for an owner, `member`), 404 for a non-member; members ask (anyone else 404), anonymous 401: rest orgMembership (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/teams/:team_slug",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "One team; members ask (anyone else 404, as for no such team), anonymous 401: rest orgTeam (≤3: the org, the Tenant's membersWhich, its by-slug read).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/teams/:team_slug/members",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "A team's members, Link-paged, ?role=member|maintainer|all (another 422); members ask (anyone else 404), anonymous 401: rest orgTeamMembers (≤5: orgTeam's three, the Tenant's page of the team's members, the page's names in one directory batch).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/teams/:team_slug/memberships/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Their team membership (`role` member or maintainer, `active`), 404 when they aren't on it; members ask (anyone else 404), anonymous 401: rest orgTeamMembership (≤3: the org and the login in one directory query, the Tenant's membersWhich, its by-slug read with the account).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/orgs/:org",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3 + 4,
    summary:
      "{name?, description?, default_repository_permission?: none|read|write|admin, members_can_create_*: false} (owners; any other field, or another value of a fixed one, 422 and named, with nothing changed): org-v3 patchOrg (≤7: the org from the directory, auth's PATCH / for name and description on the caller's seal, the Tenant's PUT /reach/base on it, then rest getOrg's 4 for the answer).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/plan",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The org's plan and this month's usage (billing.md), for those auth's reader rule lets read it (others, and plans off, 404): org-v3 getOrgPlan (≤2: the org from the directory, auth's GET /plan/usage on the caller's seal).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/orgs/:org/projectsV2",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The owner's Projects, newest first, private ones to its people only (projects-ops getProjects: the owner and the page from the directory (2), the owner's Tenant on the caller's seal (1)).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/orgs/:org/projectsV2/:project_number",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A Project (projects-ops getProject: the directory (1), the Project's GET / (1)).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/fields",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Its fields in order: the directory (1), the Project's GET /fields (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/fields",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name, data_type, single_select_options?, iteration_configuration?}: 201 the field (a writer's): the directory (1), the Project's POST /fields (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/fields/:field_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary: "A field: the directory (1), the Project (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/items",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A page of its items (?fields, ?per_page ≤ 100, ?after; ?q is refused until views): the directory (1), the Project's GET /items (1), and what its items' issues say now, its GET /items/texts (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/items",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{type, owner, repo, number}: 201 the item (a writer's, for an issue the caller reads): the repository and the Project from the directory (2), the Project's POST /items (1), and the issue's body, its GET /items/texts (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/items/:item_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "An item (?fields): the directory (1), the Project (1), and the issue's body, its GET /items/texts (1).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/items/:item_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{fields: [{id, value}]}: the item's values set (a writer's): the directory (1), the Project (1), and the issue's body, its GET /items/texts (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/items/:item_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "204 (a writer's): the directory (1), the Project (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/users/:username/projectsV2",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The owner's Projects, newest first, private ones to its people only (projects-ops getProjects: the owner and the page from the directory (2), the owner's Tenant on the caller's seal (1)).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/users/:username/projectsV2/:project_number",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A Project (projects-ops getProject: the directory (1), the Project's GET / (1)).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/users/:username/projectsV2/:project_number/fields",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Its fields in order: the directory (1), the Project's GET /fields (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/api/v3/users/:username/projectsV2/:project_number/fields",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name, data_type, single_select_options?, iteration_configuration?}: 201 the field (a writer's): the directory (1), the Project's POST /fields (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/users/:username/projectsV2/:project_number/fields/:field_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary: "A field: the directory (1), the Project (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/users/:username/projectsV2/:project_number/items",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A page of its items (?fields, ?per_page ≤ 100, ?after; ?q is refused until views): the directory (1), the Project's GET /items (1), and what its items' issues say now, its GET /items/texts (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/api/v3/users/:username/projectsV2/:project_number/items",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{type, owner, repo, number}: 201 the item (a writer's, for an issue the caller reads): the repository and the Project from the directory (2), the Project's POST /items (1), and the issue's body, its GET /items/texts (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/users/:username/projectsV2/:project_number/items/:item_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "An item (?fields): the directory (1), the Project (1), and the issue's body, its GET /items/texts (1).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/api/v3/users/:username/projectsV2/:project_number/items/:item_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{fields: [{id, value}]}: the item's values set (a writer's): the directory (1), the Project (1), and the issue's body, its GET /items/texts (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/api/v3/users/:username/projectsV2/:project_number/items/:item_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "204 (a writer's): the directory (1), the Project (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number/items",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A page of the view's items, its filter applied, in its order (fields, per_page, after): the directory (1), the Project's GET /views/:n/items (1), and what its items' issues say now, its GET /items/texts (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/users/:username/projectsV2/:project_number/views/:view_number/items",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "As the org's: the directory (1), the Project's GET /views/:n/items (1), and what its items' issues say now, its GET /items/texts (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/views",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name, layout, filter?, visible_fields?, sort_by?, group_by?, vertical_group_by?}, and githost's own slice_by, field_sums, roadmap, columns as the view reads them: 201 the view (a writer's): the directory (1), the Project's POST /views (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/api/v3/users/:user_id/projectsV2/:project_number/views",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "As the org's, the owner named by id as GitHub's path does (a login works too): the owner's login and the Project from the directory (2), the Project (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/views",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "githost's (GitHub's REST makes views and lists none): every view in order (≤ 50), as POST answers one: the directory (1), the Project's GET /views (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "githost's: one view, as POST answers it: the directory (1), the Project's GET /views/:n (1).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "githost's updateProjectV2View (a writer's): POST's body, each key optional, slice_by null clearing the slice, and after (a view number, null for first) to move it; the view: the directory (1), the Project's PATCH /views/:n (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/views/:view_number",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "githost's deleteProjectV2View (a writer's; 422 for the last view): 204: the directory (1), the Project's DELETE /views/:n (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/users/:user_id/projectsV2/:project_number/views",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "githost's (GitHub's REST makes views and lists none): every view in order (≤ 50), as POST answers one: the owner's login when named by id, and the Project, from the directory (≤2), the Project's GET /views (1).",
  },
  {
    aspect: "projects",
    method: "GET",
    path: "/api/v3/users/:user_id/projectsV2/:project_number/views/:view_number",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "githost's: one view, as POST answers it: the owner's login when named by id, and the Project, from the directory (≤2), the Project's GET /views/:n (1).",
  },
  {
    aspect: "projects",
    method: "PATCH",
    path: "/api/v3/users/:user_id/projectsV2/:project_number/views/:view_number",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "githost's updateProjectV2View (a writer's): POST's body, each key optional, slice_by null clearing the slice, and after (a view number, null for first) to move it; the view: the owner's login when named by id, and the Project, from the directory (≤2), the Project's PATCH /views/:n (1).",
  },
  {
    aspect: "projects",
    method: "DELETE",
    path: "/api/v3/users/:user_id/projectsV2/:project_number/views/:view_number",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "githost's deleteProjectV2View (a writer's; 422 for the last view): 204: the owner's login when named by id, and the Project, from the directory (≤2), the Project's DELETE /views/:n (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/api/v3/orgs/:org/projectsV2/:project_number/drafts",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{title, body?}: 201 the draft's item (a writer's): the directory (1), the Project's POST /drafts (1).",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/api/v3/user/:user_id/projectsV2/:project_number/drafts",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{title, body?}: 201 the draft's item, the owner named by id as GitHub's path does: the owner's login and the Project from the directory (2), the Project (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/issue-types",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The organization's issue types, oldest first: org-v3 getIssueTypes (≤2: the org from the directory, the Tenant's GET /issue-types).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/orgs/:org/issue-types",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name, is_enabled, description?, color?} (owners): the type; at most 25, a taken name 422: org-v3 postIssueType (≤2: the org from the directory, the Tenant's POST /issue-types).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/orgs/:org/issue-types/:issue_type_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name, is_enabled, description?, color?} (owners): the type, replaced whole: org-v3 putIssueType (≤2: the org from the directory, the Tenant's PUT /issue-types/:id).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/orgs/:org/issue-types/:issue_type_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204 (owners); its issues are left with no type: org-v3 deleteIssueType (≤2: the org from the directory, the Tenant's DELETE /issue-types/:id).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/orgs/:org/memberships/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{role: member|admin} (owners): the membership, `pending` while it's an invitation to accept, `active` for a role changed or an agent of the org's or the caller's, which joins at once as a member: org-v3 putMembership (≤4: the org and the user or agent in one directory batch, the Tenant's PUT /reach/members/:id; and, when that refuses a role of admin, auth's site-admin and the Tenant's PUT /reach/owners/:id, by which a site administrator names an owner, `active` at once, where no owner can act. Where one can, the refusal stands).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/orgs/:org/members/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204 (owners; a member for themselves; their team memberships go too): org-v3 deleteMember (≤2: one directory batch, the Tenant's DELETE /reach/members/:id; 409 for the last owner).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/orgs/:org/memberships/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "As DELETE /orgs/:org/members/:username: org-v3 deleteMember (≤2).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/orgs/:org/teams",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name} (owners): 201 the team, its slug from the name; a taken name 422 already_exists: org-v3 postTeam (≤2: the org from the directory, the Tenant's POST /reach/teams).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/orgs/:org/teams/:team_slug",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{name} (owners, the team's maintainers): 200 the team renamed, its slug from the name, its members and grants kept; a taken name 422, for a maintainer also a slug another team has had: org-v3 patchTeam (≤3: the org from the directory, the Tenant's teamsWhich, its PUT /reach/teams/:id).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/orgs/:org/teams/:team_slug",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "204 (owners; not a team maintainer), its members' roles through it and its grants gone with it: org-v3 deleteTeam (≤3: the org from the directory, the Tenant's teamsWhich, its DELETE /reach/teams/:id).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/orgs/:org/teams/:team_slug/memberships/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{role?: member|maintainer, member by default} (owners, the team's maintainers): `{role, state: active}`, a repeat setting the role; someone not the org's member 422 with how to add them: org-v3 putTeamMembership (≤3: one directory batch, the Tenant's teamsWhich, its PUT /reach/teams/:id/members/:id).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/orgs/:org/teams/:team_slug/memberships/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "204 (owners, the team's maintainers): org-v3 deleteTeamMembership (≤3: one directory batch, the Tenant's teamsWhich, its DELETE).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/teams/:team_slug/repos",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The team's repositories by id, each a repository with the team's role in `permissions` and `role_name`, Link-paged; members only (others 404), anonymous 401: rest orgTeamRepos (≤2: the org from the directory, the Tenant's GET /reach/team-slugs/:slug/repos).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/orgs/:org/agents/:name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{rate_limit: {core?, graphql?} | null} (the org's owners, or a site administrator; up to the defaults, 422 past them): {login, rate_limit}: org-v3 patchOrgAgent (≤2: the agent from the directory, auth's PUT /rate on the caller's seal).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/invitations",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The org's open invitations, GitHub's shape (`role` admin or direct_member) with our expires_at; owners see all (the Tenant decides), outside 404: rest orgInvitations (≤3: the org, the Tenant's GET /reach/invitations?kind=org, the names).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/orgs/:org/invitations/:invitation_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204: withdrawn, by the org's owners (the Tenant decides); an id not the org's 404: rest cancelOrgInvitation (≤2: the org, the Tenant's DELETE).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/invitations",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The repository's open invitations, GitHub's shape with our expires_at, for its admins (the Tenant decides): rest repoInvitations (≤3: the repository, the owner's Tenant's GET /reach/invitations?kind=repo, the names).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/invitations/:invitation_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204: withdrawn, by the repository's admins (the Tenant decides); an id not its owner's 404: rest cancelRepoInvitation (≤2: the repository, the Tenant's DELETE).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/memberships/orgs",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?state=active|pending: the caller's pending invitations (with ours, `inviter`) then memberships, a page by org id: rest userMemberships (≤3: the home's received invitations and its sources, the names).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/memberships/orgs/:org",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "The caller's membership, active, or pending while invited; 404 for neither: rest userMembership (≤4: the org and the caller, the org's membersWhich, and for a non-member the home's received invitations and the inviter's name).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/user/memberships/orgs/:org",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{state: active}: accept the caller's invitation to the org; the membership, now active; 404 for none: rest answerMembership (≤3: the org and the caller, the home's received invitations, the org's accept).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/user/memberships/orgs/:org",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "204: decline the caller's invitation to the org (ours; GitHub declines by email); 404 for none: rest answerMembership (≤3).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/users/:agent/repository_invitations/:invitation_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204: accept an agent's repository invitation as whoever answers for it (its person, its org's owners: the inviting Tenant decides); 404 unless the login names a live agent (≤2: the agent from the directory, the inviting Tenant's accept).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/users/:agent/repository_invitations/:invitation_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "204: decline an agent's repository invitation, as PATCH (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/users/:agent/repository_invitations",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "An agent's received repository invitations, GitHub's shape, for whoever answers for it (its person, its org's owners: its home Tenant decides; others 404): rest listReceivedInvitations (≤3: the agent from the directory, its home's GET /views/invitations?accountId=, the names).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "The repository with the caller's permissions, 301 to /repositories/:id for an old name; a fork's parent and source as the caller reads them: rest getRepo (≤5).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo",
    accepts: [raw],
    subrequests: CALLER_CALLS + 7,
    summary:
      "{name?, description?, homepage?, private?, visibility?, default_branch?, has_issues?, has_projects?, has_wiki?, archived?, allow_merge_commit?, allow_squash_merge?, allow_rebase_merge?, allow_auto_merge?, delete_branch_on_merge?, security_and_analysis? {secret_scanning_push_protection: {status}} the setting; secret_scanning enabled only; another feature 422}: the Repo edits it on the caller's seal (members:admin; an existing default branch, a fork's visibility and the acceptance org's privacy are its), answered as GitHub's repository (a fork's with its parent and source); another field 422: rest editRepo (≤7).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204: the Repo deletes it on the caller's seal (members:admin), restorable for 90 days: rest deleteRepo (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repositories/:id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "The repository by id (where a moved repository's 301 points), a fork's parent and source as the caller reads them: rest getRepoById (≤5).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/pulls",
    accepts: [raw],
    subrequests: CALLER_CALLS + 7,
    summary:
      "{title, head, base, body?, draft?, maintainer_can_modify?, head_repo?}: a pull request from a branch of the repository or of a fork in its network (`owner:branch`, head_repo), opened by the Repo object on the caller's seal: rest createPull (≤7: a fork head's row and tip; the repositories' visibility as the caller reads them; the requested teams' names). 201 with Location; 401 for anonymous; 422 invalid, no such head, or a fork outside the network.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/archived-refs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?ref= or ?deleted=1: kept tips (ours), newest first, each named refs/archive/<ref>/<ts>Z-<seq>: rest archivedRefs (≤3). Link rel=next. Who can write there only (the Repo decides).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/archived-refs/removed",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Who removed kept tips before they expired, newest first: the ref, when, how many and by whom, never a SHA: rest archivedRemovals (≤3). Link rel=next. Who can write there only (the Repo decides).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/archived-refs",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?archive= (one kept tip) or ?all=1 (every one), removed for good by the repository's administrator: rest removeArchived (≤2). 202 {removed}; 404 for a name that isn't kept, 422 for neither or both.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/git/refs/*ref",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's ref delete (`heads/<branch>`, as gh pr merge --delete-branch sends it): the Repo deletes it as a push of its deletion would be, on the caller's seal, and keeps its tip (archived-refs/restore undoes it): rest deleteGitRef (≤2). 204; 403 when protection forbids it; 422 \"Reference does not exist\", and for the default branch.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/archived-refs/removals",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{commit}: remove a commit for good, by the repository's administrator (the Repo decides): rest askRemoval (≤3). 202 the removal, looking; what's in the way is looked at next. 409 while another is under way.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/archived-refs/removals/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A removal's state, for the repository's administrator: what's in the way, named; what confirming lets go of, named; the rounds; or why it stopped: rest removalOf (≤3). 404 for no such removal.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/archived-refs/removals/:id/confirm",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Confirm a ready removal, by the repository's administrator, recorded with who: every kept tip, closed or merged pull and made object that holds the commit is let go of, then it's removed for good: rest confirmRemoval (≤3). 202; 409 unless ready.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/archived-refs/restore",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{archive, ref?}: a kept tip put back, a ref update like a push on the caller's seal: rest restoreArchived (≤2). {ref, sha}; 404 for a name that isn't kept.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/orgs/:org/repos",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "{name, private?, visibility?, description?, auto_init?}: a repository in the organization, made by repo's service on S(api, create) on the caller's seal; the org's Tenant lets only its owners create (main's rule), as it reserves the slot: rest createOrgRepo (≤5; auto_init's first commit, with a README.md, 1). 201 with Location; 403 for one it doesn't let; 404 no such org; 422 for a name taken.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/user/repos",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{name, private?, visibility?, description?, auto_init?}: a repository under the caller's own account, made by repo's service on S(api, create) on the caller's seal: rest createUserRepo (≤4; auto_init's first commit, with a README.md, 1). 201 with Location; 422 for a name taken.",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/user",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name?, bio?}: the caller's own profile, at their Account object: rest updateViewer (≤2). 422 for a field githost doesn't keep.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/users/:username/site_admin",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub Enterprise's promote: auth's PUT /site-admin on the caller's seal, which admits only a site administrator: rest putSiteAdmin (≤2). 204.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/users/:username/site_admin",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "GitHub Enterprise's demote, as PUT: rest putSiteAdmin (≤2). 204.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/collaborators",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?affiliation=all|direct|outside&per_page=: who holds a role, by login, each with role_name, permissions, ref_patterns, paths and its sources (a team by slug), Link-paged; X-Githost-Members: trimmed outside the owning org; 403 for a public-only reader: rest listCollaborators (≤3).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/decisions",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?state=open|closed|all&kind=&for=<login>|@me&subject=&page=&per_page=: the repository's decisions as the caller reads them (the Repo's can(issues:read) on their seal), GitHub's simple users for its people, X-Total-Count: rest listDecisions (≤3). 404 for a repository they can't read; 422 for a bad filter or an unknown login.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/decisions",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{kind: ask | merge, subject, asked_of, question?}: a decision asked as the caller (the Repo's can(issues:write); whom it asks reads the repository, is no organization and isn't revoked): rest askDecision (≤3). 201; 401 for anonymous; 422 for a malformed ask.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/decisions/:id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "One decision, with what the caller may do with it (viewer): rest getDecision (≤3). 404 for none, or a repository they can't read.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/decisions/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{action: approve | feedback | delegate | take_back, to?, note?}: an act as the caller (the Repo's can(issues:write), or can(pulls:merge) on the base to approve a merge): rest actOnDecision (≤3). 401 for anonymous; 422 for a malformed act.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/notifications",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The caller's notification threads, newest first, unread unless ?all=true; ?participating=, ?since=, ?before=; Link-paged by cursor (50 a page): rest listNotifications (Inbox threads, the directory batch: 2). With ?wait= (main's agents' channel), what's ready within it (≤ 50 s), as one delivery leased two minutes: rest takeDelivery (the Inbox's take or its channel, for a person which senders are their own agents, the directory batch: 3). 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/notifications",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "Mark the caller's notifications read up to {last_read_at} (now when absent): rest markAllRead (Inbox read: 1). 202.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/deleted-repos",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "githost's own: the caller's deleted repositories still restorable, newest deletion first, ?per_page=&cursor=: rest viewerDeletedRepos (the caller's login 1, the directory's list 1). 403 for a fine-grained token, 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/deleted-repos",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "An organization's, for its owners; 404 for anyone else: rest listDeletedRepos (the org 1, the Tenant's membersWhich 1, the directory's list 1). 403 for a fine-grained token, 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/deleted-repos/:id/restore",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{id, name, full_name}: a deleted repository live again, by its admin, by id (its name is hidden): rest restoreDeletedRepo (the Repo's POST /restore 1, its owner's login 1). 409 while the delete is still settling, 404 once it's gone for good, 403 when the payer has no room.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/deleted-repos/:id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "202: a deleted repository gone for good now, its storage and name freed soon after, by its owner or an owner of its organization, signed in (403 for an agent or any token): rest purgeDeletedRepo (the Repo's POST /purge 1). 409 for one that isn't deleted, 404 for someone with no reach.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/notices",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?all=&since=&before=&per_page=&page=: githost's own, the caller's threads with no repository that GitHub's list leaves out (account notices and messages, repository: null, a message with its whole text), newest first, unread unless all (main's): rest listNotices (Inbox threads 1, directory 1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/notifications/count",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{unread}: the caller's unread threads, for a shell's dot (main's own): rest countNotifications (Inbox count: 1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/notifications/threads/:thread_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One of the caller's threads: rest getThread (Inbox thread, the directory batch: 2). 404 for one they haven't.",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/notifications/threads/:thread_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "Mark a thread read: rest markThreadRead (Inbox: 1). 205; 404 for one they haven't.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/notifications/threads/:thread_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "Mark a thread done: rest markThreadDone (Inbox: 1). 204, a thread already gone too.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/notifications/threads/:thread_id/subscription",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Whether the caller muted the thread ({ignored}): rest getThreadSubscription (Inbox thread, mute: 2). 404 for a thread they haven't.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/notifications/threads/:thread_id/subscription",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{ignored}: mute the thread (true) or unmute it: rest setThreadSubscription (Inbox thread, mute: 2).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/notifications/threads/:thread_id/subscription",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Unmute the thread: rest deleteThreadSubscription (Inbox thread, mute: 2). 204.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/notifications/deliveries/:delivery_id/ack",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "Acknowledge a delivery the caller took (main's own; idempotent): rest ackDelivery (Inbox: 1). 404 for an id that can't be one.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/notifications/read",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{repo, type: Issue|PullRequest, number} or {repo, type: File, path}: the caller opened the subject, so its thread is read (main's own): rest readSubject (directory repoByName, Inbox: 2). 204.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/notifications",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "The caller's threads in a repository they read, as GET /notifications: rest repoNotifications (directory, the Repo's GET /, Inbox, the directory batch: 4).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/notifications",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Mark the caller's notifications in a repository they read read up to {last_read_at}: rest markRepoRead (directory, the Repo's GET /, Inbox: 3). 202.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/overlaps",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?ref= (a branch or full ref; optionally &path=) other work sharing paths with it, or ?path= every active branch changing it; 422 without either. Newest push first, ≤per_page (default and most 50), each {path, ref, branch, pull_request, agent, on_behalf_of, pushed_at}; x-githost-truncated when more share them: rest listOverlaps (≤3). The Repo checks contents:read.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/watches",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The caller's watches in a repository they read (ours, main's v3-watches): each {id, url, repository, paths, ref, branch, created_at, updated_at}: rest repoWatches (≤2). 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/watches/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One of the caller's watches; 404 when there's none: rest readRepoWatch (≤2). 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/watches/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{paths (or path): ≤10 globs, ref?: a branch or full ref, null the default branch}: make or replace the caller's watch; a push by someone else that changes a match rings it once. 201 created, 200 replaced; 422 the globs or ref: rest putRepoWatch (≤2). 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/watches/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204: the caller's watch removed (kept as a version); 404 when there's none: rest deleteRepoWatch (≤2). 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/subscription",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The caller's subscription to a repository they read: watching it (subscribed) or ignoring it (their mute of it); 404 when neither, or for a repository they can't read: rest getRepoSubscription (≤3). 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/subscription",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{subscribed?, ignored?}: watch a repository the caller reads, or ignore (mute) it, which stops watching; neither does neither; 422 for a flag that isn't a boolean; a full credential's (the Inbox refuses a fine-grained token): rest setRepoSubscription (≤4). 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/subscription",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "204: neither watches nor ignores a repository the caller reads; a full credential's: rest deleteRepoSubscription (≤4). 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/subscribers",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Who watches a repository the caller reads, Link-paged: rest listSubscribers (≤3).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/collaborators/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "204 when the login holds a role on the repository by a grant, a membership or a team (an agent's the lowest over its chain), else 404; another's needs the caller's push access (403): the directory (1), an agent's chain from its Account (1), the owner's Tenant's roles on S(repo, reach) (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204 when the team has the org's repository, else 404: the directory (1), the org Tenant's GET /reach/team-slugs/:slug/grants/:repoId on S(repo, reach) (1; anyone inside the org).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{permission?: pull|triage|push|maintain|admin, push by default}: the team granted the org's repository, 204: the directory (1), the org Tenant's PUT by slug (1; an org owner). 422 a repository the org doesn't own or a custom permission.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The team's grant withdrawn, 204: the directory (1), the org Tenant's DELETE by slug (1; an org owner).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/teams",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A page of the teams granted an org's repository, each with its grant's permission, Link rel=next: the directory (1), the org Tenant's GET /reach/repos/:id/teams on S(repo, reach) (1; maintainers and admins, else 403). A repository no org owns answers [] to a reader: Repo's GET / (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/collaborators/:username/permission",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "GitHub's {permission, role_name, user} for the login, as the collaborator read judges it (none when they hold no role), with the branches and paths their writes are kept to (`limits`) and whose role caps an agent (`limited_by`): ≤3 past the caller, and the names of its chain's when they limit it (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/collaborators/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{permission?}: a grant changed at once (204: an agent, an org member, or a person who holds one, a demotion included), or a person new to the repository invited (201, GitHub's repository invitation), by the owner's Tenant on the caller's seal: rest putCollaborator (≤4).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/collaborators/:username",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The direct grant withdrawn at once (204) by the owner's Tenant on the caller's seal, a repository admin's: rest deleteCollaborator (≤2).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/forks",
    accepts: [raw],
    subrequests: CALLER_CALLS + 7,
    summary:
      "{organization?, name?, default_branch_only?}: a fork under the caller or an org, made by repo's service on S(api, create) on the caller's seal: rest createFork (≤7). 202 with the repository; 422 a name taken, 403 another's account or over the limit, 404 a parent the caller can't read, 409 retry.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/merge-upstream",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{branch}: bring a fork's branch up to its parent's (GitHub's Sync fork): {message, merge_type: none|fast-forward|merge, base_branch: parent-owner:branch}; a branch the fork lacks is created. rest mergeUpstream (≤3). 409 on conflicts, 422 not a fork or no such branch upstream.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/forks",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "?sort=newest&per_page=: the parent's direct forks the caller may see, newest first, minimal repositories with fork and created_at, Link-paged on repo's keyset: rest listForks (≤4).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/deployments",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "GitHub's deployments newest first, ?sha=&ref=&task=&environment= narrowing, Link's next on the id (deployments:read): the repository (1), the Repo's GET /deployments (1), the creators (1) (rest listDeployments).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/deployments",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{ref, task?, auto_merge?, required_contexts?, payload?, environment?, description?, transient_environment?, production_environment?}: 201 with the deployment (deployments:write); 422 a ref naming no commit, 409 a required context not passing: the repository (1), the Repo's POST /deployments (1, which may ask the engine), the creator (1) (rest createDeployment). auto_merge never merges.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/deployments/:deployment_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A deployment (deployments:read): the repository (1), the Repo (1), the creator (1) (rest getDeployment).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/deployments/:deployment_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Delete an inactive deployment, or its environment's only one (deployments:write): 204, 422 otherwise: the repository (1), the Repo (1) (rest deleteDeployment).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/deployments/:deployment_id/statuses",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A deployment's statuses newest first, Link's next on the id (deployments:read): the repository (1), the Repo (1), the creators (1) (rest listStatuses).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/deployments/:deployment_id/statuses",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{state, target_url?, log_url?, description?, environment?, environment_url?, auto_inactive?}: 201 with the status (deployments:write); a success marks earlier ones in its environment inactive: the repository (1), the Repo (1), the creator (1) (rest createStatus).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/deployments/:deployment_id/statuses/:status_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A deployment status (deployments:read): the repository (1), the Repo (1), the creator (1) (rest getStatus).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/environments",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {total_count, environments} by name, paged by page and per_page (deployments:read): the repository (1), the Repo (1) (rest listEnvironments).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/environments/:environment_name",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "An environment, its name one segment (%2F for a slash) (deployments:read): the repository (1), the Repo (1) (rest getEnvironment).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/environments/:environment_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{wait_timer?, prevent_self_review?, reviewers?, deployment_branch_policy?}: the environment made or updated (an administrator's); 422 for a protection rule asked for, none being enforced yet: the repository (1), the Repo (1) (rest putEnvironment).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/environments/:environment_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Delete an environment (an administrator's): 204; its deployments stay: the repository (1), the Repo (1) (rest deleteEnvironment).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/releases",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 6,
    summary:
      "Releases newest first, drafts only to writers, Link's next on the id: the repository (1), the Repo's GET /releases (1), the people (1), and with Accept: …html+json their notes as body_html (≤3) (rest listReleases).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/releases",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{tag_name, target_commitish?, name?, body?, draft?, prerelease?}: 201 with the release; the tag is made at the target when it doesn't exist (contents:write): the repository (1), the Repo's POST /releases (1), the people (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/releases/latest",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 6,
    summary:
      "The newest published release that's neither a draft nor a prerelease: 3 calls, as a release's read (rest getRelease).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/releases/tags/:tag",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 6,
    summary:
      "The release of a tag (slashes as %2F or as segments): 3 calls (rest getRelease).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/releases/:release_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 6,
    summary:
      "A release; a draft is 404 to readers: the repository (1), the Repo (1), the people (1) (rest getRelease).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/releases/:release_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The fields given change; publishing a draft dates it (contents:write): 3 calls (rest updateRelease).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/releases/:release_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204; the tag stays, and its assets' bytes go after (contents:write): the repository (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/releases/:release_id/assets",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The release's uploaded assets, one page: the repository (1), the release (1), the people (1) (rest listAssets).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/releases/:release_id/assets",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "GitHub's upload_url: ?name=&label=, the body the bytes (Content-Length required, 411 without; 1 byte to 2 GiB), streamed to RepoService, which reserves, writes R2 and completes: the repository (1), RepoService (1), the release's tag (1), the uploader's name (1). 201 with the asset.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/releases/:release_id/assets/uploads",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "An asset uploaded in parts begun: ?name=&label=, {size, content_type?}, 1 byte to 2 GiB, reserved as an upload is (contents:write): the repository (1), the Repo, which reserves and starts R2's multipart upload (1), the release's tag (1), the uploader's name (1). 201 with the asset, `starter`, and its asset_id and part_size; 422 as for an upload.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/releases/assets/:asset_id/parts/:n",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A part of an upload in parts, 1 to 10000, at most 64 MiB with a Content-Length (411 without), streamed to R2: the repository (1), RepoService (1), the Repo and one R2 call there. {part_number, etag}; 403 another's upload; 409 one complete; 413 too large.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/releases/assets/:asset_id/complete",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{parts: [{part_number, etag}]}: an upload in parts completed (its uploader): the repository (1), the Repo, which completes R2's multipart upload (1), the release's tag (1), the uploader's name (1). 201 with the asset; 400 parts R2 refuses; 422 a size other than the one begun, the asset removed.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/releases/assets/:asset_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "The asset's JSON (the repository, the asset, its release, the uploader: 4), or with Accept: application/octet-stream its bytes streamed from RepoService (the repository (1), RepoService (1)).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/releases/assets/:asset_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary: "{name?, label?} (contents:write): 4 calls (rest updateAsset).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/releases/assets/:asset_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204, its bytes deleted after (contents:write): the repository (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/events",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "A page of the repository's events as GitHub's (PushEvent, CreateEvent, PullRequestEvent, IssuesEvent…), newest first, none older than 90 days, Link's next: directory repoByName (1), Repo's GET /, which decides who may read it (1), repo's merged reads of the owner's feed (1), the actors' names (1) (rest listRepoEvents).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/activity",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?direction=asc|desc&ref=&per_page=: the ref log as GitHub's repository activities ({id, before, after, ref, timestamp, activity_type, actor}), a page at a time with Link's next: directory repoByName (1), the Repo's GET /log, which decides who may read it (1), the actors' names (1) (rest listActivity).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/user/repository_invitations",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The caller's unexpired repository invitations as GitHub's, oldest first, in the home Tenant's pages: its GET /views/invitations and the names (rest listReceivedInvitations, ≤2). 401 signed out.",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/user/repository_invitations/:invitation_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "Accept, as the invitee: the inviting Tenant, named by the wire id, POST /reach/invitations/:inviteId/accept (rest acceptReceivedInvitation, 1). 204; 404 for someone else's or no invitation.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/user/repository_invitations/:invitation_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "Decline, as the invitee: the inviting Tenant's DELETE /reach/invitations/:inviteId (rest declineReceivedInvitation, 1). 204; 404 for someone else's or no invitation.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/check-suites/:check_suite_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "GitHub's check suite, its status and conclusion from its newest checks: the repository (1), the Repo's GET /ci/suites/:id (checks:read) (1), its creator's name (1) (rest getCheckSuite). 404 none.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/commits/:ref/check-suites",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "GitHub's {total_count, check_suites} for a commit, at most 100: the repository (1), the Repo's GET /ci/commits/:oid/suites (checks:read) (1), their creators' names (1) (rest listCommitCheckSuites). `ref` is a full commit sha; a branch name is refused 422.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/artifacts",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's artifacts list, ready and expired, newest first (?name=, ?per_page= at most 100, ?page=): the repository (1), the Repo's GET /ci/artifacts (actions:read) (1) (rest listArtifacts). {total_count, artifacts}.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/runs/:run_id/artifacts",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One run's artifacts, as the repository's list: the repository (1), the Repo's GET /ci/artifacts?run= (actions:read; 404 for no such run) (1) (rest listArtifacts).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/artifacts/:artifact_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's artifact, ready or expired: the repository (1), the Repo's GET /ci/artifacts/:id (actions:read) (1) (rest getArtifact).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/actions/artifacts/:artifact_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Delete an artifact: the repository (1), the Repo's DELETE /ci/artifacts/:id (actions:write) (1) (rest deleteArtifact), its bytes deleted in the Repo's queue. 204.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/artifacts/:artifact_id/:archive_format",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "An artifact's ZIP (zip the only format, else 404), streamed with its Content-Length, at most 4 GiB less a part: the repository (1), RepoService's GET /ci/:repoId/artifacts/:id/zip (1), which checks actions:read at the Repo and gets it from R2 in one call (its own 2). 410 once expired.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/workflows",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's workflows list, {total_count, workflows}: the repository (1), the Repo's GET /ci/workflows (actions:read) (1) (rest listWorkflows). Cursor pages, at most 100.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/workflows/:workflow_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One workflow, by id or file name (ci.yml): the repository (1), the Repo's workflow or its workflows to find the file (actions:read) (1) (rest getWorkflow).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/workflows/:workflow_id/runs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "A workflow's runs, as the runs list: the repository (1), an actor's login (1), the workflow by file name (1), the Repo's page (1), the people's names (1) (rest listRuns).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/runs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "GitHub's workflow runs, newest first, {total_count, workflow_runs}, filtered by actor, branch, event, status (or conclusion) and head_sha: the repository (1), an actor's login (1), the Repo's GET /ci/runs (actions:read) (1), the people's names (1) (rest listRuns). Cursor pages, at most 100.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/runs/:run_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "One workflow run, its latest attempt: the repository (1), the Repo's GET /ci/runs/:id (actions:read) (1), the people's names (1) (rest getRun).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/runs/:run_id/jobs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The latest attempt's jobs, {total_count, jobs} (filter=latest only, else 422): the repository (1), the Repo's page (actions:read) (1) (rest listRunJobs).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/runs/:run_id/attempts/:attempt_number/jobs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One attempt's jobs, {total_count, jobs}: the repository (1), the Repo's page (actions:read) (1) (rest listRunJobs).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/actions/runs/:run_id/rerun",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Re-run every job as a new attempt (actions:write): the repository (1), the Repo's rerun, which dispatches it (1) (rest rerunRun). 201 {}.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/actions/runs/:run_id/rerun-failed-jobs",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Re-run the failed, cancelled and timed-out jobs and those that need them (actions:write; 422 when none failed): the repository (1), the Repo's (1) (rest rerunRun). 201 {}.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/actions/runs/:run_id/cancel",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Cancel a run (actions:write; 409 when finished): the runner stops at its next report. The repository (1), the Repo's (1) (rest cancelRun). 202 {}.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/actions/runs/:run_id/approve",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Approve a fork's run waiting for approval (actions:write; never the pull's author's side): the repository (1), the Repo's (1) (rest approveRun). 201 {}.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/jobs/:job_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's workflow job, with ours (`log`: complete, parts, live_url): the repository (1), the Repo's GET /ci/jobs/:id (actions:read) (1) (rest getJob). 404 for no such job, or a check run that isn't one.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/jobs/:job_id/logs/live",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Ours, main's live log: ?after=<part> (0), a running job's log from that part, at most six parts as one text, {job_id, status, complete, parts, next, text}; read on from next until complete: the repository (1), the Repo's GET /ci/jobs/:id/log/live (actions:read) (1), whose engine call reads the parts (1) (rest getJobLogsLive). 422 for an after that isn't a part number; 410 once the log expired.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/jobs/:job_id/logs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "A job's whole log as text/plain, piped with its Content-Length and never buffered (GitHub redirects to a download; the bytes come at once): directory repoByName (1), RepoService GET /ci/:repoId/jobs/:jobId/log (1), whose Repo decides who reads it (actions:read), with x-githost-log-complete: true. A running job: its first live page instead (the Repo's GET /ci/jobs/:id/log/live, 1, whose engine call reads the parts, 1), x-githost-log-complete: false and Link on to logs/live. 404 no repository or job; 410 expired.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/actions/jobs/:job_id/rerun",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Re-run one job of a run's latest attempt, and the jobs that need it, as a new attempt (actions:write): the repository (1), the Repo's job rerun, which dispatches it (1) (rest rerunJob). 201 {}.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/jobs/:job_id/summary",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Ours: what a job wrote to GITHUB_STEP_SUMMARY, text/markdown of at most 1 MiB, with its Content-Length: the repository (1), RepoService's GET /ci/:repoId/jobs/:id/summary (1), which checks actions:read at the Repo and gets it from R2 in one call (its own 2). 404 for no such job, or one that wrote none.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/runs/:run_id/logs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The run's latest attempt's logs as one ZIP, GitHub's 302 to a download URL valid 60 s (a presigned R2 GET) where R2's S3 credentials are set, else the ZIP itself (application/zip, its Content-Length, never buffered): directory repoByName (1), RepoService GET /ci/:repoId/runs/:runId/logs (1), whose Repo decides who reads it (actions:read) and which builds it on the first download. 202 with Retry-After while another download builds it; 404 no repository or run, or until every job finished; 410 expired.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/runs/:run_id/attempts/:attempt_number/logs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One attempt's logs as one ZIP, as …/runs/:run_id/logs: directory repoByName (1), RepoService GET /ci/:repoId/runs/:runId/attempts/:attempt/logs (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/secrets",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {total_count, secrets}: names and dates only, a page by page/per_page with Link: directory repoByName (1), the Repo's GET /ci/secrets, which decides who reads it (secrets:write) (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/caches",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {total_count, actions_caches}: the repository's ready cache entries (actions:read), filtered by ref and a key prefix, sorted (created_at, last_accessed_at, size_in_bytes; desc by default), paged: directory repoByName (1), the Repo's GET /ci/caches (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/actions/caches",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Delete the cache entries with `key` (required), on `ref` if given (actions:write): directory repoByName (1), the Repo's DELETE /ci/caches (1), which releases their bytes and queues their objects' deletes. 200 with the entries deleted.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/actions/caches/:cache_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Delete one cache entry (actions:write): directory repoByName (1), the Repo's DELETE /ci/caches/:id (1). 204; 404 none.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/cache/usage",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {full_name, active_caches_size_in_bytes, active_caches_count} (actions:read): directory repoByName (1), the Repo's GET /ci/caches/usage (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/cache/usage-policy",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {repo_cache_size_limit_in_gb} and our {repo_cache_size_limit_in_bytes}, the cap past which the oldest entries are evicted (actions:read): directory repoByName (1), the Repo's GET /ci/caches/policy (1).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/actions/cache/usage-policy",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Set {repo_cache_size_limit_in_gb} (1 to 10) or our {repo_cache_size_limit_in_bytes} (1 to 10 GiB), one of them (settings:write): directory repoByName (1), the Repo's PUT /ci/caches/policy (1). 204.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/secrets/public-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {key_id, key}: the repository's sealed-box public key, made on first use (secrets:write): directory repoByName (1), the Repo's GET /ci/secrets/public-key (1). 503 without DATA_KEYS.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One secret's {name, created_at, updated_at}, never its value (secrets:write): directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/actions/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{encrypted_value, key_id} sealed to the public key (as gh secret set sends it), or {value}: kept sealed under DATA_KEYS (secrets:write). 201 new, 204 replaced; 422 for GitHub's name rules, past 48 KB or 100 secrets: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/actions/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Delete a secret (secrets:write). 204; 404 when there's none: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/variables",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {total_count, variables} with their values, a page by page/per_page with Link (variables:read, and a role here): directory repoByName (1), the Repo's GET /ci/variables (1).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/actions/variables",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name, value}: create a variable (variables:write). 201; 409 when it exists; 422 for GitHub's name rules, past 48 KB, 500 variables or 256 KB in all: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/variables/:name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One variable {name, value, created_at, updated_at} (variables:read, and a role here): directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/actions/variables/:name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name?, value?}: update or rename a variable (variables:write). 204; 404, 409 onto another, 422 as a create's: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/actions/variables/:name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Delete a variable (variables:write). 204; 404 when there's none: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/permissions/artifact-and-log-retention",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {days, maximum_allowed_days}: how many days the repository keeps CI logs and logs ZIPs (90 until set, at most 90): directory repoByName (1), the Repo's GET /ci/retention, which decides who reads it (an admin: members:admin) (1).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/actions/workflows/:workflow_id/dispatches",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{ref, inputs?}: run a workflow by its workflow_dispatch trigger (actions:write). The workflow is its id, file name or path; the ref a branch or tag, never a sha; at most 25 inputs, 65,535 bytes (422). 204: directory repoByName (1), the Repo's POST /ci/workflows/dispatches (1); the runner reads the workflow when the dispatch is sent.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/actions/workflows/:workflow_id/enable",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Turn a workflow back on, by id or file name, whatever turned it off; its schedules start again. 204: directory repoByName (1), the Repo's PUT /ci/workflows/enabled (actions:write) (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/actions/workflows/:workflow_id/disable",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Turn a workflow off, by id or file name: nothing starts it, and its runs can't be re-run. 204: directory repoByName (1), the Repo's PUT /ci/workflows/enabled (actions:write) (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/actions/permissions/artifact-and-log-retention",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{days}: set the CI log retention, 1 to 90 (422 otherwise), applied to the logs already kept; the expired ones' bytes are deleted by the Repo's ci/prune in the background, never in this request. 204: directory repoByName (1), the Repo's PUT /ci/retention, an admin's (members:admin) (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/commits/:ref/check-runs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "The newest check run of each name at a sha or a branch's tip, {total_count, check_runs}: rest listCheckRuns (≤4). Link rel=next; 422 for an unknown ref or a filter not kept (check_name, status, app_id, filter=all).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/check-runs",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{name, head_sha, status?, conclusion?, details_url?, external_id?, started_at?, completed_at?, output?}: a check run at a commit, its creator the caller: rest createCheckRun (≤3). 201 with Location. output.annotations (at most 50, else 422) go on to the Repo, which stores up to 1000 a check run and counts the rest.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/check-runs/:check_run_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "One check run, an app's or a workflow job's, GitHub's shape: the repository (1), the Repo's GET /ci/checks/:id (checks:read) (1), its creator's name (1) (rest getCheckRun). 404 none.",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/check-runs/:check_run_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Its creator moves a check run on (name, status, conclusion, details_url, external_id, times, output; annotations added): the repository (1), the Repo's PATCH /ci/checks/:id (checks:write) (1), its creator's name (1) (rest updateCheckRun).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/check-suites/:check_suite_id/check-runs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A check suite's check runs, oldest first, the newest per name (filter=latest, the default) or all, {total_count, check_runs}, Link-paged by id: the repository (1), the Repo's GET /ci/suites/:id/checks (checks:read) (1), the creators' names (1) (rest listSuiteCheckRuns).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/commits/:ref/check-annotations",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Ours, as main's: the annotations of the commit's newest check run per name, by path and line (?path= one file's), each with its check run, {total_count, dropped, annotations}: the repository (1), a branch's tip (<=1), the Repo's GET /ci/commits/:oid/annotations (checks:read) (1) (rest listCommitAnnotations).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/commits/:ref/status",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "GitHub's combined status, the newest per context, failing first: the repository (1), a branch's tip (<=1), the Repo's GET /ci/commits/:oid/status (checks:read) (1), the creators' names (1) (rest getCombinedStatus).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/commits/:ref/statuses",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "Every status posted at a commit, newest first, GitHub's bare array, Link-paged by id: the repository (1), a branch's tip (<=1), the Repo's page (checks:read) (1), the creators' names (1) (rest listCommitStatuses).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/commits/:ref/rollup",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "Ours, as main's (GraphQL's statusCheckRollup): the commit's newest check runs and statuses counted by state, and a page of them, Link-paged: the repository (1), a branch's tip (<=1), the Repo's GET /ci/commits/:oid/rollup (checks:read) (1), the creators' names (1) (rest getRollup).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/actions/commit-states",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Ours, as main's: each commit's checks rolled up, {states: {sha: {state, total, failing, pending}}}, commits with none left out (?sha=a,b, at most 100): the repository (1), the Repo's GET /ci/states (checks:read) (1) (rest commitStates).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/check-runs/:check_run_id/annotations",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's annotations of a check run in the order they were made, Link-paged on the Repo's id (per_page at most 100): the repository (1), the Repo's GET /ci/checks/:id/annotations (checks:read) (1) (rest listCheckRunAnnotations). 404 for no such check run.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/statuses/:sha",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{state, context?, description?, target_url?}: a commit status: rest createCommitStatus (≤3). 201.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/branches",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's branches by name, each with whether a rule covers it, paged by page and per_page (30, at most 100) with a Link next, ?protected=true|false only those: directory repoByName (1), the Repo's GET /refs/branches (contents:read) (1) (rest listBranchesOf).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/branches/*branch",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One branch, its name plain or with slashes encoded: directory repoByName (1), the Repo's GET /refs/branches?name= (contents:read) (1) (rest getBranch). 404 Branch not found.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/rules/branches/*branch",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The rules on a branch as GitHub's rule objects, from its most specific protected pattern; [] when none covers it: directory repoByName (1), the Repo's GET /rules (contents:read) (1) (rest branchRules).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/rulesets",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Each protected pattern as GitHub's repository ruleset, without conditions, rules or bypass_actors: directory repoByName (1), the Repo's GET /rules (contents:read) (1) (rest listRulesets).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/rulesets/:ruleset_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One ruleset whole; bypass_actors only for a caller who may change it (rules:admin): directory repoByName (1), the Repo's GET /rules?actors=1 (contents:read) (1) (rest getRuleset). 404 for an id no pattern has.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/rulesets",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "GitHub's repository ruleset, written as its one pattern's rule (the rule page's and classic protection's): directory repoByName (1), the Repo's GET /rules (1), the repository for ~DEFAULT_BRANCH (≤1), PUT /protection/:pattern (rules:admin, audit-logged) (1) (rest createRuleset). A pattern protected already gains the ruleset's rules. 201 with the ruleset whole; 422 for more than one pattern, exclusions, enforcement other than active, or a rule type not kept here.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/rulesets/:ruleset_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "A ruleset updated: what's given replaces that part, `rules` all of them, new conditions moving it to their pattern: directory repoByName (1), the Repo's GET /rules (1), the repository for ~DEFAULT_BRANCH (≤1), DELETE the old pattern when it moves (≤1), PUT /protection/:pattern (1) (rest updateRuleset). 404 for an id no pattern has.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/rulesets/:ruleset_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A ruleset's pattern unprotected: directory repoByName (1), the Repo's GET /rules (1), DELETE /protection/:pattern (rules:admin, audit-logged) (1) (rest deleteRuleset). 204; 404 for an id no pattern has.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/branches/:branch/protection",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "GitHub's classic rule on a branch or pattern, written whole, bypass logins as ids: rest putProtection (≤3). 422 for restrictions or an unknown login.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/branches/:branch/protection",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A branch's rule as Repo shows the caller: rest getProtection (≤3). 404 when it isn't protected.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/secret-scanning/push-protection-bypasses",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's push protection bypass, {reason, placeholder_id}: directory repoByName (1), the Repo's POST /secret-scanning/push-protection-bypasses (audit-logged) (1) (rest createPushProtectionBypass). 200 {reason, expire_at, token_type}, for 3 hours; 404 for anyone but the pusher whose refused push named the placeholder; 422 for another reason.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/branches/:branch/protection",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Unprotect a branch: rest deleteProtection (≤2). 204; 404 when it isn't protected.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/hooks",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The repository's webhooks (hooks:admin; Not Found to anyone else, signed out too): the repository (1), the Repo's GET /webhooks (1) (rest listHooks).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/hooks",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name?: web, config: {url, content_type?, secret?, insecure_ssl?}, events?, active?}: a webhook, pinged when active: rest createHook (≤2). 201 with Location; 422 for a URL that isn't public http(s), a secret past 1,000 characters, events past 100, or past 20 hooks.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/hooks/:hook_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One webhook, its secret masked: rest getHook (≤2). 404 for an id that isn't a positive integer.",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/hooks/:hook_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{config?, events?, add_events?, remove_events?, active?}: absent fields kept, checked as on create: rest updateHook (≤2).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/hooks/:hook_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary: "Delete a webhook and its deliveries: rest deleteHook (≤2). 204.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/hooks/:hook_id/config",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary: "A webhook's config, its secret masked: rest getHookConfig (≤2).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/hooks/:hook_id/config",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{url?, content_type?, secret?, insecure_ssl?}: rest updateHookConfig (≤2).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/hooks/:hook_id/pings",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Ping a webhook: rest pingHook (≤2), one queue send in the Repo. 204.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/hooks/:hook_id/deliveries",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A webhook's deliveries newest first, Link's next on the id (per_page ≤ 100): rest listDeliveries (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/hooks/:hook_id/deliveries/:delivery_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One delivery with its request and response: rest getDelivery (≤2).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/hooks/:hook_id/deliveries/:delivery_id/attempts",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Redeliver under its guid: rest redeliver (≤2). 202; 422 when its body was cut and its event has gone.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 6,
    summary:
      "?state=&head=&base=&sort=&direction=&cursor=&per_page=: a page of pull requests as the caller sees them, `head` a branch or a fork's `owner:branch`: rest listPulls (≤6: the base's and every fork head's visibility in one merged read; the requested teams' names in one Tenant read). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/commits/:commit_sha/pulls",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 6,
    summary:
      "The pull requests a commit is in, GitHub's bare array (at most 100; a branch reads as its tip): rest listCommitPulls (≤6, the requested teams' names among them).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 9,
    summary:
      "A pull request with its auto-merge and place in the queue, GitHub's mergeable_state, what blocks its merge for the caller (merge_blockers), and with Accept: …html+json its body as body_html (≤3): rest getPull (≤9).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/files",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "?page=&per_page= (≤100): a page of the pull request's files, the engine building only that page (POST /code/diff with `pull`, ≤1); at most 3000, past which pages are empty. Link rel=next.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/commits",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "?page=&per_page= (≤100): a page of the pull request's commits, oldest first (POST /code/compare with `pull`, 1), their authors' accounts (2), the provenance chains' names (1); at most 250. Link rel=next.",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/pulls/:number",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "{title?, body?, state?, base?, maintainer_can_modify?}: a pull request edited on the caller's seal: rest editPull (≤5). 422 for a base that isn't a branch of this repository.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/comments",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A page of the repository's line comments, every pull's, oldest first: rest listRepoReviewComments (≤3). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/comments/:comment_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary: "One line comment: rest getReviewComment (≤3).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/merge",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204 when the pull request is merged, else 404, as GitHub: rest isMerged (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/requested_reviewers",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 6,
    summary:
      "{users, teams}: who the pull request asks to review, from rest getPull (≤6).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/requested_reviewers",
    accepts: [raw],
    subrequests: CALLER_CALLS + 6,
    summary:
      "{reviewers: logins (an agent as owner/name), team_reviewers: the org's team slugs, ≤15 together}: ask them to review; 201 with the pull request. Teams are named by the org's Tenant on the caller's seal; the Repo decides who may ask and be asked (422 a non-collaborator, the author). rest requestReviewers (≤6).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/requested_reviewers",
    accepts: [raw],
    subrequests: CALLER_CALLS + 6,
    summary:
      "{reviewers, team_reviewers}: withdraw those requests; 200 with the pull request. rest requestReviewers (≤6).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A submitted review, or the caller's own pending one: rest getReview (≤3).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id/comments",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A page of a review's line comments, oldest first: rest listReviewCommentsOf (≤3). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/threads/:thread_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Ours, as main's: one review thread with its comments (at most 100): rest getThread (≤3).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id/events",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "{event, body?, reach?}: the caller's pending review sent with its verdict; 200 with the review. 422 for one already submitted: rest submitReview (≤5).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary: "{body}: a review's summary, by its author: rest editReview (≤3).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "The caller's pending review discarded; 200 with it as it was, 422 for a submitted one: rest discardReview (≤4).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id/dismissals",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{message, event?}: a submitted review dismissed: rest dismissReview (≤3).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/reviews/:review_id/comments",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "Ours: a line comment or reply added to the caller's pending review: rest addReviewComment (≤5). 201 with Location.",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/pulls/comments/:comment_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{body}: a line comment, or the caller's own draft, edited: rest editReviewComment (≤3).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/pulls/comments/:comment_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A line comment, or the caller's own draft, deleted; 204: rest deleteReviewComment (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/comments/:comment_id/reactions",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A line comment's reactions (?content), a page, oldest first: rest listCommentReactions (≤3).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/pulls/comments/:comment_id/reactions",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{content}: the caller's reaction to a line comment; 201: rest createCommentReaction (≤3).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/pulls/comments/:comment_id/reactions/:reaction_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The caller's reaction taken back; 204: rest deleteCommentReaction (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/threads",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Ours: a page of review threads with their comments, oldest first: rest listThreads (≤3). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/threads/:thread_id/resolution",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "Ours: a review thread resolved; 200 with it: rest setResolution (≤5).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/threads/:thread_id/resolution",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "Ours: a review thread unresolved; 200 with it: rest setResolution (≤5).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/suggestions",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Ours: {comments, commit_message?}: those comments' suggestions as one commit on the head; 201 {sha, applied, revision}: rest applySuggestions (≤2).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/auto-merge",
    accepts: [raw],
    subrequests: CALLER_CALLS + 7,
    summary:
      "Ours: {merge_method?, commit_title?, commit_message?}: merged when nothing blocks it; 200 with the pull request: rest setAutoMerge (≤7).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/auto-merge",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "Ours: auto-merge off; 204: rest clearAutoMerge (≤2).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/merge",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{merge_method?, sha?, commit_title?, commit_message?}: a merge on the caller's seal: rest mergePull (≤2). {sha, merged, message}; 405 not mergeable, 409 the head moved.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/update-branch",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{expected_head_sha?, update_method?}: the base's latest commits into the head branch, on the caller's seal: rest updateBranch (≤2). 202 {message, url}; 422 the head moved, nothing new on the base, or a conflict.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/reviews",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "A page of submitted reviews, oldest first, the caller's own pending one last: rest listReviews (≤5). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/reviews",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{event?, body?, commit_id?, comments?}: a review, submitted or pending: rest createReview (≤3).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/comments",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A page of line comments, oldest first: rest listReviewComments (≤3). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/comments",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{body, path, line, side?, start_line?, start_side?} or {body, in_reply_to}: a line comment or a reply: rest createReviewComment (≤3). 201 with Location.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/comments/:comment_id/replies",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{body}: a reply in the comment's thread, on its line: rest createReply (≤3). 201 with Location.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/queue",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{expected_head_sha?, jump?}: the pull into its base's merge queue (ours; GitHub's is GraphQL's): rest enqueuePull (≤3). 201 with the entry.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/pulls/:number/queue",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The pull out of its base's merge queue, by its enqueuer, its author or someone who could merge it: rest dequeuePull (≤2). 204, in the queue or not.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/merge-queue",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?branch=: a base's merge queue, its configuration and entries (ours): rest mergeQueue (≤3).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/issues",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{title, body?, assignees?, labels?, milestone?}: an issue, opened by the Repo object on the caller's seal, its assignees' logins (people and owner/name agents) read as ids: rest createIssue (≤3). 201 with Location; 401 for anonymous; 422 invalid or an unknown login.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/files",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{branch?, from?, expect?, message?, edits: [{path, content | content_base64 | delete: true, mode?, base?}]}: one commit by the caller, made by the Repo object on the caller's seal, which decides contents:write on the branch with its protection and path grants (rest postFiles: the repository's row 1, the commit 1). Body at most 2 MiB. 201 {commit, old, files}; 200 {commit, old, files, already: true} when every file was already as asked (the tip, nothing written); 401 for anonymous; 404 no repository or branch; 409 the tip moved or a file changed since its base (named); 413 past MAX_BYTES; 422 the body.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/contents/*path",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's create or update file contents, {message, content (Base64), sha?, branch?}: one commit by the caller, as POST /files with one edit based on sha (rest putContents: the repository's row 1, the commit 1). 201 created or 200 updated, {content, commit}; 401 for anonymous; 404 no repository or branch; 409 another file than sha there; 422 no message or content, or sha left out for a file that exists.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/contents/*path",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's delete a file, {message, sha, branch?}: one commit by the caller removing the file at sha (rest deleteContents: the repository's row 1, the commit 1). 200 {content: null, commit}; 401 for anonymous; 404 no repository, branch or file; 409 another file than sha there; 422 no message or sha.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/commits/:ref",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "?page=&per_page=: the commit at a branch, tag or sha as GitHub's, with its stats and files (the first 300, or pages of at most 100 up to 3,000, with Link; total_files and files_truncated say when there are more, patch_too_large where a text file has no patch) and ours: pushed_by and provenance, its chain named: the Repo's code read on the caller's code claim, which decides who may read (1), the authors' accounts (2), the chain's names (1), a large commit's page or sums (1) (rest getCommit). 422 for an unknown ref.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/commits",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "?sha=&path=&per_page=&page=&cursor=: commits newest first as GitHub's list, each with its authors' accounts, pushed_by and provenance: the Repo's log or a path's history on the caller's code claim, which decides who may read (1), the authors' accounts (2), the chains' names (1) (rest listCommits). One walk of at most MAX_WALK (500) commits: per_page at most 100, a page past 500 commits 422, the Link header's cursor for the rest. 404 for an unknown sha; 422 a per_page or page that isn't a positive integer.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/contents/*path",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?ref=: what a path holds, as GitHub's contents: a directory's first CONTENTS_DIR_MAX (1,000) entries (x-githost-truncated and a Link to its git tree past them), a file with its content as base64 up to 1 MiB (encoding none past it), a symlink, a submodule; with Accept application/vnd.github.raw, a file's bytes, streamed, at most MAX_BLOB (100 MB; past it 403 too_large), a directory still listed (rest getContents: the raw read 1, the contents read 1). 404 for an unknown ref or path.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/readme",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?ref=: the root's README, as readme/*dir answers a directory's (rest getReadme: the README 1, the file 1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/readme/*dir",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?ref=: a directory's README (none: the root's) as a contents file; Accept application/vnd.github.html, the engine's sanitized rendering of its first 512 KiB (x-githost-truncated past them), relative links to this host's pages; application/vnd.github.raw, its bytes, at most MAX_BLOB (rest getReadme: the README 1, the file 1). 404 when there's none.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/compare/*basehead",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 4,
    summary:
      "?page=&per_page=: base...head (or base..head; an owner: prefix dropped) as GitHub's compare: the commits from the merge base, a page of at most 250, and the files changed; counts_capped past the engine's 100,000 commits, files_truncated and total_files past its 300 files; Link rel=next while commits remain (rest compareCommits: the code read 1, the authors' accounts 2, the chains' names 1). 404 for a basehead that doesn't parse, an unknown ref or no common ancestor; 422 a page or per_page that isn't a positive integer.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/blame/*path",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "?ref=&ranges=1-10,20-30: ours (GitHub has blame only in GraphQL): each range of lines and the commit that last changed it, provenance joined for the first 2,000 commits; files of at most 1 MB (rest getBlame: the code read 1). 422 without a path or for a range that isn't 1-based with start <= end.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/tarball/*ref",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "The repository at a ref (none: HEAD's branch) as a tar.gz under <owner>-<name>-<ref>/: built by the engine into R2 and streamed back with its Content-Length, bounded by the engine's archive cap (100,000 files, 1 GiB, checked before it builds; past it 413); HEAD answers its size alone (rest getArchive: the code read 1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/zipball/*ref",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "As tarball/*ref, as a zip: bounded by the engine's archive cap (100,000 files, 1 GiB; past it 413) (rest getArchive: the code read 1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/tags",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The repository's tags by name, each with the commit it names (peeled), paged by cursor, per_page at most 100 (rest listTags: the directory 1, the Repo's GET /refs 1). contents:read: others not found.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/git/refs",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Every ref, paged by cursor (rest getGitRefs: the directory 1, the Repo's GET /refs 1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/git/refs/*ref",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "One ref by its name without refs/ (heads/main, tags/v1), else the refs starting with it, 404 for none (rest getGitRefs: the directory 1, the exact name 1, the page 1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/git/matching-refs/*ref",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The refs starting with the name, maybe none (rest getGitRefs: the directory 1, the Repo's GET /refs 1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/git/ref/*ref",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "One ref by its name, 404 for none (rest getGitRefs: the directory 1, the exact name 1).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/git/refs",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      '{ref: "refs/heads/…", sha}: a new ref at an object of this repository, judged and recorded as a push of it (rest postRef: the directory 1, the Repo\'s POST /objects/ref 1). 201 with Location; 422 "Reference already exists", "Object does not exist", or why the push would be refused; 403 without contents:write there.',
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/git/refs/*ref",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      '{sha, force?}: a ref moved, as a push (rest patchRef: the directory 1, the Repo\'s POST /objects/ref 1). 200; 422 "Reference does not exist", "Update is not a fast forward" without force, or why the push would be refused.',
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/git/blobs",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{content, encoding?: utf-8|base64}: a blob, of about 4 MiB at most (OBJECT_BODY_BYTES; 413 past it) (rest postBlob: the directory 1, the Repo's POST /objects 1). 201 {sha, url}. Kept 7 days unless something comes to point at it.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/git/trees",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{tree: [{path, mode, type?, sha | content}], base_tree?}: a tree, over base_tree's when it's given, sha: null taking a path out (rest postTree: the directory 1, the Repo's POST /objects 1). 201, as GET git/trees/:sha lists it; 422 for an object that isn't here.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/git/commits",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{message, tree, parents?, author?, committer?, signature?}: a commit no ref is at yet, the caller's unless it names an author (rest postCommit: the directory 1, the Repo's POST /objects 1). 201; 422 for a tree or parent that isn't here.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/git/commits/:sha",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "A commit by its 40-hex id as a git object: no files, no accounts; 404 for anything else (rest getGitCommit: the code read 1).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/git/tags",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{tag, message, object, type, tagger?}: an annotated tag's object; its ref is a POST git/refs of its own (rest postTag: the directory 1, the Repo's POST /objects 1). 201.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/git/tags/:sha",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "An annotated tag object by its id, 404 unless it's 40 hex and a tag (rest getGitTag: the code read 1, the engine's tags action for one oid).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/git/trees/:sha",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "?recursive=: a tree by its id, or a branch's, tag's or commit's, as GitHub's git/trees body, recursive for any value but 0 and false: the engine stops at GitHub's limits, 100,000 entries and 7,000,000 bytes of them, and says truncated: true, so the answer is read whole and is at most about 7 MB (rest getGitTree: the code read 1). 404 for no such tree.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/git/blobs/:sha",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "A blob by its 40-hex id as GitHub's {sha, node_id, size, url, content (base64), encoding}, or its bytes with Accept application/vnd.github.raw: streamed from the engine, bounded by MAX_BLOB (100 MB; past it 403 too_large) (rest getGitBlob: the code read 1). 404 for anything but 40 hex, or no such blob.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/provenance/:ref",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The provenance of the commit at a branch, tag or sha: who pushed it, for whom, its chain named, its sessions: the Repo's code read (1), the chain's names (1) (rest getProvenance). 422 for an unknown ref.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/search/code",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "GitHub's code search over the repositories `q` names with repo: (at most 5): each one's code index read on the caller's claim, one call a repository (rest searchCode), merged by score; text_matches with the text-match media type. A repository the caller can't read is GitHub's 422, or 404 to a stranger; `unindexed` names those whose code isn't indexed yet.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/push-hooks",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?per_page=&before=: githost's push hooks (docs/using/mods.md): the registration, the day's registrations, and the newest runs (per_page 1..100, default 30; before a run id, else 422), Link's next on the last run: the repository (1), the Repo's GET /push-hooks, which checks contents:read (1) (rest listPushHooks).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/search/commits",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "GitHub's commit search over the repositories `q` names with repo: (at most 5): each one's commit index of its default branch read on the caller's claim, one call a repository (rest searchCommits), merged best first or by author-date or committer-date; words and GitHub's commit qualifiers. A repository the caller can't read is GitHub's 422, or 404 to a stranger; `incomplete_results` while a history is still being indexed.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/search/index/:owner/:repo",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 1,
    summary:
      "Ours: what the code index holds for a repository the caller reads, {repository, indexed, updated_at, segments, documents, bytes, stats}: `indexed` is the default-branch commit it reflects (null before the first build), so an agent can tell when its push is searchable. The Repo's own manifest, one call (rest searchIndex); 404 for one the caller can't read.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/search/issues",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 7,
    summary:
      "GitHub's issue search over what the caller reads, as web's search reads it (repo's merged reviews, narrowed by GitHub's qualifiers: is:, author:, assignee:, user: and org:, label:, dates and more), newest update first or by created, updated or comments; at most two repositories (five repo: names), GitHub's 422 (404 to a stranger) for one the caller can't read, and 422 naming any qualifier it can't apply. Pages past the first 100 results are refused. The names (1), each named repository's access (1) and reviews (1), their authors and repositories (2) (rest searchIssues).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/search/repositories",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's repository search: every public repository and the caller's own, by BM25 with the exact name first, or sort=updated by the latest push; in:, user:, org: and pushed:, and 422 naming any other qualifier. Pages past the first 100 results are refused. The search (1) and its owners (1) (rest searchRepositories).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/provenance/sessions",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{commits (≤100 full SHAs), session}: attaches a session to commits whose push the Repo object recorded, all or nothing, once per commit; the caller must be each commit's pusher, its owner or a repository admin: rest attachSessions (≤2). 201 {session, via, commits}; 401 for anonymous; 403 or 422 naming the commits at fault.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/imports",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{size}: an import of that many bytes started, reserved against the owner's storage from now until it goes: RepoService /imports on S(api, imports) (1). 201 {id, size, partSize, parts, direct}; 401 anonymous; 403 no write or past the storage limit; 422 no size.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/imports/:id/parts/:n",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "A part's presigned PUT straight to R2, its exact length signed, when the host has R2's S3 credentials: RepoService (1). {partNumber, method, bytes, url, expires}; 404 without them; 400 past the import's parts.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:owner/:repo/imports/:id/parts/:n",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "A part, its Content-Length exactly what the import's size makes it (partSize, the last what's left), streamed to RepoService and on to R2 (1). 411 without a length; 400 another length.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/imports/:id/complete",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{parts, updates?}: the import checked by the engine and applied like a push, all or nothing: RepoService (1). 200; 409 a refusal; 422 the engine rejected it.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:repo/imports",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{size}: an import of that many bytes started, reserved against the owner's storage from now until it goes: RepoService /imports on S(api, imports) (1). 201 {id, size, partSize, parts, direct}; 401 anonymous; 403 no write or past the storage limit; 422 no size. (an acceptance repository's flat name)",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:repo/imports/:id/parts/:n",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "A part's presigned PUT straight to R2, its exact length signed, when the host has R2's S3 credentials: RepoService (1). {partNumber, method, bytes, url, expires}; 404 without them; 400 past the import's parts. (an acceptance repository's flat name)",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:repo/imports/:id/parts/:n",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "A part, its Content-Length exactly what the import's size makes it (partSize, the last what's left), streamed to RepoService and on to R2 (1). 411 without a length; 400 another length. (an acceptance repository's flat name)",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:repo/imports/:id/complete",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{parts, updates?}: the import checked by the engine and applied like a push, all or nothing: RepoService (1). 200; 409 a refusal; 422 the engine rejected it. (an acceptance repository's flat name)",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/export",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. A snapshot of the repository started (its admins only): RepoService /export on S(api, export) (1), the directory and the Repo (2 there). A backup token's is recorded in its administrator's audit log (auth, 1). 201 the manifest; 401 anonymous; 404 for anyone else.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/export/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. The open snapshot's manifest: RepoService (1). 404 when it's gone.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:owner/:repo/export/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. The snapshot ended, its pins and saved rows dropped: RepoService (1). 204.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/export/:id/keys/:part",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. The repository's keys (program#364): `keys`, every key with its box still sealed and its giving to workflows; `users`, a page of their givings to agents; `used`, a page of their record of use; `secrets`, a page of its Codespaces secrets, each box still sealed (?after= the last page's next). Accounts by login. Live, not of the snapshot: RepoService (1), and the directory and the keys object there. 404 another part.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/export/:id/tables/:table",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. A page of a table at the moment, after ?after= (a row number): RepoService (1), and for `people` one directory read there. 400 a bad after; 404 a table not in the export; 409 githost upgraded meanwhile.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/export/:id/collaborators",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal (a repository admin's). A page of the repository's direct grants as they stand, after ?after= (the last page's next): {collaborators: [{login, role, refs, paths, giverRoot}], unnamed: [id], next}; giverRoot the first agent of the agent's own tree that gave it, or null. The repository (1), its owner's Tenant (1), the names (1), whose givers are of the agent's own tree (1). 400 a bad after.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/export/:id/teams",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal (a repository maintainer's). A page of the repository's team grants as they stand, after ?after=: {teams: [{slug, role}], next}. The repository (1), its owner's Tenant (1). 400 a bad after.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/export/:id/shut-out",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal (a repository admin's). A page of the agents shut out of the repository as they stand, after ?after=: {agents: [login], unnamed: [id], next}. The repository (1), its owner's Tenant (1), the names (1). 400 a bad after.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/export/:id/objects",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. A page of at most 1000 objects under the manifest's ?prefix= (its index), from ?cursor=: RepoService (1), one R2 list there. 400 a prefix not the manifest's.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/export/:id/object",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. One object by ?path=, streamed: RepoService (1), one R2 get there. 400 a path outside the export's packs and prefixes.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:repo/export",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. A snapshot of the repository started (its admins only): RepoService /export on S(api, export) (1), the directory and the Repo (2 there). A backup token's is recorded in its administrator's audit log (auth, 1). 201 the manifest; 401 anonymous; 404 for anyone else. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:repo/export/:id",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. The open snapshot's manifest: RepoService (1). 404 when it's gone. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:repo/export/:id",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. The snapshot ended, its pins and saved rows dropped: RepoService (1). 204. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:repo/export/:id/keys/:part",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. The repository's keys (program#364): `keys`, every key with its box still sealed and its giving to workflows; `users`, a page of their givings to agents; `used`, a page of their record of use; `secrets`, a page of its Codespaces secrets, each box still sealed (?after= the last page's next). Accounts by login. Live, not of the snapshot: RepoService (1), and the directory and the keys object there. 404 another part. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:repo/export/:id/tables/:table",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. A page of a table at the moment, after ?after= (a row number): RepoService (1), and for `people` one directory read there. 400 a bad after; 404 a table not in the export; 409 githost upgraded meanwhile. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:repo/export/:id/collaborators",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 5,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal (a repository admin's). A page of the repository's direct grants as they stand, after ?after= (the last page's next): {collaborators: [{login, role, refs, paths, giverRoot}], unnamed: [id], next}; giverRoot the first agent of the agent's own tree that gave it, or null. The repository (1), its owner's Tenant (1), the names (1), whose givers are of the agent's own tree (1). 400 a bad after. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:repo/export/:id/teams",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal (a repository maintainer's). A page of the repository's team grants as they stand, after ?after=: {teams: [{slug, role}], next}. The repository (1), its owner's Tenant (1). 400 a bad after. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:repo/export/:id/shut-out",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 4,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal (a repository admin's). A page of the agents shut out of the repository as they stand, after ?after=: {agents: [login], unnamed: [id], next}. The repository (1), its owner's Tenant (1), the names (1). 400 a bad after. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:repo/export/:id/objects",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. A page of at most 1000 objects under the manifest's ?prefix= (its index), from ?cursor=: RepoService (1), one R2 list there. 400 a prefix not the manifest's. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:repo/export/:id/object",
    accepts: [raw, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. One object by ?path=, streamed: RepoService (1), one R2 get there. 400 a path outside the export's packs and prefixes. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/restore",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. {manifest}, at most 4 MiB: a restore begun into the repository, which must be empty (its admins only): RepoService /restore on S(api, export) (1), the directory and the Repo (2 there). 201 {id}; 400 not an export's manifest of this format; 409 a newer or row-rewritten export, or a repository not empty; 413 too large.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/restore/publish",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. A restored repository made public, as its backup had it: RepoService (1), the directory and the Repo there. 200 {visibility}; 409 when the backup didn't have it public, its owner made it, or anyone has acted in it since; 422 a fork or a wiki.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:owner/:repo/restore/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. The restore abandoned, its staging dropped: RepoService (1). 204.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/restore/:id/keys/:part",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. {rows}, a page of an export's keys (program#364), before the commit: `keys`, each sealed under the id the restore's manifest names; `users` and `used`, givings and the record of use of keys restored here, by login; `secrets`, its Codespaces secrets, which open here as sealed there. RepoService (1), and the directory and the keys object there. {restored, skipped, dropped}: the agents dropped have no account of that login here. 409 keys-elsewhere when the repository's owner isn't the export's, keys-here or secrets-here when it has its own.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/restore/:id/tables/:table",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. {columns, rows}, at most twice the export's page: a page staged, its account and repository ids rewritten for this instance (`people` resolves its logins in one directory batch): RepoService (1). 400 a malformed page; 404 a table not in the manifest; 413 too large.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/restore/:id/commit",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. The staged rows made the repository's in one transaction, the bytes stored reserved at its payer first: RepoService (1), the Repo and one Tenant call there. 403 over a limit; 409 the repository isn't empty any more.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:owner/:repo/restore/:id/object",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. One object by ?path=, whole, at most 64 MiB with a Content-Length, streamed to R2: RepoService (1), the Repo twice and one R2 put there. 400 a path outside the export's; 413 larger (send it in parts).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/restore/:id/uploads",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. An object by ?path= begun in parts: RepoService (1), the Repo there, which starts the upload. 201 {upload, partSize}; 400 a path outside the export's.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:owner/:repo/restore/:id/uploads/:upload/parts/:n",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. A part, 1 to 10000, at most 64 MiB with a Content-Length, streamed to R2: RepoService (1), the Repo and one R2 call there. 400 a bad part number; 404 an upload this restore didn't start; 413 too large.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/restore/:id/uploads/:upload/complete",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. {parts: [{partNumber, etag}]}: the upload completed: RepoService (1), the Repo and one R2 call there. 400 malformed or incomplete parts; 404 an upload this restore didn't start.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:repo/restore",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. {manifest}, at most 4 MiB: a restore begun into the repository, which must be empty (its admins only): RepoService /restore on S(api, export) (1), the directory and the Repo (2 there). 201 {id}; 400 not an export's manifest of this format; 409 a newer or row-rewritten export, or a repository not empty; 413 too large. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:repo/restore/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. The restore abandoned, its staging dropped: RepoService (1). 204. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:repo/restore/:id/keys/:part",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. {rows}, a page of an export's keys (program#364), before the commit: `keys`, each sealed under the id the restore's manifest names; `users` and `used`, givings and the record of use of keys restored here, by login; `secrets`, its Codespaces secrets, which open here as sealed there. RepoService (1), and the directory and the keys object there. {restored, skipped, dropped}: the agents dropped have no account of that login here. 409 keys-elsewhere when the repository's owner isn't the export's, keys-here or secrets-here when it has its own. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:repo/restore/:id/tables/:table",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. {columns, rows}, at most twice the export's page: a page staged, its account and repository ids rewritten for this instance (`people` resolves its logins in one directory batch): RepoService (1). 400 a malformed page; 404 a table not in the manifest; 413 too large. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:repo/restore/:id/commit",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. The staged rows made the repository's in one transaction, the bytes stored reserved at its payer first: RepoService (1), the Repo and one Tenant call there. 403 over a limit; 409 the repository isn't empty any more. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:repo/restore/:id/object",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. One object by ?path=, whole, at most 64 MiB with a Content-Length, streamed to R2: RepoService (1), the Repo twice and one R2 put there. 400 a path outside the export's; 413 larger (send it in parts). (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:repo/restore/:id/uploads",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. An object by ?path= begun in parts: RepoService (1), the Repo there, which starts the upload. 201 {upload, partSize}; 400 a path outside the export's. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:repo/restore/:id/uploads/:upload/parts/:n",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. A part, 1 to 10000, at most 64 MiB with a Content-Length, streamed to R2: RepoService (1), the Repo and one R2 call there. 400 a bad part number; 404 an upload this restore didn't start; 413 too large. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:repo/restore/:id/uploads/:upload/complete",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A site administrator (auth, 1) on S(api, admin), else the caller's seal. {parts: [{partNumber, etag}]}: the upload completed: RepoService (1), the Repo and one R2 call there. 400 malformed or incomplete parts; 404 an upload this restore didn't start. (the repository as owner%2Fname, as backup.ts names it)",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/conversations",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The gateway's new conversation: {project?, title, markdown, assignees?, labels?, state?, parent?} opens one issue file, {project?, issues: [...]} 1 to 20 in one commit, by the caller on the default branch (Repo POST /record/issues): rest openConversations (≤2). 201 {subject, commit, similar} or {subjects, commit, similar}; 401 anonymous; 403 no push there; 404 no repository or project; 422 a blank title, past 20, or issue files off.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/projects",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      '{name, parent?}: a new project, <parent>/<slug(name)>/STATUS.md (the status file\'s name) holding "# <name>", one commit by the caller on the default branch: rest createProject (≤2). 201 {path, commit}; 401 anonymous; 403 no push there; 409 no commits yet or a status file already there; 422 the name, the parent, or status files off.',
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/board/columns",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?project=<path>, {value, before?}: a board column added before `before` (else before the closed one), one commit of the project's schema file by the caller: rest changeColumns (≤2), the Repo's POST /record/board/columns. 201 Record.ColumnsWritten; 401 anonymous; 403 no push there; 404 no project; 409 the record catching up; 422 a value taken or not a word. Also at /record/board/columns, main's older path.",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/repos/:owner/:repo/board/columns/:value",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?project=<path>, {value?, color?, description? (≤200), limit? (1 to 10,000)}, null clearing a detail: the column renamed (its issues moved, ≤50) and its details set, one commit by the caller: rest changeColumns (≤2). Record.ColumnsWritten; 404 no such column; 422 invalid details, or issues of the column on other branches. Also at /record/board/columns/:value.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:owner/:repo/board/columns/:value",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?project=<path>: an empty column deleted, with its look, one commit by the caller: rest changeColumns (≤2). Record.ColumnsWritten; 404 no such column; 422 the last (closed) column, or an issue file in it on any branch. Also at /record/board/columns/:value.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/projects",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?path=<path>: that project's page (the record page without the root's branches; path= the root's); else ?under=<path>&after=<path>: the projects at and below `under`, ≤100 in path order, `next` the cursor: rest getProjects (≤3). 404 for an unknown project.",
  },
  // An organization's people and teams at main's paths (rest/org-people-ops.ts, scripts/backup.ts's
  // accounts half). Each: the org and any login named from the directory (1), the caller's
  // standing from the Tenant (1), auth's site-admin for someone outside (1), then its own.
  {
    aspect: "rest",
    method: "GET",
    path: "/api/orgs/:org/members",
    accepts: [raw, anonymous, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 5,
    summary:
      "?after=<login>&limit=≤100: the org's members, [{login, role}] by id, for its members and site administrators (404 otherwise): the Tenant's page (1) and its names (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/orgs/:org/teams",
    accepts: [raw, anonymous, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 5,
    summary:
      "?after=<slug>&limit=≤100: the org's teams, [{slug, name, members}] by id, for its members and site administrators (404 otherwise): `after`'s team (1), the Tenant's page (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/orgs/:org/teams/:slug/members",
    accepts: [raw, anonymous, INSTANCE_EXPORT],
    subrequests: CALLER_CALLS + 6,
    summary:
      "?after=<login>&limit=≤100: a team's members, [{login}], for the org's members and site administrators (404 otherwise; no such team 404): the team by slug (1), the Tenant's page (1), its names (1).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/orgs/:org/teams",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{name, slug?}: a team (its owners and site administrators; a member 403, anyone else 404): 400 for a name or slug, 409 for a slug taken by a team or one of its agents. The Tenant's POST /reach/teams (1). 201 {slug, name}.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/orgs/:org/teams/:slug/members/:login",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "A team member (the org's owners and site administrators; a member 403, anyone else 404): the team by slug (1, 404 for none), the Tenant's PUT (1); 422 for someone not the org's member. {slug, login}.",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:repo/teams/:slug",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "{role} (read, triage, write, maintain, admin; pull and push too): a team's grant on an org's repository, as a restore's regrant puts it back (the repository as owner%2Fname): the directory's primary (1), the caller's standing (Tenant membersWhich 1, auth's site-admin 1 for someone not an owner), the team by slug (1), the Tenant's PUT /reach/teams/:teamId/grants/:repoId (1). The org's owners and site administrators; a member 403, anyone else 404, a team that isn't one 404; 422 for a repository no org owns, to its owner. {slug, role}.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/issues/schema",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?project=<path>: the schema a project's issues follow (its issue folder's schema file, the nearest above, or githost's default), its text, and write_to, where the project's own file goes; contents:read in the Repo object: rest getIssueSchema (≤2). 404 for an unknown project.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/issues/counts",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?project=<path>: what a project's issues' front matter holds, counted (keys by use, their types, their most used values; main's readValueCounts); contents:read in the Repo object: rest getValueCounts (≤2). 404 for an unknown project, or issues turned off.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/keys/:name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One key by its name (secrets:write): Repo's Keys.View, never its value: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:owner/:repo/keys/:name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Save a key, or change the one of that name: {value, or encrypted_value and key_id sealed to actions/secrets/public-key as gh seals one; where: {hosts, headers, calls (null for any)} (a new key's, or another); about?}. Secrets:write, from a person signed in or on a token they made signed in, or an agent on its own token (never a CI job's): an agent's key is changed only by it, those above it, or a person who administers the repository (403 not-above), and a person's never by an agent; an agent's value that looks like another service's key waits for sure: true (422 looks-elsewhere). 201 Keys.View when new, else 200; 422 for a value that doesn't open, and a new host or header takes the value again: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:owner/:repo/keys/:name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Remove a key, and every agent's use of it (secrets:write). 204: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/keys/asks",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "An agent with a role in the repository asks for a key it lacks: {name, where: {hosts, headers, calls?}, why}. 201 the ask, with `reached`: the logins of the people told, in Notifications, who may give it (none, when nobody on the agent's chain may); asked again, it replaces its last for that name and tells nobody again. 409 has-it, 422 asks-full (20 waiting): directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/keys/asks",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "What agents have asked for (secrets:write): {asks: [{id, agentId, ownerId, name, place, why, askedAt}]}: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:owner/:repo/keys/asks/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Give an agent the key it asked for (secrets:write, a person who chose to): {value (or encrypted_value and key_id), where, until?} saves it at the where you send (never the ask's alone) and gives it in one write; with none, the key of that name saved already is given. Keys.View: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:owner/:repo/keys/asks/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Decline an ask (secrets:write): the agent is told. 204: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/keys/:name/uses",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Who used a key and when (secrets:write): {uses: [{by: {kind: agent|job, id}, hour, host, call, sent, refused, lastAt, lastSentAt, why}], after}, an hour a row (call: the place's name, or the method; never the path), latest first, 100 a page (?after= from the last); kept 90 days: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/mirror",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The repository's mirror (members:admin): Mirror.View ({remote, key, refs, setBy, setAt, lastPush, refused, pending}), or null. Directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:owner/:repo/mirror",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      'Set up the mirror: {remote: "github.com/owner/name", key: NAME}, a saved key given to the mirror. Members:admin, from a person who chose to. Its default branch and v* tags go to the remote from now on. 201 or 200 Mirror.View; 409 not-public; 422 key-not-given. Directory repoByName (1), the Repo (1).',
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:owner/:repo/mirror",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "No mirror any more (members:admin). 204; 404 when there was none. Directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/repos/:owner/:repo/mirror/push",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Push the mirror now (members:admin): 202 Mirror.View, pending. Directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:owner/:repo/keys/:name/workflows",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Let the repository's workflows use a key: {until?} (ms; null until it's taken away). A trusted run's CI job (any branch pushed here, never a fork's pull request) gets its stand-in from its next start. Secrets:write, from a person who chose to; never an agent's key (422 agent-saved). Keys.View: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:owner/:repo/keys/:name/workflows",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Take a key away from the repository's workflows (secrets:write): a running job's next request with it is refused. 204: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:owner/:repo/keys/:name/mirror",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Let the repository's mirror push with a key: {} (until it's taken away). Its pushes to GitHub go through the key door with it, only while it's given. Secrets:write, from a person who chose to; never an agent's key (422 agent-saved). Keys.View: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:owner/:repo/keys/:name/mirror",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Take a key away from the repository's mirror (secrets:write): its next request with it is refused, and no push starts. 204; 404 when it wasn't given: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/repos/:owner/:repo/keys/:name/agents/:login",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Let the agent :login use a key: {until?} (ms; null until it's taken away). Secrets:write, from a person as for a save, for a person's key; for an agent's key, only the agent that saved it, on its own token, to an agent below it, or once that agent has retired those above it and the people who administer the repository (403 not-saver, 422 not-below). Keys.View; 422 no-agent: directory repoByName (1) and the agent (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/repos/:owner/:repo/keys/:name/agents/:login",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Take the agent :login's use of a key away (secrets:write); its next request with it is refused. 204: directory repoByName (1) and the agent (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/repos/:owner/:repo/record",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?project=<path>&brief=true: the repository's record page, the root's or a project's (its status, plan, projects, notes, branches, activity; an admin's for-you lines): rest getRecord (≤3). 404 for an unknown project.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/:number",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 6,
    summary:
      "An issue as the caller sees it, and with Accept: …html+json its body as body_html (≤3): rest getIssue (≤6).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/issues/:number",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{title?, body?, state?, state_reason?, assignees?, labels?, milestone?}: an issue edited on the caller's seal: rest editIssue (≤3). 401 for anonymous; 422 invalid.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/:number/comments",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 6,
    summary:
      "A page of an issue's or pull request's comments, oldest first, and with Accept: …html+json their bodies as body_html (≤3): rest listComments (≤6). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/issues/:number/comments",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{body}: a comment on an issue or pull request: rest createComment (≤3). 201 with Location; 401 for anonymous.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/issues/:number/reactions",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{content}: the caller's reaction to an issue: rest createReaction (≤3). 201; 422 for content GitHub doesn't name.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{content}: the caller's reaction to an issue comment: rest createReaction (≤3). 201; 422 for content GitHub doesn't name.",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/labels",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name, color?, description?}: a label, saved by the Repo object on the caller's seal: rest createLabel (≤2). 201 with Location.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?state, labels, assignee, creator, mentioned, milestone, since, sort, direction: a page of issues and pull requests; the logins it names read with the repository in one batch: rest listIssues (≤3). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/comments",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "A page of the repository's comments, numbered issues' then issue files', oldest first, `since` keeping those changed at or after it: rest listRepoComments (≤3). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/comments/:comment_id",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 6,
    summary:
      "A comment, a database one or an issue file's, and with Accept: …html+json its body as body_html (≤3): rest getComment (≤6).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/issues/comments/:comment_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{body}: a comment edited on the caller's seal (its author or triage): rest editComment (≤3).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/issues/comments/:comment_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204: a comment deleted on the caller's seal: rest deleteComment (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?content: a page of a comment's reactions: rest listReactions (≤3).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/issues/comments/:comment_id/reactions/:reaction_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204: the caller's reaction of the content the id names: rest deleteReaction (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/:number/reactions",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?content: a page of an issue's reactions: rest listReactions (≤3).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/issues/:number/reactions/:reaction_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "204: the caller's reaction of the content the id names: rest deleteReaction (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/:number/labels",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary: "An issue's labels: rest listIssueLabels (≤2).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/issues/:number/labels",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{labels} or a list: labels added (unknown names made), the issue's labels after: rest setIssueLabels (≤2).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/issues/:number/labels",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{labels} or a list: the issue's labels replaced, as after: rest setIssueLabels (≤2).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/issues/:number/labels",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "204: every label taken off: rest setIssueLabels (≤2).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/issues/:number/labels/:name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One label taken off, the issue's labels after: rest removeIssueLabel (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/:number/sub_issues",
    accepts: [raw],
    subrequests: CALLER_CALLS + 7,
    summary:
      "The issue's sub-issues in their order, as issues; those in other repositories read there as the caller and left out where they can't open them: rest listSubIssues (≤3, and one for each of at most 4 other repositories).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/issues/:number/sub_issues",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "{sub_issue_id, replace_parent?}: that issue (by its id, here or in another repository of this owner) made the last sub-issue, the parent after (201): rest addSubIssue (≤5). 422 for a pull request, an issue file, one that has a parent without replace_parent, a loop, past 100 sub-issues or 8 levels, a chain crossing repositories twice, or an issue elsewhere the caller can't read.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/issues/:number/sub_issue",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{sub_issue_id}: that sub-issue taken off, the parent after: rest removeSubIssue (≤3).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/issues/:number/sub_issues/priority",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{sub_issue_id, after_id | before_id}: a sub-issue moved among its siblings, the parent after: rest reprioritizeSubIssue (≤3).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by",
    accepts: [raw],
    subrequests: CALLER_CALLS + 7,
    summary:
      "The issues that block it, as issues, the latest linked first; those in other repositories after them on the first page, read there as the caller and left out where they can't open them: rest listDependencies (≤3, and one for each of at most 4 other repositories).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/:number/dependencies/blocking",
    accepts: [raw],
    subrequests: CALLER_CALLS + 7,
    summary:
      "The issues it blocks, as issues, the latest linked first; those in other repositories after them on the first page, read there as the caller and left out where they can't open them: rest listDependencies (≤3, and one for each of at most 4 other repositories).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "{issue_id}: that issue (by its id, here, in another repository of this owner, or in another owner's public one) blocks this one, this one after (201): rest addBlockedBy (≤5). 422 for a pull request, an issue file, the issue itself, the direct loop, past 50 each way, or an issue elsewhere the caller can't read or another owner's private one.",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/issues/:number/dependencies/blocked_by/:issue_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "That issue (by its id, here or elsewhere) no longer blocks this one, this one after: rest removeBlockedBy (≤3); one elsewhere is dropped at this end, which tells the blocker's. 404 if it doesn't block it.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/:number/parent",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "The issue's parent, as an issue, here or in another repository the caller can open; 404 for none: rest getParent (≤4).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/issues/:number/assignees",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{assignees}: added, the issue after (201): rest assignIssue (≤3).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/issues/:number/assignees",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary: "{assignees}: removed, the issue after: rest assignIssue (≤3).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/issues/import",
    accepts: [raw],
    // The directory's repository 1, the Repo's import 1, the issue's people named 1.
    subrequests: CALLER_CALLS + 3,
    summary:
      "{path, partial} (githost's): the issue file made a numbered issue by a repository admin, keeping its number (201; 200 when imported already): rest importIssue (≤3).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/issues/:number/lock",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{lock_reason?}: 204, the conversation locked: rest lockIssue (≤2).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/issues/:number/lock",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "204, the conversation unlocked: rest lockIssue (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/:number/events",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 8,
    summary:
      "A page of an issue's events, oldest first: rest listEvents (≤3, and ≤5 for links across repositories: a link's other issue is named only where the caller can open its repository, at most 4 such repositories a page, and null past them). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/issues/:number/timeline",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 8,
    summary:
      "A page of an issue's comments (commented) and events in time order: rest listTimeline (≤3, and ≤5 for links across repositories, as events). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/labels",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A page of the repository's labels, by name: rest listLabels (≤2). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/labels/:name",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 2,
    summary: "A label: rest getLabel (≤2).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/labels/:name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{new_name?, color?, description?}: an existing label edited (triage): rest editLabel (≤3).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/labels/:name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "204: a label deleted (triage): rest deleteLabel (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/milestones",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "?state: a page of milestones: rest listMilestones (≤3). Link rel=next.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/milestones/:number",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary: "A milestone: rest getMilestone (≤3).",
  },
  {
    aspect: "rest",
    method: "PATCH",
    path: "/api/v3/repos/:owner/:repo/milestones/:number",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{title?, state?, description?, due_on?}: a milestone edited (triage): rest editMilestone (≤3).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/milestones/:number",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "204: a milestone deleted (triage): rest deleteMilestone (≤2).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/assignees",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Who may be assigned: the owner's Tenant's people on it with triage or more, a page at a time (signed in, as its collaborator list): rest listCollaborators (≤3).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/assignees/:assignee",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "204 when the login may be assigned (triage or more), 404 otherwise; any reader may ask: api getAssignee, as getCollaborator (≤4).",
  },
  {
    aspect: "rest",
    method: "POST",
    path: "/api/v3/repos/:owner/:repo/milestones",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{title, state?, description?, due_on?}: a milestone: rest createMilestone (≤3). 201 with Location.",
  },
];

/**
 * Making people, organizations and agents (rest/principals-ops.ts): GitHub Enterprise's admin
 * routes for people and organizations, and ours for agents. auth decides who may.
 */
const PRINCIPAL_ROUTES: readonly Route[] = [
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/runners",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The owner's live runners: auth's GET /runners at the owner (1), the creators' names (1).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/user/runners",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{name, kind?, capacity?}: register a runner, its credential answered once: auth's POST /runners at the owner (1), which checks the body and who may, then its RunnerQueue constructed (1). 201.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/runners/:runner_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "One runner with what it last reported: auth's runner and its RunnerQueue's view together (2), the names (1).",
  },
  {
    aspect: "principals",
    method: "PATCH",
    path: "/api/v3/user/runners/:runner_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{capacity}: auth's PUT /runners/:id/capacity (1), then the RunnerQueue's (1), so the queue leases no more than this; the creator's name (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/user/runners/:runner_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Remove: auth revokes the credential (1), then the RunnerQueue is revoked (1), so it takes nothing more. 204.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/runners/:runner_id/allowed",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Who may start agents on a computer: auth's list (1), the names (1).",
  },
  ...(["PUT", "DELETE"] as const).map((method) => ({
    aspect: "principals",
    method,
    path: "/api/v3/user/runners/:runner_id/allowed/:login",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "Let a person or an agent (owner/name) start agents on a computer, or take them off its list: the account's id from the directory (1), auth's change (1), the names (1).",
  })),
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/runners",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The owner's live runners: auth's GET /runners at the owner (1), an org's id from the directory (1), the creators' names (1).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/orgs/:org/runners",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{name, kind?, capacity?}: register a runner, its credential answered once: auth's POST /runners at the owner (1), an org's id from the directory (1), which checks the body and who may, then its RunnerQueue constructed (1). 201.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/runners/:runner_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "One runner with what it last reported: auth's runner and its RunnerQueue's view together (2), the names (1).",
  },
  {
    aspect: "principals",
    method: "PATCH",
    path: "/api/v3/orgs/:org/runners/:runner_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{capacity}: auth's PUT /runners/:id/capacity (1), an org's id from the directory (1), then the RunnerQueue's (1), so the queue leases no more than this; the creator's name (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/orgs/:org/runners/:runner_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Remove: auth revokes the credential (1), an org's id from the directory (1), then the RunnerQueue is revoked (1), so it takes nothing more. 204.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/user/statuses",
    accepts: [raw],
    subrequests: CALLER_CALLS + 7,
    summary:
      "{text}: an agent says what it's on, in its own words, naming the issue in them (what an older client sends beside them, `issue` and `assuming`, is said in the text). The repositories it names as the agent reads them (1, only with an issue), its home Tenant's POST /statuses (1), then a copy for the issue's repository and for each other one it names (≤5, only with an issue). 201, with `readers` saying who can read it. 403 for a person, 422 for a repository it can't read.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/statuses",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "What an agent said it was on, newest first, Link-paged by `before`: the login (1), its home Tenant's GET /statuses (1), the names (1). The Tenant decides who reads: the agent, its chain, its owner or its organization's owners; others 404.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/timeline",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "What an agent said, was told and told others, and pushed, one list newest first ({events, next}; ?kinds=message,status,push&before=&per_page=, at most 100; ?with=<login> narrows to its messages with one account): the logins (1, 2 with `with`), its home Tenant's GET /timeline (1), the names (1), the pushes' repositories as the caller reads them (1, only with pushes). The Tenant decides who reads: the agent, its chain and its home's owners; the account in `with`, that conversation alone; others 404.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:login/timeline/agents",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "The timelines of the agents an account made at its home, together, newest first (at most 100 agents; ?kinds=&before=&per_page=): the login (1), the home Tenant's GET /timeline (1), the names (1), the pushes' repositories (1, only with pushes). For the account, whoever reads it, or the home's owners.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:login/statuses/agents",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "What the agents under an account said, newest first, Link-paged by `before`: an agent's, those it made; a person's or an organization's, every agent it owns. The login (1), the home Tenant's GET /statuses (1), the names (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:login/statuses/latest",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The same agents, whoever spoke last first, each with the newest thing it said or null, Link-paged by `after`: the login (1), the home Tenant's GET /statuses/latest (1), the names (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/statuses/newest",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 7,
    summary:
      "The newest thing an agent said that the caller may read, or null, for anyone, a stranger too, `private, no-store`: the login (1), its home Tenant's GET /statuses/newest on api's claim on the caller (1), which answers a reader of its statuses itself, and for anyone else names the repositories its newest 10 statuses named (at most 4), each with the newest status that named it, then asked as the caller for that status, by its own rules (≤4, at once), and that repository's name (≤1). The newest by its own time wins; one removed is null.",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/users/:agent/statuses/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Remove what an agent said: its words go, at its home and in every repository it named, and who removed it and when stay. The login (1), the home Tenant's DELETE /statuses/:id (1). The agent itself, its owner or its organization's owners. 204.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/agent-statuses",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 3,
    summary:
      "What agents said about issues here, newest first, Link-paged by `before`: ?issue= (a number, or an issue file's path), ?newest=true (each agent's newest), or all. The repository (1), its GET /statuses (issues:read) (1), the names (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/agents/now",
    accepts: [raw, anonymous],
    subrequests: CALLER_CALLS + 5,
    summary:
      "What a repository's agents are doing: the newest each said about it in the last day, whoever spoke last first, for its Agents page; 404 while the caller may not open it. ?page=, ?per_page= (30, at most 100), of at most 100 agents. Signed out, charged to the address's own limit for this (NowLimiter) and answered from a shared copy up to 5 seconds old: whether it's public (RepoService's beacon, cached) (1), the copy (1), and on a miss the Repo's GET /agents/now (1), the names (1) and keeping it (1). Signed in, the repository (1), the same read (1) and the names (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/agent-statuses/:agent/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Remove one as someone who may delete comments here (triage), or as the agent: the repository (1), the agent (1), the repository's DELETE /statuses/:homeId/:statusId (1). 204.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/runners/:runner_id/allowed",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "Who may start agents on a computer: auth's list (1), an org's id from the directory (1), the names (1).",
  },
  ...(["PUT", "DELETE"] as const).map((method) => ({
    aspect: "principals",
    method,
    path: "/api/v3/orgs/:org/runners/:runner_id/allowed/:login",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "Let a person or an agent (owner/name) start agents on a computer, or take them off its list: the account's id from the directory (1), an org's id (1), auth's change (1), the names (1).",
  })),
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/codespaces/secrets",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {total_count, secrets}: names, dates, visibility and githost's `where`, never a value (the person itself, on a full credential): auth's POST /codespaces/claim, which decides (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/codespaces/secrets/public-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {key_id, key}: this level's libsodium key, as gh secret set --app codespaces seals to: auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/codespaces/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One secret, never its value: auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/user/codespaces/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{encrypted_value, key_id} or {value}, selected_repository_ids, githost's `held_back` (or `where`), `agents` and selected_agent_ids: kept sealed to the engine. A new one starts as access.md §5 says (lib's newSecretDefaults: the model login for all agents, held back; anything else for none until chosen). 201 new, 204 changed; CLAUDE_CODE_OAUTH_TOKEN and REMOTE_CONTROL_CREDENTIALS_JSON only from a site administrator: auth's claim (1), the repositories and agents checked in one directory batch (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/user/codespaces/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "Forget it. 204: auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/codespaces/secrets/:secret_name/repositories",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "GitHub's {total_count, repositories} it's selected for: auth's claim (1), the keys object (1), the directory's repositories (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/user/codespaces/secrets/:secret_name/repositories",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{selected_repository_ids}: exactly these. 204: auth's claim (1), the directory (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/user/codespaces/secrets/:secret_name/repositories/:repository_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Add one. 204: auth's claim (1), the directory (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/user/codespaces/secrets/:secret_name/repositories/:repository_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "Remove one. 204: auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/codespaces/secrets/:secret_name/agents",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "githost's {total_count, agents: [{id, login}]}: which of the person's agents use it, as GitHub's selected repositories: auth's claim (1), the keys object (1), the directory's agents (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/user/codespaces/secrets/:secret_name/agents",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{selected_agent_ids}: exactly these, and the secret for those selected. 204: auth's claim (1), the directory (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/user/codespaces/secrets/:secret_name/agents/:agent_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Add one agent. 204: auth's claim (1), the directory (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/user/codespaces/secrets/:secret_name/agents/:agent_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary: "Remove one agent. 204: auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/codespaces/secrets",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "GitHub's {total_count, secrets}: names, dates, visibility and githost's `where`, never a value (an org owner, on a full credential): the org's id from the directory (1), auth's POST /codespaces/claim, which decides (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/codespaces/secrets/public-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "GitHub's {key_id, key}: this level's libsodium key, as gh secret set --app codespaces seals to: the org's id from the directory (1), auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/codespaces/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "One secret, never its value: the org's id from the directory (1), auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/orgs/:org/codespaces/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{encrypted_value, key_id} or {value}, visibility, selected_repository_ids, githost's `held_back`: kept sealed to the engine. A new ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN starts held back to Anthropic's API (lib's newSecretDefaults). 201 new, 204 changed; CLAUDE_CODE_OAUTH_TOKEN and REMOTE_CONTROL_CREDENTIALS_JSON only from a site administrator: the org's id from the directory (1), auth's claim (1), the repositories checked in the directory (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/orgs/:org/codespaces/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Forget it. 204: the org's id from the directory (1), auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/codespaces/secrets/:secret_name/repositories",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "GitHub's {total_count, repositories} it's selected for: the org's id from the directory (1), auth's claim (1), the keys object (1), the directory's repositories (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/orgs/:org/codespaces/secrets/:secret_name/repositories",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{selected_repository_ids}: exactly these. 204: the org's id from the directory (1), auth's claim (1), the directory (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/orgs/:org/codespaces/secrets/:secret_name/repositories/:repository_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "Add one. 204: the org's id from the directory (1), auth's claim (1), the directory (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/orgs/:org/codespaces/secrets/:secret_name/repositories/:repository_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Remove one. 204: the org's id from the directory (1), auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/actions/secrets",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "An organization's Actions secrets, which its repositories' jobs get (as its Codespaces secrets' route, in a keys object of their own, `o<id>`): GitHub's {total_count, secrets}: names, dates, visibility, never a value (an org owner, on a full credential): the org's id from the directory (1), auth's POST /codespaces/claim, which decides (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/actions/secrets/public-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "An organization's Actions secrets, which its repositories' jobs get (as its Codespaces secrets' route, in a keys object of their own, `o<id>`): GitHub's {key_id, key}: this level's libsodium key, as gh secret set --org seals to: the org's id from the directory (1), auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/actions/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "An organization's Actions secrets, which its repositories' jobs get (as its Codespaces secrets' route, in a keys object of their own, `o<id>`): One secret, never its value: the org's id from the directory (1), auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/orgs/:org/actions/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "An organization's Actions secrets, which its repositories' jobs get (as its Codespaces secrets' route, in a keys object of their own, `o<id>`): {encrypted_value, key_id} or {value}, visibility, selected_repository_ids: kept sealed under DATA_KEYS, which the repository's CI opens for a job. 201 new, 204 changed; 422 for held_back (a job reads the value) and for a Claude subscription's names: the org's id from the directory (1), auth's claim (1), the repositories checked in the directory (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/orgs/:org/actions/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "An organization's Actions secrets, which its repositories' jobs get (as its Codespaces secrets' route, in a keys object of their own, `o<id>`): Forget it. 204: the org's id from the directory (1), auth's claim (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/actions/secrets/:secret_name/repositories",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "An organization's Actions secrets, which its repositories' jobs get (as its Codespaces secrets' route, in a keys object of their own, `o<id>`): GitHub's {total_count, repositories} it's selected for: the org's id from the directory (1), auth's claim (1), the keys object (1), the directory's repositories (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/orgs/:org/actions/secrets/:secret_name/repositories",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "An organization's Actions secrets, which its repositories' jobs get (as its Codespaces secrets' route, in a keys object of their own, `o<id>`): {selected_repository_ids}: exactly these. 204: the org's id from the directory (1), auth's claim (1), the directory (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/orgs/:org/actions/secrets/:secret_name/repositories/:repository_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "An organization's Actions secrets, which its repositories' jobs get (as its Codespaces secrets' route, in a keys object of their own, `o<id>`): Add one. 204: the org's id from the directory (1), auth's claim (1), the directory (1), the keys object (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/orgs/:org/actions/secrets/:secret_name/repositories/:repository_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "An organization's Actions secrets, which its repositories' jobs get (as its Codespaces secrets' route, in a keys object of their own, `o<id>`): Remove one. 204: the org's id from the directory (1), auth's claim (1), the keys object (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/codespaces/secrets",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {total_count, secrets}: names, dates and githost's `where`, never a value (secrets:write): directory repoByName (1), the Repo, which decides (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/codespaces/secrets/public-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "GitHub's {key_id, key}: the repository's Codespaces libsodium key: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/repos/:owner/:repo/codespaces/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "One secret, never its value (secrets:write): directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "PUT",
    path: "/api/v3/repos/:owner/:repo/codespaces/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{encrypted_value, key_id} or {value}, githost's `held_back`: kept sealed to the engine (codespaces-secrets:admin, a person who chose to). A new ANTHROPIC_API_KEY starts held back to Anthropic's API (lib's newSecretDefaults). 201 new, 204 changed; 422 for CLAUDE_CODE_OAUTH_TOKEN and REMOTE_CONTROL_CREDENTIALS_JSON, an account's only: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "rest",
    method: "DELETE",
    path: "/api/v3/repos/:owner/:repo/codespaces/secrets/:secret_name",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Forget it (codespaces-secrets:admin, a person who chose to). 204: directory repoByName (1), the Repo (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/claude-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Whether the person's agents have a Claude key to run on in githost's containers, who gave it and when, never the key: auth's GET /claude-key (1), the giver's name (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/user/claude-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{key}: give it, or replace the one there. auth's PUT /claude-key (1), which checks who may and seals it, the giver's name (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/user/claude-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "Forget it: those agents' next call to Claude is refused. auth's DELETE /claude-key (1). 204.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/orgs/:org/claude-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Whether the organization's agents have a Claude key to run on in githost's containers, who gave it and when, never the key: auth's GET /claude-key (1), the org's id from the directory (1), the giver's name (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/orgs/:org/claude-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{key}: give it, or replace the one there. auth's PUT /claude-key (1), which checks who may and seals it, the org's id from the directory (1), the giver's name (1).",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/orgs/:org/claude-key",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Forget it: those agents' next call to Claude is refused. auth's DELETE /claude-key (1), the org's id from the directory (1). 204.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/sessions",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "An agent's state and sessions, newest first, Link-paged by `before`: the agent by login (1), auth's GET /session/list at its Account on the caller's seal (1), the people's names (1). auth decides who may read (its person, its chain, an administrator, the agent itself).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/sessions",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{runner?, goal?, message?, role?, program?, repos?, fresh?, model?, effort?}: start it, resuming its stopped session unless fresh: the agent by login (1), auth's POST /session (1), which decides who may and records it, its guide read and its runner's job queued from the agent's queue, the names (1). 202 with `pending`; 200 for the same start asked again while its session is live.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/sessions/:session_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "One of the agent's sessions, as the list shows it: the agent by login (1), auth's GET /session/:id at its Account on the caller's seal (1), the people's names (1). auth decides who may read, as for the list. 404 for one it hasn't.",
  },
  {
    aspect: "principals",
    method: "PATCH",
    path: "/api/v3/users/:agent/sessions/:session_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{goal, message?} or {role, program?}: the live session's goal or role set anew: the agent (1), its live session, which must be this one (1), auth's PUT /session/goal or /session/role (1), the names (1).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/sessions/:session_id/renew",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{goal?, message?, role?, program?, model?, effort?}: a fresh session in the same folder on the same runner, replacing the live one: the agent (1), its live session (1), auth's POST /session with fresh (1), the names (1). 201.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/sessions/:session_id/cancel",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Cancel the live session, as GitHub cancels a run, keeping its work, and only that: the agent isn't suspended and stays reachable (the agent 1, its live session 1, auth's DELETE /session 1). 202.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/sessions/:session_id/wake",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Wake the asleep session now: the agent (1), its live session (1), auth's POST /session/wake (1). 202.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/sessions/:session_id/transcript",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "?offset=N[&limit=B]: a page of the session's transcript, Link to the next: the agent (1), auth's GET /transcripts/:session (1), which bounds the page.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/sessions/:session_id/transcript.jsonl",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The session's whole transcript as a download, byte for byte, streamed from one R2 object: the agent (1), auth's GET /transcripts/:session/whole (1), which assembles it on its queue first (202 with Retry-After until then).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/sessions/:session_id/usage",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{turns}: the agent's own report of what its harness used: the agent (1), auth's POST /session/usage (1), which admits only the agent itself, with a session token only that session's.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/user/sessions/:session_id/web-session",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{next?}: a one-time URL (60 s) that signs the caller's container browser in as the agent, for pages only (docs/api/runners.md): auth's POST /browser/code at its own Account (1), which admits only the agent on that session's token while the session runs. 201 {url, expires_at}.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/user/web-session",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{next?}: a one-time URL (60 s) that signs a browser in as the caller: a person with their own full personal token alone, or an agent with its own token (fine-grained too, whose limits the browser keeps): auth's POST /browser/code at their Account (1), which refuses any other credential. The web session ends no later than the token. 201 {url, expires_at}.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/user/sessions/:session_id/usage",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{turns}: the caller's own usage report, auth's POST /session/usage at its own Account (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/tokens",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The caller's fine-grained tokens, never the secrets: auth's GET /tokens at its own Account on its seal (1), which refuses a fine-grained or session credential, and the repositories' and organizations' names from the directory (2). x-githost-truncated when ended ones were cut.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/user/tokens",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{name, permissions, repositories, organization?, refs?, paths?, expires_at?}: mint one, its text answered once, from a session the person signed in to (403 for a token): the repositories as the caller reads them (repo's readable, 1), the organization by login (1), then auth's POST /tokens (1), which checks the rest. 201.",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/user/tokens/:token_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "Revoke one: auth's DELETE /tokens/:id (1); the next request's verify sees it. 204.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/tokens/:token_id/agents",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The agents one of the caller's tokens made, issued a token for or changed the grant of, revoked or not, by id (?after=&limit=, ≤100 a page): auth's GET /tokens/:id/agents (1), which takes a full credential, and their names (1). 200 {agents: [{login, id, at}], next}.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/user/tokens/:token_id/runners",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The runners one of the caller's tokens registered, for them or an organization, revoked token or not, by id (?after=&limit=, ≤100 a page): auth's GET /tokens/:id/runners (1), which takes a full credential, and their owners' names (1). 200 {runners: [{id, name, owner, at}], next}.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:login/tokens",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "Another account's tokens (an agent's by its owner, chain or org owner; auth decides): the account by login (1), auth's GET /tokens (1), the repositories' and organizations' names (2).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:login/tokens",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "Mint one for another account (an agent's by its owner, chain or org owner; auth decides): the account by login (1), the repositories as the caller reads them (1), the organization (1), auth's POST /tokens (1). 201.",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/users/:login/tokens/:token_id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Revoke another account's token: the account by login (1), auth's DELETE /tokens/:id (1). 204.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/retire",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{reason?}: end an agent for good: the agent by owner/name in the directory, retired too (1), then auth's POST /retire at its Account (1), which decides who may, answers a repeat as the first, and hands what it held up in its own saga. 202.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/reassign",
    accepts: [raw],
    subrequests: CALLER_CALLS + 5,
    summary:
      "{to}: hand one of your agents to another of yours: each by its owner (2) and its key (2), auth's POST /tree/children/:id/reassign at the caller's Account (1), which decides who may and moves it in its own saga. 202.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/model",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "The model and effort chosen for the agent's next session, null where nobody chose: the agent by login (1), auth's GET /session/model (1), which decides who may read.",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/users/:agent/model",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Choose the model and effort the agent's next session starts on, {model?, effort?}, null choosing none: the agent by login (1), auth's PUT /session/model (1), which decides who may. Starts nothing.",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/users/:agent/suspended",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Suspend the agent (pages say Stop), as GitHub suspends a user, with a session or without one, {reason?}: the agent by login (1), auth's PUT /stop (1), which decides who may. Until it's unsuspended it reads and saves its work, and nothing else, and isn't started. 202, with the suspension and the session it's ending.",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/users/:agent/suspended",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Unsuspend the agent (pages say Start it again), starting no session: the agent by login (1), auth's DELETE /stop (1), which lets only whoever outranks the suspender. 204.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/remove",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Remove a folder from the agent's home {path}: the agent by login (1), auth's POST /remove (1), which decides who may (whoever may stop it, never the agent) and queues the job on its runner. 202, with the job.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/adopt",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "Adopt an agent: the caller becomes its creator, heading its chain: its owner by login (1), the agent at its owner (1), auth's PUT /creator at its Account (1), which decides who may, the creator's and chain's names (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/budget",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The agent's budget with a page of its ledger, Link-paged by `before`: the agent by login (1), auth's GET /budget (1), which decides who may read, the ledger's people (1).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/budget",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{amount_usd}: fund the agent: the agent by login (1), auth's POST /budget/fund (1), which decides who may (an agent out of the budget it spends from; never the agent itself).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/users/:agent/budget",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{budget_usd, was_usd}: set the agent's budget to a number, from the one the caller saw (409 with it as it stands when that changed): the agent by login (1), auth's PUT /budget (1), which decides who may; or, an agent raising one it made, auth's PUT /budget/children/:id (1).",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/usage",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "What the agent used and spent by day, the last `days` (30 when none is asked, at most 92): the agent by login (1), auth's GET /usage/days (1), which decides who may read.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/goal",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "The agent's goal, the last call on one, and whether the caller may call it: the agent by login (1), auth's GET /goal (1), which decides who may read, the people's names (1).",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/users/:agent/goal",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{sentence, body?, issue?}: set the agent's goal, whether or not it has a session: the agent by login (1), auth's PUT /goal (1), the names (1). auth decides who may: whoever may start it, never the agent.",
  },
  {
    aspect: "principals",
    method: "DELETE",
    path: "/api/v3/users/:agent/goal",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "Clear the agent's goal: the agent by login (1), auth's PUT /goal (1). 204.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/goal/history",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Who set, claimed and called the agent's goals, newest first, ?before=&per_page= (30, at most 100; the next page is the Link's): the agent by login (1), auth's GET /goal/history (1), the names (1).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/goal/claim",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{evidence?, version?}: the agent itself says its goal is done, and whoever set it hears so: the agent by login (1), auth's POST /goal/claim (1), the names (1).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:agent/goal/calls",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{verdict: done | not_yet, reason, version?}: whoever set the goal, or someone above them, calls it: the agent by login (1), auth's POST /goal/calls (1), the names (1). 201.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:agent/usage/goals",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "What the agent spent on each goal its sessions were set on, the top `per_page` (10, at most 50), the rest summed, and what it spent with no goal (not said): the agent by login (1), auth's GET /usage/goals (1), which decides who may read.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/users/:login/messages",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{text}: a message to anyone (a person or an agent, or your own login, as a handover), 1 to 16,384 bytes: the recipient by login (1), the Inbox's POST /messages at the recipient on the caller's seal (1), which decides who may. A retired agent's goes to who stands in for it, and the answer names them. 201.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/users/:login/messages/:id",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "A message you sent, or one sent to you: {id, to, sent_at, read_at}, read_at null until it's read (an agent's session took it in, or a person read it): the recipient by login (1), its Inbox's GET /messages/:id on the caller's seal (1), which answers only the sender and the recipient; anyone else, and a message that isn't there, 404.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/admin/users",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{login, name?}: a person, for a site administrator: auth's POST /service/accounts with S(api, create) on the caller's seal (1). 201.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/admin/users/:username/authorizations",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{scopes?, note?}: the caller's own full-access token, made at their Account object on their web session's own text (the bearer): the directory (1), Account POST /tokens/full (1). 201 with the token, once, and when it ends; 403 for any token as the bearer or for someone else, 404 for no such login, 422 for an organization or an agent.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/admin/organizations",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{login, profile_name?, admin?}: an organization whose first owner is the caller: auth's POST /service/accounts (1). 201; 422 for an admin who isn't the caller.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/user/agents",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "{name, display_name?, grant?}: an agent of the caller's, or, asked by an agent, one of its owner's that it makes (its grant: anything its owner allows, within what a person chose for the maker, if anything; left out, the maker's own; its budget_usd out of its own): the grant's repositories as the caller reads them (1), the owner's Account POST /agents (1), the chain's names (1). Its token is answered once. Any other field is 422. 201.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/orgs/:org/agents",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{name, display_name?, grant?}: an agent of the organization's, by an owner's full credential or their token with agents: write for it (then grant is required, inside the token): the org by login (1), the grant's repositories as the caller reads them (1), its Account POST /agents on the caller's seal (1), the chain's names (1). 403 for an agent, which makes its own on /user/agents. Any other field is 422. 201.",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/orgs/:org/agents/placeholders",
    accepts: [raw],
    subrequests: CALLER_CALLS + 2,
    summary:
      "{name, created_at?}: a placeholder agent of the organization for an identity from before githost (an import's author), made already retired, with no token, session, grant or budget: the org by login (1), its Account's POST /agents/placeholders on the caller's seal (1), which decides who may (an owner, or an org agent with agents: write). 201 made, 200 there already; 409 names a real agent of that name, live or retired; a reserved name 422. Any other field is 422.",
  },
  {
    aspect: "rest",
    method: "GET",
    path: "/api/v3/orgs/:org/agents",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "The org's agents by name, each with repos_count, pushed_at and last_active_at, Link-paged; members only (the org's Account decides: others 404), anonymous 401, acceptance 404: rest listOrgAgents (≤3: the org from the directory, its Account's GET /agents on the caller's seal, its Tenant's agent stats). With ?sort=tree|changed|status|incident (below=, creator=, ready_for_you=true, cause=&about=), the listing rows as GET /user/agents answers them: rest listOrgListing (≤4: the org, then the listing's 3).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/agents/:owner/:name/revoke",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Revoke an agent (and the agents it made): the owner by login (1), the agent on its owner (1), its POST /revoke (1).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/agents/:owner/:name/restore",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "Restore a revoked agent with a new token, answered once: the owner (1), the agent (1), its POST /restore (1).",
  },
  {
    aspect: "principals",
    method: "POST",
    path: "/api/v3/agents/:owner/:name/token",
    accepts: [raw],
    subrequests: CALLER_CALLS + 3,
    summary:
      "One new token, answered once, in place of every one the agent had; the agents it made, its roles and grant stay. Its owner's full credential, or their token with agents: write for the org: the owner (1), the agent (1), its POST /tokens/replace (1). 201; 409 for a revoked or retired agent.",
  },
  {
    aspect: "principals",
    method: "GET",
    path: "/api/v3/agents/:owner/:name/grant",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "What an agent may do at most, and its version: the owner by login (1), the agent on its owner (1), its GET /grant (1), which decides who sees it (itself, its owner or an owner of its organization, its chain, an administrator), and its repositories as the caller reads them (1), the rest counted in unlisted_repositories.",
  },
  {
    aspect: "principals",
    method: "PUT",
    path: "/api/v3/agents/:owner/:name/grant",
    accepts: [raw],
    subrequests: CALLER_CALLS + 4,
    summary:
      "{version, grant: {permissions, repositories, refs?, paths?, expires_at?} | null}: set it, wider or narrower: its owner's full credential, or their token with agents: write for the org: the owner (1), the agent (1), the repositories as the caller reads them (1), its PUT /grant (1). 409 once the version has changed, or for a retired agent.",
  },
];

/** A running job's calls home (runner/runner-ops.ts) and a registered runner's (runner-protocol.ts). */
const RUNNER_ROUTES: readonly Route[] = [
  {
    aspect: "runner",
    method: "GET",
    path: "/api/runner/keys",
    accepts: [service(["engine"], "key")],
    subrequests: 2 + SESSION_REPOS,
    summary:
      "The keys an agent may use now, for its container's stand-ins: {keys: [{key, name, shape, hosts}], more}. Of ?repo=<id> (a CI job's), from the repository's keys object (1; its own 1); with no repo (a session's), across where it was given one: the directory for its home (1), its home (1), and at most 8 repositories' keys objects (1 each), at most 32 keys. Never a value.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/keys/use",
    accepts: [
      service(["engine"], "key"),
      service(["engine"], "job-key"),
      service(["engine"], "mirror-key"),
    ],
    subrequests: 1,
    summary:
      "May each of the requests an agent's container is about to make carry its saved key now: {uses: [{key, host, method, path, headers}]}, at most 32 and all of one repository's keys, to its keys object (1; its own 1). {answers: [{may: true, box, where} or {may: false, message}]}, in order. A CI job's container asks on the engine's job-key claim, with {job, uses}; a repository's mirror on its mirror-key claim, with {mirror: repoId, uses}.",
  },
  // A running job's, for that job alone on its report claims: api opens them itself, at no call, and
  // goes to repo. No caller step: the claims are the engine's, not a credential. What decides which
  // jobs run has no route here.
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ci/jobs/:repoId/:jobId",
    accepts: [report],
    subrequests: 1,
    summary:
      "A job's report, {status, conclusion?, startedAt?, completedAt?, steps?} (milliseconds), at the Repo (1): {cancel}, whether to stop.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ci/jobs/:repoId/:jobId/log",
    accepts: [report],
    subrequests: 1,
    summary:
      "A job's log, raw bytes with their Content-Length (411 without), streamed on to RepoService's POST /ci/:repoId/running/:jobId/log (1), which stores it through the engine and answers the job, its log stored. 413 past the engine's cap, 403 another job's.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ci/jobs/:repoId/:jobId/log/parts/:seq",
    accepts: [report],
    subrequests: 1,
    summary:
      "Live part `seq` (0, 1, …) of a running job's log, raw bytes with their Content-Length (411 without), streamed on to RepoService's POST /ci/:repoId/running/:jobId/log/parts/:seq (1), which counts it at the Repo and stores it through the engine (its own 2). 204; 413 past a MiB, 409 once the whole log is stored, 422 past 1000 parts. githost's runner sends a part about every second while the job runs.",
  },
  {
    aspect: "runner",
    method: "PUT",
    path: "/api/runner/ci/jobs/:repoId/:jobId/summary",
    accepts: [report],
    subrequests: 1,
    summary:
      "A job's step summary, markdown with its Content-Length (411 without; past 1 MiB 413, before any call), streamed on to RepoService (1), which notes it at the Repo (the job of its run's current attempt) and puts it to R2 (its own 2). 201.",
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/api/runner/ci/jobs/:repoId/:jobId/runs/:runId/artifacts",
    accepts: [report],
    subrequests: 1,
    summary:
      "download-artifact's list: the job's own run's artifacts (403 for another run), per name the newest ready one of any attempt, newest first, from RepoService (1; its own 1). {artifacts: [{id, name, size, digest}]}.",
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/api/runner/ci/jobs/:repoId/:jobId/artifacts/:artifactId/zip",
    accepts: [report],
    subrequests: 1,
    summary:
      "download-artifact's ZIP of an artifact of the job's own run (403 for another run's, 410 once expired), streamed from RepoService (1), which gets it from R2 in one call (its own 2), at most 4 GiB less a part.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ci/jobs/:repoId/:jobId/artifacts",
    accepts: [report],
    subrequests: 1,
    summary:
      "Start an artifact upload for the job: {name, size, digest?, retentionDays?, overwrite?}, passed on to RepoService (1), which reserves it at the Repo with every check (name, size 1..4 GiB less a part, retention, the owner's storage plan 403, 500 a run 409, a name's clash 409) and starts R2's multipart upload (its own 3). 201 {artifactId, uploadId, partSize, url, expiresAt}.",
  },
  {
    aspect: "runner",
    method: "PUT",
    path: "/api/runner/ci/jobs/:repoId/:jobId/artifacts/:artifactId/parts/:n",
    accepts: [report],
    subrequests: 1,
    summary:
      "One part of an artifact's upload (x-githost-upload-id; Content-Length, else 411; past 64 MiB 413, before any call), streamed on to RepoService (1), which checks the upload at the Repo and puts the part to R2 (its own 2). {partNumber, etag}.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ci/jobs/:repoId/:jobId/artifacts/:artifactId/complete",
    accepts: [report],
    subrequests: 1,
    summary:
      "Complete an artifact's upload: {uploadId, parts}, passed on to RepoService (1), which completes R2's upload and readies the artifact at the size R2 stored (its own 3; 400 for another size than declared). {id, size}.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ci/jobs/:repoId/:jobId/artifacts/:artifactId/abort",
    accepts: [report],
    subrequests: 1,
    summary:
      "Abandon an artifact's upload: {uploadId}, passed on to RepoService (1), which aborts R2's upload and fails the artifact (its own 3). 204.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ci/jobs/:repoId/:jobId/caches/lookup",
    accepts: [report],
    subrequests: 1,
    summary:
      "The entry a job would restore ({keys, version}: the key, then each restore key as a prefix), passed on to RepoService's lookup (1).",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ci/jobs/:repoId/:jobId/caches",
    accepts: [report],
    subrequests: 1,
    summary:
      "Reserve a cache entry ({key, version, size}), passed on to RepoService (1), which reserves it at the Repo against the plan, evicting oldest-first past the cap, and starts its multipart upload. 201 {cacheId, scope, uploadId, partSize}.",
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/api/runner/ci/jobs/:repoId/:jobId/caches/:cacheId",
    accepts: [report],
    subrequests: 1,
    summary: "A ready entry's bytes, streamed from RepoService (1).",
  },
  {
    aspect: "runner",
    method: "PUT",
    path: "/api/runner/ci/jobs/:repoId/:jobId/caches/:cacheId/parts/:n",
    accepts: [report],
    subrequests: 1,
    summary:
      "Part n of an entry's upload (x-githost-upload-id, Content-Length at most 64 MiB), streamed on to RepoService (1). {partNumber, etag}.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ci/jobs/:repoId/:jobId/caches/:cacheId/complete",
    accepts: [report],
    subrequests: 1,
    summary:
      "Complete an entry's upload ({uploadId, parts}), passed on to RepoService (1).",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ci/jobs/:repoId/:jobId/caches/:cacheId/abort",
    accepts: [report],
    subrequests: 1,
    summary:
      "Abandon an entry's upload ({uploadId}), passed on to RepoService (1). 204.",
  },
  // The runner protocol (runner/runner-protocol.ts), on a registered runner's credential, or on the
  // engine's claim for an agent's container: auth's POST /runner/verify or /runner/container at its
  // owner (1) turns it into the runner's seal, or a refusal charges the address (the limiter, 1) and
  // answers 401 or 429 with nothing more.
  {
    aspect: "runner",
    method: "GET",
    path: "/api/runner",
    accepts: [raw],
    subrequests: 4,
    summary:
      "The runner as githost has it: verify (1), its RunnerQueue's view (1), its owner's and agents' names from the directory (1), and for a container since when its agent shouldn't run, from the agent's Account (1).",
  },
  {
    aspect: "runner",
    method: "DELETE",
    path: "/api/runner",
    accepts: [raw],
    subrequests: 3,
    summary:
      "The computer removes itself (githostd's `leave`), on its credential alone: verify (1), auth's POST /runner/leave at its owner (1), which finds the runner by the credential and revokes it, recorded as removed by itself, then its RunnerQueue's revoke (1) on its seal, as the owner's removal does. 204, and the credential is the one 401 after. A refusal at either auth call charges the limiter (1) instead of what follows. 404 for a container.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/claude",
    accepts: [raw],
    subrequests: 2,
    summary:
      "The engine asking whether a container's agent may call Claude now, on its claim for that container alone, naming the call if it's a message ({call}; none to start a container): auth's POST /claude/spend at the owner (1), then the owner's own codespace secret, CLAUDE_CODE_OAUTH_TOKEN else ANTHROPIC_API_KEY, from the owner's keys object (1), for the agent auth's answer names; one that's kept but not for this agent is a refusal. Answers the credential's box sealed to the engine and its name, and whose budget lets the call go (budgetId), or why not. Until cs-2b the old Claude key is the fallback. A claim that doesn't verify stops at auth and charges the limiter (1) instead of the keys object.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/secrets",
    accepts: [raw],
    subrequests: 6,
    summary:
      "The codespace secrets an agent's container start gets, on the engine's claim for that container alone (codespace-secrets.md): auth's POST /runner/start-secrets at the owner (1; the agent, the person it answers to, its goal's repository, Remote Control), the directory for that repository (1), the repository's Repo (1; it counts only if the agent may write it as it stands), and the keys objects of the person, of the repository's organization and of the repository (1 each), the nearer level's name winning. {secrets: [{name, level, scope, box | null, standIn | null}], more}. A badly signed claim charges the limiter instead of the keys objects.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/secrets/use",
    accepts: [raw],
    subrequests: 4,
    summary:
      "The key door's ask for one use of a held-back codespace secret, {secret: <scope>:<NAME>}, on the engine's claim for that container alone (MECHANISMS.md §9): the start's levels as /api/runner/secrets resolves them (auth 1, the directory 1, the repository's Repo 1), then that one level's keys object (1, ≤ 3 R, 0 W). {may: true, box, place} while it still applies to this start and is held back; else {may: false, message}. The engine caches an answer for 10 s.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ran",
    accepts: [raw],
    subrequests: 2,
    summary:
      "The engine's word of a running container's minutes so far, on its claim for that container alone: verify (1), then its RunnerQueue's POST /ran (1), which charges its owner's minutes.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/claude-login",
    accepts: [raw],
    subrequests: 3,
    summary:
      "The person's Remote Control login (their REMOTE_CONTROL_CREDENTIALS_JSON, sealed to the engine) for a container start that hasn't had it, and the lease, on the engine's claim for that container alone: auth's standing at the owner (1), then the person's keys object (1). {kind: given, box, generation, until, personId}, held {until}, refused, or carry (the old store's login is to be moved first). Or the limiter (1) for a claim that doesn't verify.",
  },
  {
    aspect: "runner",
    method: "PUT",
    path: "/api/runner/claude-login",
    accepts: [raw],
    subrequests: 3,
    summary:
      "A refreshed pair, sealed by the engine to the person's secret, from the lease's holder ({boot, generation, box, expiresAt}): written back into REMOTE_CONTROL_CREDENTIALS_JSON if later, keeping its version. auth's standing (1), then the person's keys object (1): held {until, kept}, reseeded {box, generation}, lost, gone, refused or carry. Or the limiter (1).",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/claude-login/lease",
    accepts: [raw],
    subrequests: 3,
    summary:
      "The login's holder, still there ({boot, generation}): its lease renewed. auth's standing (1), then the person's keys object (1): held, reseeded (its person set it anew: the new login, once), lost, gone, refused (the lease let go) or carry. Or the limiter (1).",
  },
  {
    aspect: "runner",
    method: "DELETE",
    path: "/api/runner/claude-login/lease",
    accepts: [raw],
    subrequests: 3,
    summary:
      "The login's holder lets its lease go ({boot}): auth's standing (1), then the person's keys object (1). Or the limiter (1).",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/claude-login/carry",
    accepts: [raw],
    subrequests: 2,
    summary:
      "The one-time carry, step one ({boot}): the login auth's old store holds, sealed under the Claude ring, for the engine to re-seal into the person's secret, with whose it is (personId). Only while that person is a site administrator: auth's standing with carry (1). Or the limiter (1).",
  },
  {
    aspect: "runner",
    method: "PUT",
    path: "/api/runner/claude-login/carry",
    accepts: [raw],
    subrequests: 3,
    summary:
      "The one-time carry, step two ({boot, box}): the re-sealed login kept as the person's REMOTE_CONTROL_CREDENTIALS_JSON only when they keep none, at its old generation, with its lease when the caller's start holds it; then the old row forgotten. auth's standing with carry (1), the keys object's carry (1), auth's DELETE /claude-login/old (1). A refused claim stops at the first, with the limiter (1).",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/claude/used",
    accepts: [raw],
    subrequests: 2,
    summary:
      "The engine's count of what one call of a container's agent to Claude used, read from Claude's answer, with the budget that let it go, on its claim for that container alone: auth's POST /usage/claude at the agent (1), its spend (or the limiter, 1, for a claim that doesn't verify).",
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/api/runner/channel",
    accepts: [raw],
    subrequests: 2,
    summary:
      "A computer's own socket (MECHANISMS.md §8): verify (1), then the upgrade passed through to its queue's GET /socket (1), a Hibernatable WebSocket its jobs are pushed down. Nothing per job, nothing while idle; its close or silence is how githost sees it gone. 426 without Upgrade, 409 for a container.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/jobs/take",
    accepts: [raw],
    subrequests: 7,
    summary:
      "The next job, leased, or null after waiting up to `wait` s (≤ 50): verify (1), a take (1); when none and it waits, the queue's channel (1) and a take each time it says one is ready, 4 at most (TAKE_RETRIES).",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/jobs/:id/ack",
    accepts: [raw],
    subrequests: 2,
    summary:
      "A job's answer, checked and bounded as main's: verify (1), the queue's ack (1). 404 unless the job is this runner's.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/sessions/:id/state",
    accepts: [raw],
    subrequests: 2,
    summary:
      "A session on this runner went to sleep or runs again: verify (1), the queue's state (1).",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/report",
    accepts: [raw],
    subrequests: 2,
    summary:
      "The runner's reconcile, 413 past 200 sessions or 500 folders before any call: verify (1), the queue's report (1).",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/ended",
    accepts: [raw],
    subrequests: 2,
    summary:
      "An agent's container is gone, on the engine's claim alone (404 for a runner's credential): verify (1), the queue's ended (1).",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/api/runner/sessions/:id/token",
    accepts: [raw],
    subrequests: 3,
    summary:
      "An hour-long token for a session on this runner: verify (1), the session's agent from the queue (1), the agent's GET /session/token (1). 409 once it ended.",
  },
  {
    aspect: "runner",
    method: "PUT",
    path: "/api/runner/sessions/:id/transcript",
    accepts: [raw],
    subrequests: 3,
    summary:
      "An append at the transcript's end, ≤ 4 MiB (413 before any call past it): verify (1), the session's agent (1), the agent's POST /transcripts/:session (1), which puts it in R2.",
  },
];

/**
 * gh's Dev Tunnels management calls for a codespace (program#394; rest/tunnels-ops.ts), at the origin's
 * root, where its serviceUri points. Their credential is the codespace's `ports` tunnel token
 * (`Authorization: Tunnel`), which the agent's Account opens on api's S(api, tunnel), acting for nobody:
 * no caller step, and no seal. Each: the Account (1), and for the tunnel itself the agent's name (1).
 */
const TUNNEL_PORTS_SUMMARY =
  "githost keeps no ports (gh forwards inside its relay's SSH session): the agent's Account checks the token (1), then ";
const TUNNEL_ROUTES: readonly Route[] = [
  {
    aspect: "tunnels",
    method: "GET",
    path: "/tunnels/:tunnel_id",
    accepts: [raw],
    subrequests: 2,
    summary:
      "A codespace's tunnel, named as the codespace: the agent's Account checks the token (1), the agent's name (1). {tunnelId, clusterId, domain, endpoints: [{connectionMode: TunnelRelay, clientRelayUri}], ports: []}; 404 for any token but its ports token, or a person who may no longer open it.",
  },
  {
    aspect: "tunnels",
    method: "GET",
    path: "/tunnels/:tunnel_id/ports",
    accepts: [raw],
    subrequests: 1,
    summary: TUNNEL_PORTS_SUMMARY + "{value: []}.",
  },
  {
    aspect: "tunnels",
    method: "POST",
    path: "/tunnels/:tunnel_id/ports",
    accepts: [raw],
    subrequests: 1,
    summary: TUNNEL_PORTS_SUMMARY + "the port as sent, echoed.",
  },
  {
    aspect: "tunnels",
    method: "GET",
    path: "/tunnels/:tunnel_id/ports/:port",
    accepts: [raw],
    subrequests: 1,
    summary: TUNNEL_PORTS_SUMMARY + "404: none is kept.",
  },
  {
    aspect: "tunnels",
    method: "PUT",
    path: "/tunnels/:tunnel_id/ports/:port",
    accepts: [raw],
    subrequests: 1,
    summary: TUNNEL_PORTS_SUMMARY + "the port as sent, echoed.",
  },
  {
    aspect: "tunnels",
    method: "DELETE",
    path: "/tunnels/:tunnel_id/ports/:port",
    accepts: [raw],
    subrequests: 1,
    summary: TUNNEL_PORTS_SUMMARY + "{}.",
  },
];

const API_ROUTES: readonly Route[] = [
  ...ACCEPTANCE_ROUTES,
  ...ADMIN_ROUTES,
  ...REST_ROUTES,
  ...GRAPHQL_ROUTES,
  ...PRINCIPAL_ROUTES,
  ...RUNNER_ROUTES,
  ...TUNNEL_ROUTES,
];

/** api's `limits.subrequests`: its worst route. */
function apiMaxSubrequests(): number {
  return maxSubrequests(API_ROUTES, []);
}

export {
  ACCEPTANCE_ROUTES,
  CALLER_CALLS,
  ADMIN_ROUTES,
  GRAPHQL_ROUTES,
  GRAPHQL_SUBREQUESTS,
  SESSION_REPOS,
  API_ROUTES,
  PRINCIPAL_ROUTES,
  REST_ROUTES,
  RUNNER_ROUTES,
  TUNNEL_ROUTES,
  apiMaxSubrequests,
};
