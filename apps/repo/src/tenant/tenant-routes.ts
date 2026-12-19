// Every route the Tenant Domain serves (program design/tenant.md, "Routes"). Paths are within the
// Tenant's object, `t<accountId>`. The edge reads the claims once, before the gate, and checks
// `aud`; then a Tenant not constructed answers 404 to everything but `POST /`.
//
// Issuers: `auth` is Account (construct, its stream, delete, list, which, usage) and the principal
// seals fronts carry; `repo` is the repo Worker's own code (Repo, another Tenant, the merge).

//
// A route a principal calls may be acting for an agent, so its bound counts one read of the agent's
// grant version at its home Tenant (`GET /reach/grants/:accountId`, system-design.md's claims; 401
// grant-stale on an older seal). A Tenant that is the agent's home reads its own row instead.
//
// A route that changes who may do what also tells up to TOLD_AT_ONCE repositories to forget the
// role they hold (reach-askers-ops.ts), a call each.
import {
  FRONTS,
  anonymous,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";
import { TOLD_AT_ONCE } from "./reach/reach-askers.ts";

/** `GET /reach/agent-keys/:accountId/uses`: how many repositories one page asks, at most. */
const KEY_REPOS = 8;

const TENANT_ROUTES: readonly Route[] = [
  // tenant
  {
    aspect: "tenant",
    method: "POST",
    path: "/",
    accepts: [service(["auth"], "construct")],
    subrequests: 1,
    summary:
      "Construct (Account's create, for a person or an org; never for an agent). 201, or 409 once constructed. The body must name this object. An org's first owner's home is told of the membership (1).",
  },
  {
    aspect: "tenant",
    method: "GET",
    path: "/",
    accepts: [principal, service(["auth", "repo"], "tenant")],
    subrequests: 1,
    summary:
      "The entity, and an org's base role: null for a person's, and for a principal outside the org.",
  },
  {
    aspect: "tenant",
    method: "DELETE",
    path: "/",
    accepts: [service(["auth"], "delete")],
    subrequests: 0,
    summary:
      "Delete (a step of Account's deletion saga): deleteAll, which also ends the alarm. Idempotent.",
  },
  {
    aspect: "tenant",
    method: "GET",
    path: "/version",
    // Anyone the binding reaches: no seal to mint or open, and it tells only a commit prefix, which
    // web's /healthz/version tells the world anyway.
    accepts: [anonymous],
    subrequests: 0,
    summary:
      "Which upload of the repo Worker this object runs: {tag, id} from its version metadata, null where there is none. Answered constructed or not, before anything is read; code older than this route answers 404, which the deploy reads as not yet.",
  },
  // ingest
  {
    aspect: "ingest",
    method: "POST",
    path: "/replication/deliver",
    accepts: [service(["auth", "repo"], "replication")],
    subrequests: 0,
    summary:
      "A batch of ≤100 events from one stream, applied in one transaction. Answers {acked, refused} or {resendFrom}. Recipients are computed here; the send runs on the next alarm turn.",
    rows: { read: 40, written: 32 },
  },
  {
    aspect: "ingest",
    method: "GET",
    path: "/ingest/refused",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "The events this Tenant refused and keeps, oldest first, each whole (?after=<next>&limit=≤100): {refused: [{stream, seq, type, refused_at, event}], next}. A site administrator's, through api.",
  },
  {
    aspect: "ingest",
    method: "POST",
    path: "/ingest/replay",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "{stream: {kind, id}, seq}: a refused event applied again, as delivered now (an authority event that throws denies its agent, as on delivery). {applied: true} forgets it; {applied: false, why} keeps it. 404 not-refused. A site administrator's, through api.",
  },
  // directory
  {
    aspect: "directory",
    method: "GET",
    path: "/directory/repos",
    accepts: [anonymous, principal, service(["auth"], "list")],
    subrequests: 1,
    summary:
      "Repositories in GitHub's orders (?sort=name|created|updated|pushed&direction=&ownerId=&privacy=public|private&fork=true|false&cursor=&limit=, ≤100), by a keyset on (key, repoId): what a principal reaches by the one rule, within an agent's grant and the token, each with the reader's role; public ones signed out; all of them for Account acting for an id.",
  },
  {
    aspect: "directory",
    method: "POST",
    path: "/directory/repos/by-name",
    whileStopped: true,
    accepts: [principal, service(["repo"], "resolve")],
    subrequests: 1,
    summary: "≤100 names to repositories, ranked for the principal.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "directory",
    method: "GET",
    path: "/directory/repos/shown",
    whileStopped: true,
    accepts: [service(["repo"], "shown")],
    subrequests: 0,
    summary:
      "Which of these repositories (?ids=, 1 to 100) are public, and which of those show everyone what agents say about them (`publicStatuses`): {public: ids, shown: ids}. One that isn't here is in neither. At most one row read for each.",
  },
  {
    aspect: "directory",
    method: "GET",
    path: "/directory/repos/:repoId/agents",
    whileStopped: true,
    accepts: [service(["repo"], "shown")],
    subrequests: 0,
    summary:
      "Which of these agents (?ids=, 1 to 100) have a role on a repository, for its Agents page: {agents: ids}. Judged as a request of theirs is (judgedRank), over the whole chain this Tenant keeps for each, without what being public gives. About 8 rows read for each, its own and its chain's person's, however deep its chain: at most 10, 1,000 for a page.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "directory",
    method: "GET",
    path: "/directory/search",
    accepts: [principal],
    subrequests: 1,
    summary: "Search the Tenant's repositories (?q=&cursor=&limit=), ranked.",
  },
  {
    aspect: "audit",
    method: "POST",
    path: "/audit/copies",
    // repo's objects (a repository, its keys) and auth's Accounts (audit/audit-actor.ts there).
    accepts: [service(["repo", "auth"], "audit")],
    subrequests: 0,
    summary:
      "Keep copies of an object's audit entries, as they were written (at most 100): {origin, copies: [{seq, entry, names}]}. One that's here already changes nothing. auth sends an Account's own, and its origin must be that account's (`a<id>`, the id it acts for).",
  },
  {
    aspect: "audit",
    method: "GET",
    path: "/audit",
    accepts: [principal, service(["api"], "admin")],
    // The agent's read, and the directory once for the names the page lacks (audit-read.ts).
    subrequests: 2,
    summary:
      "The audit log, newest first (?before=<seq>&limit=≤100&what=&why=): this Tenant's own entries and the copies its objects sent, each with where it was written and the names it needs as they were then. Reads at most 1000 rows a page, so a narrow filter answers a short page and `next`. The person whose Tenant it is or an org owner (administration:read on a token and grant for every repository), or a site administrator; 404 outside, 403 for a member.",
  },
  {
    aspect: "directory",
    method: "DELETE",
    path: "/directory/repos/:repoId",
    accepts: [service(["repo"], "unlist")],
    subrequests: 0,
    summary:
      "Unlist (Repo's delete saga), with the act that purged it ({cause}). 204 also when already gone; a newer repoId under the same name is untouched.",
  },
  {
    aspect: "directory",
    method: "POST",
    path: "/directory/accounts/which",
    accepts: [service(["repo"], "accounts")],
    subrequests: 1,
    summary:
      "≤100 account ids to their logins, kinds and names, for display: repo's own (against an org's Tenant it says who's a member, collaborator or agent there, which isn't a principal's to ask).",
  },
  // reach
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/role",
    accepts: [
      service(["repo"], "authorize"),
      // auth's wake check, for an agent: only its own role (reach-ops.ts requireOwnRole), over its
      // chain and grant, where a teammate writes.
      service(["auth"], "wake"),
    ],
    subrequests: 1,
    summary:
      "{role, epoch} for ?repoId=&accountId=&chain= (≤8 ids): the lowest role over the principal and each link, with an agent's grant and its version (one read at its home Tenant, &homeId=, when that isn't this one). 400 chain-too-long; 403 no-grant for an agent whose home holds none.",
    rows: { read: 50, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/mentioned",
    whileStopped: true,
    accepts: [service(["api", "web"], "reach")],
    subrequests: 0,
    summary:
      "{reads, works} for ?repoId=&agentId=&chain= (≤8 ids), for a comment box on the viewer's seal: whether the viewer reads the repository, and whether the agent was given a role on it (a public repository's openness is none). `works` is false to a viewer who can't read it, and says no role. 400 chain-too-long.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/grants/:accountId",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "An agent homed here: its grant and the grant's version, so a Domain acting for it refuses an older seal (401 grant-stale) and applies the grant. 404 for any other account, and for an agent whose grant hasn't arrived (the caller refuses it: fail closed).",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/key-standing",
    accepts: [service(["repo"], "authorize")],
    subrequests: 1,
    summary:
      "May an agent use a repository's keys now: ?repoId=&accountId=&homeId= to Reach.KeyStanding. Its grant and every agent's above it, at its home (1 when that isn't this one), then everyone's role here.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/key-grant",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "key-standing's half at the agent's home: Reach.KeyGrant. An agent not homed here, or stopped, or with no grant or chain kept, may not.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/key-saver",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "At an agent's home, for a change to a key it saved, or its being given after the agent retired: ?accountId=&above= to Reach.KeySaverAnswer, whether `above` is in its chain as kept here, or a person who owns this home, and whether it has retired. No for an account that isn't an agent homed here.",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/agent-keys/:accountId",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "At the agent's home, before a person's letting it use a key is written: {repoId}. 204; 404 when it isn't homed here.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/agent-keys/:accountId/uses",
    accepts: [principal],
    subrequests: KEY_REPOS + 1,
    summary:
      "The saved keys an agent has, at its home (?after=<repoId>): Reach.AgentKeyUses, by repository, from each one's keys object (at most 8 a page), each key with when the agent last used it; the repositories and who gave each key named by the directory (1), with whether the reader may take them away. For the agent, its chain or the Tenant's owners, on a full credential. 503 rather than leave a repository out.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/agent-keys/:accountId",
    accepts: [service(["auth", "api", "web"], "reach")],
    subrequests: 0,
    summary:
      "At the agent's home: the repositories where it may have a saved key, Reach.AgentKeys, and whether an agent below it may have one. Never too few; each repository says whether it still has one.",
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/members/which",
    whileStopped: true,
    accepts: [
      service(["auth"], "members"),
      service(["repo"], "members"),
      principal,
    ],
    subrequests: 0,
    summary:
      "{ids ≤100} to {members, owners}. 422 too-many-ids, never truncated.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/members",
    accepts: [
      principal,
      service(["auth"], "members"),
      // api's backup read for a site administrator, whom api has asked auth about.
      service(["api"], "admin"),
    ],
    subrequests: 1,
    summary:
      "The org's members by account id, paged (?after=&limit=), only owners or only members with ?role= (an index, in the read), and the total of the role asked (a trigger-kept count).",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/members/:accountId",
    accepts: [principal],
    subrequests: 3 + TOLD_AT_ONCE,
    summary:
      "Change a member's role, or invite an account that isn't one (pending until it accepts; an org owner). An agent the org or the caller owns joins at once, as a member only: its owner is read from the directory when it isn't known here (≤1). A demotion clears the member's source at their home in the request (1). Refuses last-owner and not-a-user.",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/members/:accountId/restore",
    accepts: [service(["api"], "admin")],
    subrequests: 2 + TOLD_AT_ONCE,
    summary:
      "A member restored from a backup (a site administrator, whom api has asked auth about): added with the role it had, with no invitation; an open invitation to the org for them goes. An agent's owner is read from the directory (≤1), and must be a member here first. The member's home hears it in the request (1). Refuses last-owner and not-a-user.",
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/members/:accountId",
    accepts: [principal],
    subrequests: 2 + TOLD_AT_ONCE,
    summary:
      "Remove a member (an org owner, or the member leaving), and their team memberships, in one transaction; their home's source is cleared in the request (1). Refuses last-owner.",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/base",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary: "The org's base role (an org owner). Bumps the epoch.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/teams",
    accepts: [principal, service(["api"], "admin")],
    subrequests: 1,
    summary:
      "The org's teams by id, paged, each with its member count, and the total (a trigger-kept count).",
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/roles",
    whileStopped: true,
    accepts: [
      service(["repo"], "authorize"),
      // api's collaborator reads, bounded by their viewer (reach-ops.ts rolesSeen): their own role on
      // a repository they read, anyone's on one they write.
      service(["api"], "reach"),
    ],
    subrequests: 0,
    summary:
      "{repos ≤20, accounts ≤64} to each pair's role by the one rule, pairs without one left out: an Inbox settle turn's who's-asking and readability in one call, api's collaborator reads (only what their viewer may see). With assignable: true, only the pairs whose account may be assigned (repo's check of assignees and reviewers); with people: true, no organization's (repo's check of whom a decision asks). 422 too-many-pairs, never truncated.",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/teams/which",
    whileStopped: true,
    accepts: [
      service(["repo", "auth"], "teams"),
      // api's org routes at main's paths, which name a team by slug: anyone inside, or a site
      // administrator through api.
      principal,
      service(["api"], "admin"),
    ],
    subrequests: 0,
    summary:
      "{slugs ≤100} to {teams: [{slug, teamId}]}, the ones this org has (Repo's code owners; auth naming an org's agent). 422 too-many-slugs, never truncated.",
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/teams/expand",
    accepts: [service(["repo"], "teams")],
    subrequests: 0,
    summary:
      "{slugs ≤10, actorId, after?} to {members ≤100, next}: whom the teams hold between them, read live, a page at a time (notify's team mentions, one call a page); none unless actorId is the org's member. 422 too-many-slugs.",
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/teams",
    accepts: [principal, service(["api"], "admin")],
    subrequests: 2,
    summary:
      "Create a team (an org owner); the Tenant picks its id, never one used before. 409 slug-taken for another team's slug or one of the org's agents' names (the directory, 1).",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/teams/:teamId",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Rename a team (an org owner, or the team's maintainer); 404 for a team that isn't. 409 slug-taken as for create (the directory, 1), and for a maintainer a slug another team has had.",
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/teams/:teamId",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "Delete a team with its members and grants, in one transaction (an org owner; never a team maintainer).",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/teams/:teamId/members/:accountId",
    accepts: [principal, service(["api"], "admin")],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "{role?: member|maintainer}: add a team member, who must be an org member (not-a-member), or set their role (none: member, or the role they have); answers {role}. An org owner, the team's maintainer, or a site administrator through api.",
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/teams/:teamId/members/:accountId",
    accepts: [principal],
    subrequests: 2 + TOLD_AT_ONCE,
    summary:
      "Remove a team member (an org owner, or the team's maintainer); their home's source is cleared in the request (1).",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/teams/:teamId/members",
    accepts: [principal, service(["api"], "admin")],
    subrequests: 1,
    summary:
      "A team's members with their roles, paged (?after=&limit=), ?role=member|maintainer|all.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/teams/by-slug/:slug",
    accepts: [principal],
    subrequests: 0,
    summary:
      "One team by slug with its member count, and with ?account= whether that account is on it and its role there (api's team reads). A principal inside only: anyone else, and an unknown slug, 404.",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/teams/:teamId/grants/:repoId",
    accepts: [principal, service(["api"], "admin")],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "Grant a team a role on a repository: an org owner, or a site administrator through api (a restore's team grants).",
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/teams/:teamId/grants/:repoId",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary: "Withdraw a team's grant. Bumps the epoch.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/team-slugs/:slug/grants/:repoId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{team, role}: the team by its slug and its role on the repository (anyone inside the org); 404 no such team, repository or grant.",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/team-slugs/:slug/grants/:repoId",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "{role}: as PUT /reach/teams/:teamId/grants/:repoId, the team by its slug (an org owner).",
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/team-slugs/:slug/grants/:repoId",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "As DELETE /reach/teams/:teamId/grants/:repoId, the team by its slug (an org owner). 404 no such team.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/team-slugs/:slug/repos",
    accepts: [principal],
    subrequests: 0,
    summary:
      "A team's repositories by id (?after=<repoId>&limit= ≤100), each with its facts and the team's role (api's GET /orgs/:org/teams/:team_slug/repos). A principal inside only: anyone else, and an unknown slug, 404.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/repos/:repoId/teams",
    // api asks for its caller on their seal (reach), or for a site administrator's backup (admin).
    accepts: [principal, service(["api"], "reach"), service(["api"], "admin")],
    subrequests: 1,
    summary:
      "A page of the teams granted a repository, by team id (?after, ?limit ≤100), with their roles and next (a repository maintainer, or a site administrator's backup through api).",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/repos/:repoId/grants",
    // api asks for its caller on their seal (reach), or for a site administrator's backup (admin).
    accepts: [principal, service(["api"], "reach"), service(["api"], "admin")],
    subrequests: 1,
    summary:
      "A page of a repository's direct grants as they hold now, by account id (?after, ?limit ≤100): {grants: [{accountId, role, refs, paths, giverRoot}], next}, a row a live withdrawal takes left out and one it caps at its cap, for its export (a repository admin, or a site administrator's backup through api).",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/repos/:repoId/shut-out",
    // api asks for its caller on their seal (reach), or for a site administrator's backup (admin).
    accepts: [principal, service(["api"], "reach"), service(["api"], "admin")],
    subrequests: 1,
    summary:
      "A page of the agents shut out of a repository, by account id (?after, ?limit ≤100): {accountIds, next}, for its export (a repository admin, or a site administrator's backup through api).",
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/access/:repoId",
    accepts: [service(["api"], "acceptance")],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "Direct grants in bulk (≤100) at once, in one transaction: acceptance's writers and readers. Another owner's agent's home is learned first, from the directory in one read (none when every one is held), so the grant reaches its lists. No invitations. Idempotent.",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/access/:repoId/:accountId",
    accepts: [principal],
    // The directory twice: an agent's home, and its path where this Tenant doesn't hold its tree.
    subrequests: 2 + TOLD_AT_ONCE,
    summary:
      "A direct grant (a repository admin): an agent, an org member, or a change to a person's grant; a person new to it is invited instead (422). `refs` or `paths` left out stays as it is; null lifts it. It replaces an invitation they have waiting here, and starts from its limits. 200 {role, refs, paths}, the grant in force. The grant is an outbox item to the grantee's home; another owner's agent's home is read from the directory once (1). Or a token with agents: write for this organization, its person an owner: up to maintain, on a repository it names, for the organization's own agent whose grant fits inside it and who isn't an admin there.",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/restore/base",
    accepts: [service(["api"], "admin")],
    subrequests: TOLD_AT_ONCE,
    summary:
      "An organization's base role restored from a backup, or set on one a site administrator made (a site administrator, whom api has asked auth about), with no owner asked. Bumps the epoch.",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/restore/:repoId/:accountId",
    accepts: [service(["api"], "admin")],
    subrequests: 2 + TOLD_AT_ONCE,
    summary:
      "A direct grant restored from a backup (a site administrator, whom api has asked auth about): written as it was, with no invitation for a person new to the repository or another owner's agent. An agent's home is read from the directory once (1). With `role: null`, an agent shut out again, unless it has a grant here now; 400 for a person.",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/restore/agents/:accountId/all",
    accepts: [service(["api"], "admin")],
    // The directory once for the agent's home, once for its path where this Tenant doesn't hold its tree.
    subrequests: 2 + TOLD_AT_ONCE,
    summary:
      "\"All of <owner>'s repositories\" given back to one of this owner's agents from a backup (a site administrator, whom api has asked auth about): {role, giverRoot} as the backup had them, given now at the agent's path, no owner asked. 422 for anyone but this owner's own agent. 200 the row.",
    rows: { read: 40, written: 16 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/access/:repoId/:accountId",
    accepts: [principal],
    // The directory once for an agent's path where neither its row nor this Tenant holds it.
    subrequests: 3 + TOLD_AT_ONCE,
    summary:
      "Withdraw a direct grant and an invitation waiting here; a non-member's home is told in the request (1), so it's gone at once. From an agent, it's withdrawn from every agent it made too, in the same act: one mark at its path refuses the repository below it from the next request, and the queue deletes their rows a page at a time (MECHANISMS.md §2).",
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/agents/:accountId/like",
    accepts: [service(["repo"], "made-copy")],
    subrequests: 0,
    summary:
      "From an agent's home, as it's made by another agent: a page of its maker's collaborator rows here (≤25, from {after}, within {repos} or every one) given to it at its {path}, each at what its maker holds now, never over a row it has. {next}: the repository to go on after, or null (MECHANISMS.md §2).",
    rows: { read: 150, written: 220 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/agents/all",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "A page of the agents given \"all of <owner>'s repositories\" here, by account id (?after, ?limit ≤100), as each holds it now: {agents: [{accountId, role, giverRoot}], next}, for a site administrator's backup through api. A row a live withdrawal takes is left out, and one it caps carries its cap.",
    // A row each on the page (≤100), and the owner-wide marks over them.
    rows: { read: 110, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/agents/:accountId/all",
    accepts: [principal],
    subrequests: 0,
    summary:
      "An agent's \"all of <owner>'s repositories\" row here: {role, givenAt}, or null. Anyone inside the Tenant.",
    rows: { read: 4, written: 0 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/agents/:accountId/all",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "Give one of this owner's agents \"all of <owner>'s repositories\" at {role}, covering repositories made later: one row (the owner, on a full credential; never the agent itself). Lowered, the agents below it are capped in the same act (a mark), then their rows in pages. The directory once for its path where this Tenant doesn't hold its tree. 200 the row.",
    rows: { read: 40, written: 16 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/agents/:accountId/all",
    accepts: [principal],
    subrequests: TOLD_AT_ONCE,
    summary:
      'Take "all of <owner>\'s repositories" from an agent and from every agent below it, in the same act (one mark on every repository here), its own collaborator rows staying. 204.',
    rows: { read: 40, written: 16 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/assignable",
    accepts: [principal, service(["repo"], "reads")],
    subrequests: 0,
    summary:
      "Who an issue or pull request may be assigned to (?repoId=): ids, at most 500, for the directory to name. Empty for a reader outside the Tenant below triage: it names the org's members.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/people",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Who holds a role on a repository, by login, with each source (?repoId=&affiliation=all|direct|outside&after=&limit=): any reader but a public-only one (403), trimmed to direct grants and the owner outside the org.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/users",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The Users list (?after=&limit=), by login: the Tenant's person and agents, an org's members, and everyone with a direct grant here, each with its standing, its role on every repository, and up to 5 repositories where a grant gives more; for whoever is inside (an org's own agent too, never a member's), filtered to what a non-owner can see and to the viewer's token and grant.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/invitations",
    accepts: [principal],
    subrequests: 6,
    summary:
      "The Tenant's open invitations (?kind=org|repo&repoId=): an org owner sees all, a repository admin the repository's, an invitee their own, a person their agents', an owner of an org its agents'; each `answerable` or not. Invited agents' owners from the directory (1, for those not held); each other owning org asked whether the viewer owns it (1 each, at most 4: `omitted` past it).",
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/invitations",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Invite (an org owner, or a repository admin for a repository). `refs` or `paths` left out stays as the pending invitation, or the grant they hold, has it. An outbox item tells the invitee's home, delivered before the answer (1), so their list has it at once; another owner's agent the Tenant doesn't know has its home read from the directory first (1). A repository's invitation is told in the Inbox of whoever answers it, from the queue.",
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/invitations/:inviteId",
    accepts: [principal],
    subrequests: 4,
    summary:
      "Revoke an invitation, or decline it as the invitee or whoever answers for the invited agent: its person, or an owner of its organization (a directory read when the Tenant doesn't hold the agent, 1; the owning org's Tenant asked, 1). The invitee's home is told before the answer (1), so it's gone from their list at once.",
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/invitations/:inviteId/accept",
    accepts: [principal],
    subrequests: 4 + TOLD_AT_ONCE,
    summary:
      "Accept as the invitee, or for an agent as whoever answers for it: its person, or an owner of its organization (a directory read when the Tenant doesn't hold the agent, 1; the owning org's Tenant asked, 1). The invitation goes and the membership or grant is the invitee's, written in one transaction; the invitee's home is told before the answer (1), so their list and reach show it at once.",
  },
  // usage
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/reserve",
    accepts: [service(["repo"], "admit")],
    subrequests: 0,
    summary:
      "Hold bytes (and a repository's slot) before a push or an upload, in one transaction. 403 over-limit with the readable refusal.",
    rows: { read: 40, written: 6 },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/settle",
    accepts: [service(["repo"], "usage")],
    subrequests: 0,
    summary:
      "Settle a reservation, or apply a counter change (repack, create, delete), idempotent by id.",
    rows: { read: 20, written: 11 },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/ci/admit",
    accepts: [service(["repo"], "admit")],
    subrequests: 0,
    summary:
      "May a new CI dispatch start: 403 over-limit past the period's minutes. A running one is never stopped.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/minutes/admit",
    accepts: [service(["repo"], "admit")],
    subrequests: 0,
    summary:
      "May an agent's container start: 403 over-limit past the period's minutes, which it shares with CI. One running is never stopped.",
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/ci/charge",
    accepts: [service(["repo"], "usage")],
    subrequests: 0,
    summary:
      "Charge CI seconds once per key, in their period. The 80% and 100% notices go out through notify, once a period each.",
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/engine",
    accepts: [service(["repo"], "usage")],
    subrequests: 0,
    summary: "Record engine time per push (for the operator; never limited).",
  },
  {
    aspect: "usage",
    method: "GET",
    path: "/usage",
    accepts: [service(["auth", "repo"], "usage"), principal],
    subrequests: 0,
    summary:
      "Limits, counters and warnings: for Account's billing, Repo's view (its administrators' plan warnings), or the owner (an org's owners).",
    rows: { read: 10, written: 0 },
  },
  // projects (GitHub's Projects: src/projects)
  {
    aspect: "projects",
    method: "GET",
    path: "/projects/standing",
    accepts: [principal],
    subrequests: 0,
    summary:
      "{standing: owner | member | outside}: who the caller is to this owner, as its Tenant judges its own people (a person and their agents own theirs; an org's owners own it, its members by isInside). A Project's roles start from it.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/projects/standing",
    // mcp's projects tool, on the caller's seal: whether its private Projects show.
    accepts: [anonymous, principal, service(["mcp"], "projects")],
    subrequests: 0,
    summary:
      "{repos: number[] (≤ 1000)} → Projects.StandingAnswer: the caller's standing, as GET /projects/standing's; an agent's cap on what a collaborator's role gives it, by its grant's and token's organization_projects; and which of those repositories (a Project's items') the caller reads here, as GET /reach/role judges it, an agent's chain, grant and token narrowing it; signed out, the public ones. A repository not this Tenant's isn't read here. A Project redacts an item whose repository isn't in it.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/projects",
    accepts: [principal],
    subrequests: 3,
    summary:
      "{title, ownerLogin}: createProjectV2, for anyone inside. The directory numbers it (1), the Project is made (1), and on a failure there its row goes again (1). 201 Projects.ProjectVal; 404 for one outside.",
  },
  // issue types (GitHub's: an organization's)
  {
    aspect: "issue-types",
    method: "GET",
    path: "/issue-types",
    accepts: [
      anonymous,
      principal,
      service([...FRONTS, "repo"], "issue-types"),
    ],
    subrequests: 0,
    summary:
      "The organization's issue types, oldest first (at most 25), to anyone: a public repository's issues show theirs. [] for a person's Tenant.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issue-types",
    method: "POST",
    path: "/issue-types",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{name, is_enabled, description?, color?}: a new issue type (an owner of the organization). 201 with it; 422 for a name taken or past 25.",
  },
  {
    aspect: "issue-types",
    method: "PUT",
    path: "/issue-types/:typeId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{name, is_enabled, description?, color?}: the issue type replaced whole, as GitHub's PUT (an owner of the organization).",
  },
  {
    aspect: "issue-types",
    method: "DELETE",
    path: "/issue-types/:typeId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The issue type deleted (an owner of the organization): an issue that carried it carries none. 204.",
  },
  // places
  {
    aspect: "places",
    method: "POST",
    path: "/places",
    accepts: [service(["repo"], "places")],
    subrequests: 0,
    summary:
      "What a holder (a repository for its CI jobs, or an agent's session) has running and wants to start, {kind, holder, holds, wants}: renews, gives back and takes places in one call. {granted, places, taken, until}. What isn't granted waits its turn, and is told when a place is free.",
  },
  {
    aspect: "places",
    method: "PUT",
    path: "/places",
    accepts: [service(["api"], "places")],
    subrequests: 0,
    summary:
      "The operator's number of jobs or sessions at once for this payer, {kind, places}; null goes back to the default, 20. What runs goes on. The state, as GET.",
  },
  {
    aspect: "places",
    method: "GET",
    path: "/places",
    accepts: [service(["api", "repo"], "places"), principal],
    subrequests: 0,
    summary:
      "Jobs and sessions at once: {job, session}, each {places, taken, waiting}. For the owner (an org's owners), or a front showing why something waits.",
  },
  // feed
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/pull",
    accepts: [principal, service(["repo"], "reads")],
    subrequests: 1,
    summary:
      "One page ranked for the reader (?kind=&cursor=&limit=), scanning ≤2,000 rows, with the reader's (sig, epoch).",
  },
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/head",
    accepts: [principal, service(["repo"], "head")],
    subrequests: 1,
    summary:
      "(seq, at, epoch): what the merge's head cache holds. A principal must be inside the Tenant (404 otherwise): it says when a private org last acted.",
  },
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/events",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The home's own and pushed events, paged (?cursor=&limit=&actorId=); 410 cursor-gone outside the window.",
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/listing",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The owner's listing rows (MECHANISMS.md §1), ?sort=tree|changed|status|incident|machine&below=<id or name>&ready=1&creator=<id or name>&cause=&about=&repo=<id>&after=&limit≤100: one index range of at most limit + 1 rows, and below's or creator's own (status: the live agents, the one that spoke last first; with creator, those it made, and their total; machine: those with a machine by id, or one repository's, MECHANISMS.md §8). Whoever reads the Tenant's people; each row's status only for a reader of the agent's statuses (statusWithheld otherwise).",
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/home",
    accepts: [principal],
    subrequests: 1,
    // GET /agents/incidents and GET /agents/spend together: 63 read with 300 agents, each a lead
    // spending on all nine days (listing.test, "keeps Home's reads").
    rows: { read: 70, written: 0 },
    summary:
      "Home's reads 1 and 2 in one call: {incidents, spend}, as GET /agents/incidents and GET /agents/spend?at= answer them, at the two's rows together. Whoever reads the Tenant's people.",
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/incidents",
    accepts: [principal],
    subrequests: 1,
    // 46 read with 300 agents stopped by 30 causes (listing.test).
    rows: { read: 50, written: 0 },
    summary:
      "What stopped the owner's agents that nobody chose, by cause and what it's about (MECHANISMS.md, Home, read 1): the 20 with most agents, how many there are and how many agents they stopped. 2 rows each and 2 more, whatever the team's size. Whoever reads the Tenant's people.",
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/spend",
    accepts: [principal],
    subrequests: 1,
    // 21 read with 300 leads spending on all nine days (listing.test): 17 for the spend itself.
    rows: { read: 25, written: 0 },
    summary:
      "Home, read 2: ?at=<2 to 9 rising instants on quarter hours>: the team's spend in each day between them, its last hour, the money left of its agents' budgets and how many made by a person have none, since when it's counted, and the leads (the agents a person made that spent most in the nine days kept, or where only one of them spent, those right below it; ≤15), each with its days. One row for the team and one for each lead, its listing row, whatever the team's size. Whoever reads the Tenant's people.",
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/listing/rows",
    // auth's agent lists: their order and tree are auth's, each one's state is here.
    accepts: [principal, service(["auth"], "listing")],
    subrequests: 1,
    summary:
      "The listing rows of ?ids= (≤100), one primary-key read each, in the order asked; one this Tenant isn't home to is left out. Statuses as /agents/listing; always withheld from a service.",
  },
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/agents",
    // mcp's `agents`, for where each one's newest session stands.
    accepts: [principal, service(["mcp"], "status")],
    subrequests: 1,
    summary:
      "Per-agent activity counts, for the agents page: the owner's, and an org's members' (read-only).",
  },
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/agents/now",
    // mcp's `agents`, for where each one's newest session stands.
    accepts: [principal, service(["mcp"], "status")],
    subrequests: 0,
    summary:
      "Where each of ?ids= (at most 100) stands now, its newest session moment or null when none is known, for whoever reads its statuses: itself, its chain, the Tenant's owners (StatusOps.requireAgent). One it may not read is in `refused`, never shown as no session.",
  },
  // reviews
  {
    aspect: "reviews",
    method: "GET",
    path: "/reviews",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Pull requests and issues (?filter=&state=&repoId=&cursor=&limit=), newest update first; a search's qualifiers narrow them (?authorId=&involvedId=&noAssignee=true&requestedId=&mentionedId=&commenterId=&involvesId=&ownerId=&labels=<JSON groups of names>&noLabel=true&parent=&type=&hasParent=&typed=&subIssues=&merged=&draft=&comments=a..b&updated=a..b&created=a..b&closed=a..b&mergedAt=a..b), and ?count=1 counts a first page's matches (at most 1,000).",
  },
  // views
  {
    aspect: "views",
    method: "POST",
    path: "/views/receive",
    accepts: [service(["repo"], "views")],
    subrequests: 0,
    summary:
      "Ordered items from another Tenant's outbox, applied once each. Answers {applied} or {resendFrom}.",
    rows: { read: 10, written: 12 },
  },
  {
    aspect: "views",
    method: "POST",
    path: "/views/hide",
    accepts: [principal],
    subrequests: 1,
    summary: "Hide an item, at the reader's own home only.",
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/invitations",
    accepts: [principal],
    subrequests: 3,
    summary:
      "At the principal's home: the invitations it has received from other Tenants, unexpired, oldest first, ≤100 a page with `cursor`. Each names its tenantId, where it's accepted or declined. With ?accountId=, an agent's homed here, for whoever answers for it (its person, or an owner of its org: the agent's owner from the directory, 1; the org's Tenant asked, 1); anyone else 404.",
  },
  {
    aspect: "stops",
    method: "GET",
    path: "/stops/:accountId",
    accepts: [principal],
    subrequests: 20,
    summary:
      "What an agent had going, at its home, while it's stopped, revoked or retired: {done, merging, pulls, running, runs}: how many pull requests it had set to merge by themselves, none of which will, and how many CI runs it had started haven't ended yet (at most 20 of each named), from the 20 repositories it last worked in, each asked (GET /agent-work/:agentId). `done` is false when it worked in more, or one didn't answer. For the agent, anyone in the chain the home keeps, or the Tenant's owners; the reader re-checks that it reads the repositories named. 404 for an agent that isn't stopped.",
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/repos",
    accepts: [principal],
    subrequests: 0,
    summary:
      "An agent's or the Tenant's person's repositories, at the home (?accountId=&after=&limit=): the home's with the role it acts with (an agent's capped by the chain the home keeps), and its direct grants elsewhere with the role as granted. An agent's for the agent, anyone in that chain, or the Tenant's owners; a person's for anyone signed in, where anyone but the person and their agents sees only the home's they can see and the public ones elsewhere. Not what an org's membership reaches.",
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/activity",
    accepts: [principal],
    subrequests: 0,
    summary:
      "An agent's activity, at its home (?accountId=&kinds=&cursor=&limit=; kinds: comma-separated, at most 20, each its own index range): every event it acted in at any Tenant, newest first, from the last 90 days (retainedSince); for the agent, anyone in the chain the home keeps, or the Tenant's owners.",
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/sources",
    accepts: [principal, service(["repo"], "reads")],
    subrequests: 1,
    summary:
      "The orgs the home reads, with their (sig, epoch) and the home account's role in each.",
  },
  {
    aspect: "views",
    method: "PUT",
    path: "/views/sources/:sourceId",
    accepts: [principal, service(["repo"], "reads")],
    subrequests: 1,
    summary: "Record the (sig, epoch) a source answered, after a miss.",
  },
  // timeline
  {
    aspect: "timeline",
    method: "POST",
    path: "/timeline/messages",
    accepts: [service(["repo"], "timeline")],
    subrequests: 0,
    summary:
      "The Inbox's outbox: messages its owner's agents sent or received, whole, at most 20, each kept once for its agent (by message, agent and direction), and at most 20 it heard (`heard`: its session acknowledged it). One for an account that isn't an agent homed here is left out.",
    rows: { read: 30, written: 15 },
  },
  {
    aspect: "timeline",
    method: "GET",
    path: "/timeline",
    accepts: [principal, service(FRONTS, "timeline")],
    subrequests: 1,
    summary:
      "One list, newest first, of what an agent said (statuses), was told and told others (messages, whole) and pushed (?accountId=; ?creatorId= for the agents an account made here; ?agentIds= for a set, leaving out any the caller doesn't read; ?all=1 for every agent here, for its owners; several at most 100; &kinds=message,status,push&before=&limit=, at most 100), for whoever reads its statuses. ?with= narrows one agent's to its messages with one account, which that account may read. &told=steering keeps only the messages that steer it (received from a person or its chain); one agent's whole read also counts the steering notes it hasn't heard (`unheard`) and carries its newest status, however far back (`latest`, null where it removed it), and the newest of each agent it made (`made`, at most 20). Pushes are the views' 90 days; the front leaves out repositories its caller doesn't read.",
  },
  // status
  {
    aspect: "status",
    method: "POST",
    path: "/statuses",
    accepts: [principal, service(FRONTS, "status")],
    subrequests: 1,
    summary:
      "An agent says what it's on, at its home: {text, issue, copies}, its own words with the issue they're for (or null) and the other repositories they name that are to have a copy (ids, at most 4), with who, when and (on a session's own token) the session added. 201 the status. 403 for anyone but an agent, 404 for one homed elsewhere.",
    rows: { read: 20, written: 12 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses",
    accepts: [principal, service(FRONTS, "status")],
    subrequests: 1,
    summary:
      "Statuses, newest first (?before=&limit=, at most 100): an agent's (?accountId=), for itself, its chain or the Tenant's owners; those of the agents an account made (?creatorId=), for it, whoever reads it, or the owners; or every agent's here, for the owners. 403 on a person's token narrowed to some repositories.",
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/:id",
    accepts: [principal, service(FRONTS, "status")],
    subrequests: 1,
    summary:
      "One status, for whoever reads its agent's; 404 otherwise. Ids are this Tenant's own.",
  },
  {
    aspect: "status",
    method: "DELETE",
    path: "/statuses/:id",
    accepts: [
      principal,
      service(FRONTS, "status"),
      service(["repo"], "status"),
    ],
    subrequests: 5,
    summary:
      "Remove one: its words go, here and in each repository given a copy (≤5), and who removed it and when stay. The agent that said it, or the Tenant's owners. From one of those repositories (?repoId=&by=&at=), which has judged it: here and in the others (≤4). 204, also when it's already removed.",
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/latest",
    accepts: [principal, service(FRONTS, "status")],
    subrequests: 1,
    summary:
      "Agents, whoever spoke last first and then those that never have, each with the newest thing it said or null (?creatorId=&after=&limit=, at most 100): the agents an account made, or every agent here, for whoever reads those statuses. ?repoId= adds when each last acted there; the front has judged its viewer reads that repository.",
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/newest",
    // A front only, acting on its caller's seal or for a stranger: the repositories it answers are
    // ids the caller may not read, which only the front, asking each as the caller, may hold.
    accepts: [service(FRONTS, "newest-status")],
    subrequests: 1,
    summary:
      "The newest thing an agent said that the caller may read (?accountId=): judged here from the caller's seal, {reads: true, status} (its newest, or null where it said nothing or removed it) for whoever reads its statuses; for anyone else, {reads: false, named: [{repoId, statusId}]}, the repositories its newest 10 statuses named, at most 4, newest first, each with the newest status that named it, ids only, for the front to ask each as the caller for that status.",
    rows: { read: 40, written: 0 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/around",
    accepts: [service(["mcp"], "status")],
    subrequests: 0,
    summary:
      "The agent acting: the newest thing it said, who made it, the agents that account made beside it and the ones it made, each with the newest thing it said or null (at most 40 a group, and a count that stops at 1,000). 404 for anyone but an agent homed here. Statuses may name repositories the agent can't read: the front leaves those out.",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/since",
    accepts: [service(["mcp"], "status")],
    subrequests: 0,
    summary:
      "The agent acting: the newest thing it said, or null, and what it did since wherever it acted, newest first (at most 20, and whether there's more). For githost's plugin, which asks whether the status still holds. 404 for anyone but an agent homed here.",
  },
  {
    aspect: "waiting",
    method: "GET",
    path: "/waiting",
    accepts: [service(["mcp"], "status")],
    subrequests: 0,
    summary:
      "The agent acting: what it's waiting on that this Tenant holds, one of each kind (a review, a check or a merge on its open pull requests, an unanswered mention or message of the last day), and whether only people can move it. For the goal check githost's plugin makes at a turn's end. 404 for anyone but an agent homed here.",
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/beside",
    accepts: [service(["mcp"], "status")],
    subrequests: 0,
    summary:
      "What the agents the acting agent's maker made said, newest first (?before=&limit=, at most 100). 404 for anyone but an agent homed here. The front leaves out those about repositories the agent can't read.",
  },
];

export { KEY_REPOS, TENANT_ROUTES };
