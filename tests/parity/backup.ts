// The parity record's backup area: the routes scripts/backup.ts calls that the system doesn't serve,
// beyond engine.ts's administrator routes (E-6..E-12, E-21..E-27), with main's check on each. Until
// every row is served or declined, a system instance can't be backed up or restored end to end:
// `backup.ts export` and `restore` stop at the first route the system answers 404.
//
// Two halves:
// - a repository's export and restore (main's apps/gateway/src/repo/export-routes.ts): the snapshot
//   of every table and object, and the restore that stages them into a new repository. The system's
//   state is spread across RepoDomain SQL, Tenant rows, engine packs and R2, so this half waits on a
//   design (program projects/platform, export-restore design note), and its rows go to whoever builds
//   it;
// - the accounts half: the per-account reads and writes backup.ts makes around the accounts export
//   (E-27), and the repository create and team grants a restore makes. Where the system serves the
//   same thing under /api/v3, `how` says so: backup.ts can move to it instead of the system adding
//   main's path.
//
// Inventoried by plat-record from scripts/backup.ts's calls (every c.req and c.json), 2026-12-15.
import type { Area } from "./parity.ts";

export const area: Area = {
  id: "backup",
  reviewer: "plat-record",
  covers:
    "Every route scripts/backup.ts calls that engine.ts doesn't hold: /api/repos/:r/export/*, /api/repos/:r/restore/*, POST /api/repos, GET /api/repos/:r, PUT /api/repos/:r/teams/:slug, /api/admin/signin, /api/admin/instance, /api/admin/accounts/:name (and its identities and grant), /api/v3/admin/accounts/:login/plan, /api/v3/admin/users/:login/rate_limit, /api/principals (and its token), /api/orgs (members, teams, team members), /api/admin/orgs/:org/members/:login.",
  inventoried: true,
  rows: [
    // ---- a repository's export and restore ----
    {
      id: "B-1",
      kind: "authorization",
      main: "apps/gateway/src/api.ts:678",
      check:
        "A repository's export and restore (every route under /api/repos/:r/export and /restore) are for its admins only (members:admin).",
      system: "apps/repo/src/export/export-ops.ts:65",
      anchor: 'return (await can(access, "members:admin")).subject;',
      status: "same",
      how: "Every export route goes through ExportOps' admin(): api's S(api, export) and can(members:admin). Someone without admin is told 404, as can() answers an admin route to anyone not in the repository (test/export.test.ts). The restore's routes take the same check (restore-ops.ts admin()). A site administrator comes in by B-31's door instead.",
      owner: "plat-d1",
    },
    {
      id: "B-2",
      kind: "validation",
      main: "apps/gateway/src/repo/export-routes.ts:121",
      check:
        "An export's routes name a live export (404, 'it may have expired: start another').",
      system: "apps/repo/src/export/export-ops.ts:42",
      anchor: 'message: "no such export: it may have expired",',
      status: "same",
      how: "A route names the one open snapshot by id, or 404; the message states the limit and asks nothing of the client.",
      owner: "plat-d1",
    },
    {
      id: "B-3",
      kind: "validation",
      main: "apps/gateway/src/repo/export-routes.ts:130",
      check:
        "An exported table's page starts `after` a whole row number (400); a table not in the export is 404, one gone since is 409.",
      system: "apps/repo/src/export/export-http.ts:37",
      anchor: 'message: "after must be a row number",',
      status: "same",
      how: "`after` is a whole row number (400); a table not in the manifest is 404 (ExportOps.page), and an upgrade during the export is 409.",
      owner: "plat-d1",
    },
    {
      id: "B-4",
      kind: "validation",
      main: "apps/gateway/src/repo/export-routes.ts:140",
      check:
        "An export's object list names one of the manifest's prefixes by index (400), a page of at most 1000.",
      system: "apps/repo/src/export/export-service.ts:89",
      anchor:
        'return invalid("prefix must name one of the export\'s prefixes by index");',
      status: "same",
      how: "RepoService lists one of the manifest's prefixes by index (400 otherwise), one R2 list of at most OBJECTS_PAGE (1000) a page.",
      owner: "plat-d1",
    },
    {
      id: "B-5",
      kind: "validation",
      main: "apps/gateway/src/repo/export-routes.ts:41",
      check:
        "An object read or written by an export or restore is one of the manifest's packs or lies under one of its prefixes, with no `..` or `//` (400): no path reaches another repository's objects.",
      system: "apps/repo/src/export/export.ts:162",
      anchor:
        'if (path.includes("..") || path.includes("//")) return undefined;',
      status: "same",
      how: "objectKey: a listed pack or a path under a listed prefix, with no `..` or `//`, else 400; no path reaches another repository's objects (test/export.test.ts tries each). The restore's writes take the same check, with paths filled in with the target's key.",
      owner: "plat-d1",
    },
    {
      id: "B-6",
      kind: "size",
      main: "apps/gateway/src/repo/export-routes.ts:191",
      check:
        "A restore starts from a manifest body of at most 4 MiB that is a JSON object (400); its format and shape are checked before anything is staged.",
      system: "apps/repo/src/export/restore-ops.ts:80",
      anchor: "const m = RestoreSql.restorable(body, EXPORT_FORMAT);",
      status: "same",
      how: "RepoService reads at most 4 MiB (413 past it); RestoreSql.restorable checks the format first, then the shape, 400 before anything is staged. An export from a newer githost is 409, as is a repository that isn't empty. An older export is carried forward as main's was: the commit rebuilds each aspect that owns an exported table at the export's migrations, puts the rows in, then applies the migrations the export predates over them (test/export.test.ts).",
      owner: "plat-d1",
    },
    {
      id: "B-7",
      kind: "size",
      main: "apps/gateway/src/repo/export-routes.ts:200",
      check:
        "A restored table's page is {columns: string[], rows: array[]} within twice the export's page size (400).",
      system: "apps/repo/src/export/restore-http.ts:66",
      anchor: 'return invalid("body must be {columns, rows}");',
      status: "same",
      how: "RepoService reads at most 2 × PAGE_BYTES (413); the Domain checks {columns: string[], rows: array[]} (400) and stages each row with its account and repository ids rewritten for this instance (restore-remap.ts).",
      owner: "plat-d1",
    },
    {
      id: "B-8",
      kind: "size",
      main: "apps/gateway/src/repo/export-routes.ts:228",
      check:
        "A restored object sent whole is at most one part's size, with a content-length (413); larger ones go in parts.",
      system: "apps/repo/src/export/restore-service.ts:145",
      anchor:
        "`an object sent whole is at most ${String(PART)} bytes, with a Content-Length; send a larger one in parts`,",
      status: "same",
      how: "A whole object needs its Content-Length, at most PART (413), at a path the export lists (400, objectKey); it streams to R2 through a FixedLengthStream, and its size counts toward the commit's reservation.",
      owner: "plat-d1",
    },
    {
      id: "B-9",
      kind: "size",
      main: "apps/gateway/src/repo/export-routes.ts:253",
      check:
        "A restored object's parts are numbered 1 to 10000 (400), each at most one part's size with a content-length (413); an upload the repository doesn't own is 404.",
      system: "apps/repo/src/export/restore-service.ts:177",
      anchor:
        "return refuse(400, `part numbers run from 1 to ${String(MAX_PARTS)}`);",
      status: "same",
      how: "Parts are numbered 1..10000 (400), 1..PART bytes with a Content-Length (413). An upload is this restore's own (_r_uploads, by a handle the Domain made): any other is 404, as is one already completed.",
      owner: "plat-d1",
    },
    {
      id: "B-10",
      kind: "validation",
      main: "apps/gateway/src/repo/export-routes.ts:268",
      check:
        "Completing a part upload names its parts as [{partNumber, etag}], none malformed (400).",
      system: "apps/repo/src/export/restore-http.ts:78",
      anchor: 'invalid("body must be {parts: [{partNumber, etag}]}");',
      status: "same",
      how: "partsOf: a non-empty array of {partNumber: integer, etag: string}, none malformed (400); S3's quoted ETags unquoted. R2 refusing the parts is 400 too.",
      owner: "plat-d1",
    },
    // ---- the repository a restore makes, and its team grants ----
    {
      id: "B-11",
      kind: "authorization",
      main: "apps/gateway/src/api.ts:240",
      check:
        "GET /api/repos/:r (backup.ts's check that a restore's repository doesn't exist yet) is authorized as every /api/repos/:r route (404 when the caller can't read it).",
      system: "apps/api/src/rest/rest-ops.ts:560",
      anchor: "async function getRepo(",
      status: "same",
      how: "backup.ts asks GET /api/v3/repos/:owner/:repo instead, which answers 404 both for no such repository and for one the caller can't read (the Repo's GET / refuses before anything is shown; packages/rest repos.ts getRepo), as every /api/repos/:r route did on main.",
      owner: "plat-d1",
    },
    {
      id: "B-12",
      kind: "validation",
      main: "apps/gateway/src/api.ts:1898",
      check:
        "POST /api/repos (a restore's empty repository) takes a valid name (400), for the caller or an owner it may create under.",
      system: "apps/repo/src/repo/repo-ops.ts:106",
      anchor: "? !validName(def.name)",
      status: "different",
      how: "backup.ts makes the empty repository through GitHub's POST /api/v3/user/repos (the caller's own) or POST /api/v3/orgs/:org/repos (the org's Tenant decides who may create there, 403 otherwise). The name is checked as every create's (repo-ops.ts validName: 422, as GitHub answers, where main said 400). Main let a site administrator make one in anyone's namespace; GitHub has no way to create a repository in another person's account, so that person restores their own, and backup.ts says so when the create is refused.",
      owner: "plat-d1",
    },
    {
      id: "B-13",
      kind: "authorization",
      main: "apps/gateway/src/api.ts:659",
      check:
        "PUT /api/repos/:r/teams/:slug (a restore's team grants) is for the repository's admins (members:admin); only an organization's repositories have team grants (422); a slug that isn't one is 404.",
      system: "apps/api/src/rest/repo-team-grant-ops.ts:54",
      anchor: "async function putRepoTeamGrant(",
      status: "different",
      how: "Served over the org's Tenant (PUT /reach/teams/:teamId/grants/:repoId) for the org's owners and site administrators, who count as owners as on main (org-people-ops.ts standingOf: auth's word, then the Tenant on S(api, admin)); a member is 403 and anyone else 404, a slug that isn't one of the org's teams 404, a role that isn't one 400. Stricter than main: a repository admin who isn't an org owner can't hand one of the org's teams a role, which is the Tenant's rule (a team is the owners' to arrange). A backup's restore is run by a site administrator, so it isn't narrowed. The 422 for a repository no org owns goes only to its owner; anyone else gets 404, so a private repository's existence isn't told. The system's repo export holds no team grants (they're the Tenant's), so backup.ts carries them in grants.json, read through GET /api/v3/repos/:o/:r/teams (apps/api/test/org-people.test.ts; apps/repo/test/tenant-domain.test.ts).",
      owner: "plat-d1",
    },
    // ---- the instance's sign-in settings ----
    {
      id: "B-14",
      kind: "authorization",
      main: "apps/gateway/src/signin/api.ts:140",
      check:
        "GET and PUT /api/admin/signin (the join policy, domains and invites a backup carries) are for administrators only (403).",
      system: "apps/api/src/admin/admin-signin.ts:60",
      anchor: "getSignInSettings(",
      status: "same",
      how: "Both go to auth's /service/signin/settings on S(api, admin) acting for the caller, where requireSiteAdmin answers 403 for anyone not a site administrator (auth signin-service.ts); api refuses an agent, a connector or a fine-grained token before asking (admin-ops.ts adminCaller). Invites name their people by login, so a backup moves between instances (test/admin.test.ts). A PUT that leaves out verifiedEmail keeps the stored one, as main's did (auth signin-ops.ts setPolicy).",
      owner: "plat-d1",
    },
    {
      id: "B-15",
      kind: "validation",
      main: "apps/gateway/src/signin/api.ts:185",
      check:
        "POST /api/admin/signin/invites (administrators, behind B-14) restores an invite with its email checked, and a restore's invitedBy, createdAt, usedBy and usedAt.",
      system: "apps/api/src/admin/admin-signin.ts:158",
      anchor: "restored: {",
      status: "same",
      how: "Given createdAt, the invite is a restored one: its invitedBy and usedBy logins resolved here in one directory batch (a login nobody has here becomes 0, the ghost), then auth keeps invitedBy, createdAt, usedBy and usedAt as given, with usedBy and usedAt both set or both null (auth signin-ops.ts parseInviteBody, test/workerd/signin.test.ts). The email is checked by auth, 422.",
      owner: "plat-d1",
    },
    {
      id: "B-16",
      kind: "authorization",
      main: "apps/gateway/src/signin/api.ts:131",
      check:
        "PUT /api/admin/instance (the instance's name) is for administrators only (403).",
      system: "apps/api/src/admin/admin-signin.ts:118",
      anchor: "setInstanceName(",
      status: "same",
      how: "auth's PUT /service/signin/instance on S(api, admin) for the caller: 403 for anyone not a site administrator.",
      owner: "plat-d1",
    },
    // ---- each account ----
    {
      id: "B-17",
      kind: "authorization",
      main: "apps/gateway/src/api.ts:1545",
      check:
        "GET /api/admin/accounts/:name (an account's profile, identities and an agent's creator and grant) is for administrators only (403).",
      system: "apps/api/src/admin/admin-account-backup.ts:130",
      anchor: "async function getAdminAccount(",
      status: "same",
      how: "siteAdmin (admin-ops.ts) asks auth's site-administrator check acting for the caller and answers 403 for anyone else, before the account is looked up; an agent, a connector or a fine-grained token is refused first (adminCaller). The account is read on the administrator's own seal, with a person's sign-in identities from auth's GET /service/signin/accounts/:login/identities (requireSiteAdmin again), and an agent's owner, creator and granted repositories by name, so a restore on another instance finds them (test/admin.test.ts). An organization's base role reads null for now: its Tenant answers a non-member administrator null.",
      owner: "plat-d1",
    },
    {
      id: "B-18",
      kind: "authorization",
      main: "apps/gateway/src/api/plan.ts:93",
      check:
        "GET /api/v3/admin/accounts/:login/plan is for site administrators only (404).",
      system: "apps/api/src/admin/admin-account-backup.ts:240",
      anchor: "async function getAdminPlan(",
      status: "same",
      how: "siteAdminOr404 turns the site-administrator refusal into 404, as main answers, so the export reads it as plans off and continues; the plan and its assignment come from the Account object on the administrator's seal (test/admin.test.ts).",
      owner: "plat-d1",
    },
    {
      id: "B-19",
      kind: "authorization",
      main: "apps/gateway/src/api/plan.ts:102",
      check:
        "PUT /api/v3/admin/accounts/:login/plan (a restore adds source and changed_at) is for site administrators only (404).",
      system: "apps/api/src/admin/admin-account-backup.ts:255",
      anchor: "async function putAdminPlan(",
      status: "different",
      how: "The same 404 for anyone not a site administrator, and a restore keeps its reason and changed_at; but the assignment is always recorded as the administrator's, whatever its source was, because a plan bought through billing on one instance isn't billed on another, so claiming that source would misstate who pays (test/admin.test.ts).",
      owner: "plat-d1",
    },
    {
      id: "B-20",
      kind: "authorization",
      main: "apps/gateway/src/api/agents.ts:797",
      check:
        "PATCH /api/v3/admin/users/:login/rate_limit is for site administrators only (403), with the CSRF check for a cookie.",
      system: "apps/api/src/admin/admin-account-backup.ts:302",
      anchor: "async function patchRateLimit(",
      status: "same",
      how: "siteAdmin answers 403 for anyone not a site administrator before the Account object is touched; caps that aren't positive whole numbers are 422. There's no CSRF check because api takes bearer credentials only, never a cookie, so the cross-site request it guards against can't carry one (test/admin.test.ts).",
      owner: "plat-d1",
    },
    {
      id: "B-21",
      kind: "authorization",
      main: "apps/gateway/src/api.ts:1600",
      check:
        "POST /api/admin/accounts/:login/identities (a person's linked sign-in identities) is for administrators only (403).",
      system: "apps/auth/src/signin/signin-service.ts:265",
      anchor: "await requireSiteAdmin(access);",
      status: "different",
      how: "api's POST /api/admin/accounts/:login/identities (admin/admin-accounts.ts) checks the body with main's 400s, then auth's POST /service/signin/accounts/:login/identities, which asks the caller's own Account whether they're a site administrator (403) before linking. Stronger than main: api refuses an agent, a connector or a fine-grained token on sight (adminCaller), where main took any administrator's credential. As main: 404 for no such person, 409 for another account's identity or a full list, 201 linked or 200 already, the backup's times kept (test/admin.test.ts, auth test/workerd/signin.test.ts).",
      owner: "port-backup-auth",
    },
    {
      id: "B-22",
      kind: "authorization",
      main: "apps/gateway/src/api.ts:1393",
      check:
        "PUT /api/admin/accounts/:login/grant (an agent's grant, by repository name) is for administrators only, and never a fine-grained token's (403).",
      system: "apps/api/src/admin/admin-accounts.ts:365",
      anchor: "const { caller, req } = await siteAdmin(call);",
      status: "different",
      how: "api's PUT /api/admin/accounts/:login/grant (admin/admin-accounts.ts) asks auth's site-admin (403) after adminCaller refuses an agent, a connector or a fine-grained token (403), as main. It takes main's grant shape (422 with main's words), resolves its repositories by name on the directory's primary (422 for one not here), and the agent's Account sets it on PUT /grant with S(api, admin) only: once, while it has the restore's empty grant (409 after); unlike main, the creator's grant doesn't bound it (githost#105: grants don't nest) (test/admin.test.ts, auth test/workerd/agents.test.ts).",
      owner: "port-backup-auth",
    },
    {
      id: "B-23",
      kind: "authorization",
      main: "apps/gateway/src/api.ts:1275",
      check:
        "POST /api/principals (a restore's people and agents) is for administrators only (403); kind is agent or user (400); the name within 100 characters.",
      system: "apps/api/src/rest/legacy-accounts-ops.ts:317",
      anchor: "const { caller, req } = await siteAdmin(call);",
      status: "different",
      how: "api's POST /api/principals (rest/legacy-accounts-ops.ts) asks auth's site-admin first (403), refusing an agent, a connector or a fine-grained token on sight, stricter than main; kind is agent or user (400) and the name within 100 (400). A person: auth's POST /service/accounts with the bio, their Account's PUT /site-admin for admin, and token null with a pointer to the one-time sign-in link, where main answered their first token: only the person makes a full token of theirs. An agent: `owner/name` under an owner here (422), made at the owner's Account by POST /agents/restore, which accepts only S(api, admin): main's restoreTree, its creator by login (the owner, a person for an organization's, or another of the owner's agents, whose chain the owner's list gives), failing closed to the empty grant for an unresolved creator, a grant to come or \"empty\", until a site administrator sets it once (B-22). Different: an agent is always owner/name (main also made the acceptance interface's unscoped ones, which POST /acceptance/agents makes now); an organization's agent with no creator has the organization as its root, where main's had none; taken is 409 as main (test/legacy-accounts.test.ts, auth test/workerd/agents.test.ts).",
      owner: "port-backup-auth",
    },
    {
      id: "B-24",
      kind: "authorization",
      main: "apps/gateway/src/api.ts:1445",
      check:
        "DELETE /api/principals/:name/token (revoke an account and the agents it made; backup.ts restores a revoked account with it) is for administrators only (403). Main's POST on the same path (rotation: administrators or the principal itself, never a fine-grained token) is no longer called by backup.ts, which restores with `token: false`.",
      system: "apps/api/src/admin/admin-accounts.ts:189",
      anchor: "const { caller } = await siteAdmin(call);",
      status: "different",
      how: "api's DELETE /api/principals/:name/token (a person's login, or an agent's `owner%2Fname`) asks auth's site-admin first (403), since the Account's own POST /revoke also admits an agent's owner; then the account from the directory's primary (404) and its Account's POST /revoke on the caller's seal, which asks the caller's Account again and marks the revoke an administrator's (only one undoes it) before the saga revokes the agents below. It answers 200 with the organizations a person's revoke leaves without an owner who can act, where main answered a bare 204 (githost#278). Stronger than main: an agent, a connector or a fine-grained token is refused on sight (adminCaller). One edge is weaker: an administrator who is also the agent's person owner revokes it at the owner's rank, so the owner (themselves) can undo it. Main's POST rotation isn't served here; GitHub's token route (POST /api/v3/admin/users/:u/authorizations) makes a person's token in its place, for themselves, on their own session (test/principals.test.ts).",
      owner: "port-backup-auth",
    },
    // ---- organizations ----
    {
      id: "B-25",
      kind: "authorization",
      main: "apps/gateway/src/api/orgs.ts:84",
      check:
        "POST /api/orgs is for people and administrators only (403); a login that isn't valid is 400, one taken 409; owners are existing people (422).",
      system: "apps/api/src/rest/legacy-accounts-ops.ts:167",
      anchor:
        'return fail(403, "only people and administrators create organizations");',
      status: "different",
      how: "api's POST /api/orgs (rest/legacy-accounts-ops.ts) at main's path: an agent is 403; the login, fullName, bio, baseRole and owners are checked with main's 400s; a taken login is 409. A person's organization is theirs whatever owners says, as main. A site administrator's (auth's site-admin, 1) is theirs unless they say `owners: []`, which makes it with none, as backup.ts's restore asks (main made it ownerless whenever none was named, against docs/using/access.md); a named owner must be an existing person (422): auth's POST /service/accounts makes it `ownerless` only after asking the caller's own Account, and the Tenant's PUT /reach/restore/base (S(api, admin) only) gives it main's default base role, read, or the one asked. Different: an administrator may name only themselves (422 for anyone else; main invited them), and auth refuses a session or a fine-grained token (403), where main took any credential of a person (test/legacy-accounts.test.ts, auth test/workerd/accounts.test.ts, repo test/tenant-domain.test.ts).",
      owner: "port-backup-auth",
    },
    {
      id: "B-26",
      kind: "authorization",
      main: "apps/gateway/src/api.ts:1656",
      check:
        "PUT /api/admin/orgs/:org/members/:login (a restore's members, without invitations) is for administrators only (403); the role is member or owner (400).",
      system: "apps/api/src/rest/org-people-ops.ts:617",
      anchor: 'return fail(400, "role must be member or owner");',
      status: "same",
      how: "api's putRestoredMember: siteAdmin() first (401 with no credential; 403 for an agent, a connector, a token or anyone auth doesn't call a site administrator), then the role, member or owner (400), then the org and a person who isn't retired (404). The Tenant writes the member through its new PUT /reach/members/:id/restore, which only api's S(api, admin) opens: added with the role it had, with no invitation (an open one goes), the member's home told in the request; the last owner isn't demoted (409) and only a person is a member (422). test/org-people.test.ts; repo test/tenant-domain.test.ts.",
      owner: "plat-webhooks",
    },
    {
      id: "B-27",
      kind: "authorization",
      main: "apps/gateway/src/api/orgs.ts:191",
      check:
        "GET /api/orgs/:org/members is for the organization's members (404 otherwise), a page of at most 500.",
      system: "apps/api/src/rest/org-people-ops.ts:288",
      anchor:
        "async function getMembers(call: RestCall, org: string): Promise<Response> {",
      status: "different",
      how: "For the org's members and site administrators (a site administrator counts as owner, as on main: auth is asked once, and the Tenant read goes on S(api, admin)); 404 to anyone else, and for no such organization. A page is at most 100, not 500: the Tenant's page. `after` is still a login and a full page links the next, and backup.ts now pages every list until an empty page, so nothing is cut. Fixed subrequests: the caller's 3 and 5 (routes.ts).",
      owner: "plat-webhooks",
    },
    {
      id: "B-28",
      kind: "authorization",
      main: "apps/gateway/src/api/orgs.ts:239",
      check:
        "GET /api/orgs/:org/teams is for the organization's members (404 otherwise).",
      system: "apps/api/src/rest/org-people-ops.ts:444",
      anchor:
        "async function getTeams(call: RestCall, org: string): Promise<Response> {",
      status: "same",
      how: "For the org's members and site administrators; 404 otherwise. Paged by `after=<slug>` (the slug resolved to its id by the Tenant's teams/which), at most 100 a page; GET …/teams/:slug/members, which backup.ts reads next, is served the same way.",
      owner: "plat-webhooks",
    },
    {
      id: "B-29",
      kind: "authorization",
      main: "apps/gateway/src/api/orgs.ts:250",
      check:
        "POST /api/orgs/:org/teams is for the organization's owners (manage); the slug is valid (400), not taken (409) and not one of its agents' names (409).",
      system: "apps/api/src/rest/org-people-ops.ts:549",
      anchor: 'const slug = teamSlugOf(body["slug"], name);',
      status: "same",
      how: "For the org's owners and site administrators (a member 403, anyone else 404). The name is 1 to 100 characters and the slug, given or made from the name, is one the Tenant keeps (400): lowercase letters, digits and dashes (main allowed `_` too; no data moves from main, so no backup carries one). The Tenant refuses a slug another team or one of the org's agents has (409).",
      owner: "plat-webhooks",
    },
    {
      id: "B-30",
      kind: "authorization",
      main: "apps/gateway/src/api/orgs.ts:299",
      check:
        "PUT /api/orgs/:org/teams/:slug/members/:login is for the organization's owners (manage); a team that isn't one is 404, someone not a member 422.",
      system: "apps/api/src/rest/org-people-ops.ts:559",
      anchor: "async function putTeamMember(",
      status: "same",
      how: "For the org's owners and site administrators (a member 403, anyone else 404). A slug that isn't a team is 404; someone not the org's member is 422, as the Tenant's not-a-member says.",
      owner: "plat-webhooks",
    },
    {
      id: "B-31",
      kind: "authorization",
      main: "apps/gateway/src/auth/can.ts:217",
      check:
        "A site administrator exports and restores any repository, holding no role on it: main's can() made one admin everywhere.",
      system: "apps/repo/src/export/export-ops.ts:54",
      anchor:
        'if (o?.claims.kind === "service" && o.claims.purpose === API_ADMIN.purpose) {',
      status: "different",
      how: "Not as admin on every repository: the system doesn't make one that anywhere. api asks auth whether the caller is a site administrator (one call, apps/api/src/rest/export-ops.ts) and, if so, calls the Repo's export and restore on S(api, admin) acting for them; the Repo takes that claim on those routes alone, and the same purpose acting on a seal is 403 (apps/repo/test/export.test.ts, apps/api/test/export.test.ts). Everyone else goes in on their own seal, as B-1.",
      owner: "plat-d1",
    },
  ],
};
