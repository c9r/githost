// The Tenant Domain's typed client (backend-client): one function per route in tenant-routes.ts,
// each one DO subrequest. The caller mints the seal for the route's purpose (tenant-routes.ts names
// it) and passes it as `access.token`; a principal's route takes the principal's seal.

import {
  pathSegment as seg,
  queryString as query,
  skipOf,
} from "../client-url.ts";
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import type { CodeVersion } from "@githost/lib/code-version";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import type * as Audit from "@githost/lib/audit";
import type * as Directory from "./directory/directory.ts";
import type * as Feed from "./feed/feed.ts";
import type * as Listing from "./listing/listing.ts";
import type * as Ingest from "./ingest/ingest.ts";
import type * as IssueTypes from "./issue-types/issue-types.ts";
import type * as Projects from "../projects/projects.ts";
import type * as Reach from "./reach/reach.ts";
import * as DirectoryNarrow from "./directory/directory-narrow.ts";
import * as ReviewsNarrow from "./reviews/reviews-narrow.ts";
import type * as Reviews from "./reviews/reviews.ts";
import type * as Status from "./status/status.ts";
import type * as Tenant from "./tenant.ts";
import { objectName } from "./tenant.ts";
import type * as Places from "./places/places.ts";
import type * as Usage from "./usage/usage.ts";
import type * as Stops from "./stops/stops.ts";
import type * as Timeline from "./timeline/timeline.ts";
import type * as Views from "./views/views.ts";
import type * as Waiting from "./waiting/waiting.ts";

type Method = "GET" | "POST" | "PUT" | "DELETE";

/** One call to the Tenant at `ref`; a non-2xx answer is thrown as the HttpError it carries. */
async function callTenant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.TenantDomain.getByName(objectName(ref));
  const response = await fetchDomain(stub, "https://tenant.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

// tenant

/**
 * `POST /` (auth `construct`). 409 `constructed` once it exists; 400 `wrong-tenant` when the body
 * names another object; 422 `first-owner` when an org has no first owner (and isn't `ownerless`)
 * or a person has one.
 */
async function createTenant(
  access: Tenant.DomainAccess,
  body: Tenant.Construct,
): Promise<Tenant.Val> {
  return (await callTenant(access, body, "POST", "/", body)).json<Tenant.Val>();
}

/** `GET /` (a principal, or auth or repo `tenant`): the entity, and an org's base role. */
async function getTenant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Tenant.Answer> {
  return (await callTenant(access, ref, "GET", "/")).json<Tenant.Answer>();
}

/** `DELETE /` (auth `delete`). Idempotent. */
async function deleteTenant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/");
}

/**
 * `GET /version` (anyone): which upload of the repo Worker the object runs. Undefined where it
 * answers 404: its code is older than the route, so not this deploy's.
 */
async function getTenantVersion(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<CodeVersion | undefined> {
  try {
    return await (
      await callTenant(access, ref, "GET", "/version")
    ).json<CodeVersion>();
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return undefined;
    throw error;
  }
}

// ingest

/** `POST /replication/deliver` (auth or repo `replication`): ≤ MAX_DELIVER_EVENTS from one stream. */
async function deliverToTenant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Ingest.DeliverBody,
): Promise<Ingest.DeliverAnswer> {
  return (
    await callTenant(access, ref, "POST", "/replication/deliver", body)
  ).json<Ingest.DeliverAnswer>();
}

// directory

/**
 * `GET /directory/repos` (signed out, a principal, or auth `list`). 400 `contract` for a cursor
 * from another sort or direction.
 */
async function listTenantRepos(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Directory.ListReposQuery,
): Promise<Directory.ListReposAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/directory/repos" +
        query({
          sort: q.sort,
          direction: q.direction,
          ownerId: q.ownerId,
          cursor: q.cursor,
          limit: q.limit,
          skip: skipOf(q),
          privacy: q.privacy ?? null,
          fork: q.fork === undefined ? null : String(q.fork),
        }),
    )
  ).json<Directory.ListReposAnswer>();
}

/** `POST /directory/repos/by-name` (a principal, or repo `resolve`). */
async function tenantReposByName(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Directory.ByNameBody,
): Promise<Directory.ByNameAnswer> {
  return (
    await callTenant(access, ref, "POST", "/directory/repos/by-name", body)
  ).json<Directory.ByNameAnswer>();
}

/** `GET /directory/repos/shown` (repo `shown`): which of at most 100 repositories are public, and which of those show everyone what agents say about them. */
async function shownTenantRepos(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  ids: readonly number[],
): Promise<Directory.ShownAnswer> {
  const path = "/directory/repos/shown?ids=" + ids.join(",");
  return await (
    await callTenant(access, ref, "GET", path)
  ).json<Directory.ShownAnswer>();
}

/** `GET /directory/repos/:repoId/agents` (repo `shown`): which of at most 100 agents have a role there. */
async function tenantAgentsWithRole(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  ids: readonly number[],
): Promise<readonly number[]> {
  const path =
    "/directory/repos/" + String(repoId) + "/agents?ids=" + ids.join(",");
  return (
    await (
      await callTenant(access, ref, "GET", path)
    ).json<Directory.WithRoleAnswer>()
  ).agents;
}

/** `GET /directory/search` (a principal). */
async function searchTenantRepos(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Directory.SearchQuery,
): Promise<Directory.SearchAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/directory/search" +
        query({
          q: q.q,
          ...(q.narrow === undefined
            ? {}
            : DirectoryNarrow.searchParams(q.narrow)),
          cursor: q.cursor,
          limit: q.limit,
        }),
    )
  ).json<Directory.SearchAnswer>();
}

/** `DELETE /directory/repos/:repoId` (repo `unlist`). 204 also when already gone. */
async function unlistTenantRepo(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  cause: Audit.Cause | null,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/directory/repos/" + seg(repoId), {
    cause,
  });
}

/** `POST /audit/copies` (repo `audit`): 204, the copies already here included. */
async function keepTenantAudit(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Audit.CopiesBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/audit/copies", body);
}

/** `GET /audit`: a page of the audit log, newest first (an owner, or api's `admin`). */
/** `GET /ingest/refused` (S(api, admin)): the events this Tenant refused and keeps, a page. */
async function listTenantRefused(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: { readonly after: string | null; readonly limit: number | null },
): Promise<unknown> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/ingest/refused" + query({ after: q.after, limit: q.limit }),
    )
  ).json<unknown>();
}

/** `POST /ingest/replay` (S(api, admin)): a refused event applied again; whether it applied. */
async function replayTenantRefused(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: { readonly stream: unknown; readonly seq: unknown },
): Promise<unknown> {
  return (
    await callTenant(access, ref, "POST", "/ingest/replay", body)
  ).json<unknown>();
}

async function listTenantAudit(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: {
    readonly before: number | null;
    readonly limit: number;
    readonly what: string | null;
    readonly why: string | null;
  },
): Promise<Audit.Page> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/audit" +
        query({
          before: q.before,
          limit: q.limit,
          what: q.what,
          why: q.why,
        }),
    )
  ).json<Audit.Page>();
}

/** `POST /directory/accounts/which` (repo `accounts` only: it answers who's held here). */
async function tenantAccountsWhich(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Directory.AccountsBody,
): Promise<Directory.AccountsAnswer> {
  return (
    await callTenant(access, ref, "POST", "/directory/accounts/which", body)
  ).json<Directory.AccountsAnswer>();
}

// reach

/** `GET /reach/role` (repo `authorize`). 400 `chain-too-long` past MAX_CHAIN. */
async function tenantRole(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.RoleQuery,
): Promise<Reach.RoleAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/role" +
        query({
          repoId: q.repoId,
          accountId: q.accountId,
          chain: q.chain.join(","),
          homeId: q.homeId,
          asker: q.asker ?? null,
        }),
    )
  ).json<Reach.RoleAnswer>();
}

/**
 * `GET /reach/grants/:accountId` (repo `authorize`): an agent's grant and its version at its home.
 * 404 when the home holds none: refuse the agent (fail closed).
 */
async function tenantGrant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<Reach.GrantAnswer> {
  return (
    await callTenant(access, ref, "GET", "/reach/grants/" + seg(accountId))
  ).json<Reach.GrantAnswer>();
}

const keyQuery = (q: Reach.KeyQuery): string =>
  query({ repoId: q.repoId, accountId: q.accountId, homeId: q.homeId });

/** `GET /reach/key-standing` (repo `authorize`), at the repository's payer's. */
async function tenantKeyStanding(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.KeyQuery,
): Promise<Reach.KeyStanding> {
  return (
    await callTenant(access, ref, "GET", "/reach/key-standing" + keyQuery(q))
  ).json<Reach.KeyStanding>();
}

/** `GET /reach/key-grant` (repo `authorize`), at the agent's home. */
async function tenantKeyGrant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.KeyQuery,
): Promise<Reach.KeyGrant> {
  return (
    await callTenant(access, ref, "GET", "/reach/key-grant" + keyQuery(q))
  ).json<Reach.KeyGrant>();
}

/** `GET /reach/key-saver` (repo `authorize`), at the home of the agent that saved a key. */
async function tenantKeySaver(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.KeySaverQuery,
): Promise<Reach.KeySaverAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/key-saver" + query({ accountId: q.accountId, above: q.above }),
    )
  ).json<Reach.KeySaverAnswer>();
}

/** `PUT /reach/agent-keys/:accountId` (repo `authorize`), at the agent's home. */
async function tenantNoteAgentKeys(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  repoId: number,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/reach/agent-keys/" + seg(accountId), {
    repoId,
  });
}

/** `GET /reach/agent-keys/:accountId` (a front's or auth's `reach`), at the agent's home. */
async function tenantAgentKeys(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<Reach.AgentKeys> {
  return (
    await callTenant(access, ref, "GET", "/reach/agent-keys/" + seg(accountId))
  ).json<Reach.AgentKeys>();
}

/** `GET /reach/agent-keys/:accountId/uses` (a principal who may read the agent's pages), at its home. */
async function tenantAgentKeyUses(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  after: number | null = null,
): Promise<Reach.AgentKeyUses> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/agent-keys/" + seg(accountId) + "/uses" + query({ after }),
    )
  ).json<Reach.AgentKeyUses>();
}

/** `GET /reach/compare` (auth `role-compare`): one page of the two rules compared. */
async function compareTenantRoles(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  from: Reach.ComparedTo,
): Promise<Reach.RoleComparison> {
  const path =
    "/reach/compare?agentId=" +
    String(from.agentId) +
    "&repoId=" +
    String(from.repoId);
  return (
    await callTenant(access, ref, "GET", path)
  ).json<Reach.RoleComparison>();
}

/** `POST /reach/members/which` (auth `members`, or a principal). 422 `too-many-ids` past MAX_WHICH. */
async function tenantMembersWhich(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.WhichBody,
): Promise<Reach.WhichAnswer> {
  return (
    await callTenant(access, ref, "POST", "/reach/members/which", body)
  ).json<Reach.WhichAnswer>();
}

/** `POST /reach/access/:repoId` (api `acceptance`): direct grants in bulk, at once. Idempotent. */
async function bulkTenantAccess(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  body: Reach.BulkAccessBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/reach/access/" + seg(repoId), body);
}

/** `POST /reach/roles` (repo `authorize`): each pair's role on this Tenant's repositories. */
async function tenantRoles(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.RolesBody,
): Promise<Reach.RolesAnswer> {
  return (
    await callTenant(access, ref, "POST", "/reach/roles", body)
  ).json<Reach.RolesAnswer>();
}

/** `GET /reach/mentioned` (api or web `reach`, on the viewer's seal). 400 `chain-too-long` past MAX_CHAIN. */
async function tenantMentioned(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.MentionedQuery,
): Promise<Reach.MentionedAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/mentioned" +
        query({
          repoId: q.repoId,
          agentId: q.agentId,
          chain: q.chain.join(","),
        }),
    )
  ).json<Reach.MentionedAnswer>();
}

/** `POST /reach/teams/which` (repo `teams`): slugs to the org's team ids. 422 `too-many-slugs`. */
async function tenantTeamsWhich(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.TeamsWhichBody,
): Promise<Reach.TeamsWhichAnswer> {
  return (
    await callTenant(access, ref, "POST", "/reach/teams/which", body)
  ).json<Reach.TeamsWhichAnswer>();
}

/**
 * `POST /reach/teams/expand` (repo `teams`): whom ≤10 named teams hold between them now, a
 * page of ≤100 after `after`, when the writer is the org's member. 422 `too-many-slugs`.
 */
async function expandTenantTeams(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.TeamsExpandBody,
): Promise<Reach.TeamsExpandAnswer> {
  return (
    await callTenant(access, ref, "POST", "/reach/teams/expand", body)
  ).json<Reach.TeamsExpandAnswer>();
}

/** `GET /reach/approvers` (repo `authorize`): the people who administer the repository, by id. */
async function tenantApprovers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  except: number | null,
): Promise<Reach.ApproversAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/approvers" +
        query({ repoId, ...(except === null ? {} : { except }) }),
    )
  ).json<Reach.ApproversAnswer>();
}

/** `GET /reach/assignable` (a reader of the repository, or repo `reads` on its seal): ids only. */
async function tenantAssignable(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
): Promise<Reach.AssignableAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/assignable" + query({ repoId }),
    )
  ).json<Reach.AssignableAnswer>();
}

/** A page by id: where it resumes, its size, and what a numbered page passes over. */
const pageOf = (q: Reach.PageQuery): string =>
  query({ after: q.after, limit: q.limit, skip: skipOf(q) });

/** `GET /reach/members` (a principal inside): with `role`, only owners or only members. */
async function listTenantMembers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.MembersQuery,
): Promise<Reach.MembersAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/members" +
        query({
          after: q.after,
          limit: q.limit,
          skip: skipOf(q),
          role: q.role,
          sort: q.sort === "login" ? q.sort : null,
          cursor: q.cursor ?? null,
        }),
    )
  ).json<Reach.MembersAnswer>();
}

/** `PUT /reach/members/:accountId` (an org owner). 409 `last-owner`, 422 `not-a-user`. */
async function putTenantMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  body: Reach.MemberPut,
): Promise<Reach.Member> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/members/" + seg(accountId),
      body,
    )
  ).json<Reach.Member>();
}

/**
 * `PUT /reach/members/:accountId/restore` (S(api, admin)): a member restored from a backup, with
 * no invitation. 409 `last-owner`, 422 `not-a-user`.
 */
async function restoreTenantMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
  body: Reach.MemberPut,
): Promise<Reach.Member> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/members/" + seg(accountId) + "/restore",
      body,
    )
  ).json<Reach.Member>();
}

/**
 * `PUT /reach/owners/:accountId` (S(api or web, admin)): an owner named for an organization nobody can run.
 * 409 `has-owner`, 422 `not-a-user`.
 */
async function nameTenantOwner(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<Reach.Member> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/owners/" + seg(accountId),
      null,
    )
  ).json<Reach.Member>();
}

/** `POST /reach/owners/tell` (S(api or web, admin)): its owners written to the directory now. */
async function tellTenantOwners(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<void> {
  await callTenant(access, ref, "POST", "/reach/owners/tell", null);
}

/** `DELETE /reach/members/:accountId` (an org owner, or the member leaving). 409 `last-owner`. */
async function deleteTenantMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/reach/members/" + seg(accountId));
}

/** `PUT /reach/base` (an org owner). */
async function putTenantBase(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.BasePut,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/reach/base", body);
}

/** `GET /reach/teams` (a principal). */
async function listTenantTeams(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.PageQuery,
): Promise<Reach.TeamsAnswer> {
  return (
    await callTenant(access, ref, "GET", "/reach/teams" + pageOf(q))
  ).json<Reach.TeamsAnswer>();
}

/** `PUT /reach/teams/:teamId` (an org owner, or the team's maintainer). */
async function putTenantTeam(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  body: Reach.TeamPut,
): Promise<Reach.Team> {
  return (
    await callTenant(access, ref, "PUT", "/reach/teams/" + seg(teamId), body)
  ).json<Reach.Team>();
}

/** `DELETE /reach/teams/:teamId` (an org owner). */
async function deleteTenantTeam(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/reach/teams/" + seg(teamId));
}

/**
 * `PUT /reach/teams/:teamId/members/:accountId` (an owner, or the team's maintainer): onto the team
 * as `role`, or its role set; no role adds a member, or keeps the role it has. The role it has now.
 * 422 `not-a-member`.
 */
async function putTenantTeamMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  accountId: number,
  role?: Reach.TeamRole,
): Promise<Reach.TeamRole> {
  const body: Reach.TeamMemberPut = role === undefined ? {} : { role };
  const answer = await (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/teams/" + seg(teamId) + "/members/" + seg(accountId),
      body,
    )
  ).json<Required<Reach.TeamMemberPut>>();
  return answer.role;
}

/** `DELETE /reach/teams/:teamId/members/:accountId` (an owner, or the team's maintainer). */
async function deleteTenantTeamMember(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  accountId: number,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/reach/teams/" + seg(teamId) + "/members/" + seg(accountId),
  );
}

/** `PUT /reach/teams/:teamId/grants/:repoId` (a repository admin). */
async function putTenantTeamGrant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  repoId: number,
  body: Reach.GrantPut,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "PUT",
    "/reach/teams/" + seg(teamId) + "/grants/" + seg(repoId),
    body,
  );
}

/** `DELETE /reach/teams/:teamId/grants/:repoId`. */
async function deleteTenantTeamGrant(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  repoId: number,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/reach/teams/" + seg(teamId) + "/grants/" + seg(repoId),
  );
}

/**
 * `PUT /reach/access/:repoId/:accountId` (a repository admin): a direct grant, a limit left out kept
 * as it is, and with `was`, refused (409 `access-changed`) where someone else changed the same part
 * since. Answers the grant in force.
 */
async function putTenantAccess(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  accountId: number,
  body: Reach.GrantChange,
): Promise<Reach.GrantPut> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/reach/access/" + seg(repoId) + "/" + seg(accountId),
      body,
    )
  ).json<Reach.GrantPut>();
}

/** `PUT /reach/restore/base` (S(api, admin)): an organization's base role, no owner asked. */
async function restoreTenantBase(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.BasePut,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/reach/restore/base", body);
}

/**
 * `PUT /reach/restore/:repoId/:accountId` (S(api, admin)): a grant restored from a backup, or with a
 * null role an agent shut out again.
 */
async function restoreTenantAccess(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  accountId: number,
  body: Reach.RestorePut,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "PUT",
    "/reach/restore/" + seg(repoId) + "/" + seg(accountId),
    body,
  );
}

/** `DELETE /reach/access/:repoId/:accountId`. */
async function deleteTenantAccess(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  accountId: number,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/reach/access/" + seg(repoId) + "/" + seg(accountId),
  );
}

/** `GET /reach/people` (a principal): who holds a role on a repository, by login, and through what. */
async function tenantPeople(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.PeopleQuery,
): Promise<Reach.PeopleAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/people" +
        query({
          repoId: q.repoId,
          affiliation: q.affiliation,
          after: q.after,
          limit: q.limit,
          skip: skipOf(q),
        }),
    )
  ).json<Reach.PeopleAnswer>();
}

/** `GET /reach/people/by-role` (a principal): Members' groups, highest role first, people before agents. */
async function tenantPeopleByRole(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.PeopleByRoleQuery,
): Promise<Reach.PeopleByRoleAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/people/by-role" +
        query({
          repoId: q.repoId,
          role: q.role === undefined ? null : (q.role ?? "none"),
          after: q.after,
          limit: q.limit,
        }),
    )
  ).json<Reach.PeopleByRoleAnswer>();
}

/**
 * `GET /reach/users` (whoever is inside): the Users list by login, each with where they stand and
 * the repositories a grant gives more on, filtered to what a non-owner can see.
 */
async function tenantUsers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.UsersQuery,
): Promise<Reach.UsersAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/users" + query({ after: q.after, limit: q.limit }),
    )
  ).json<Reach.UsersAnswer>();
}

/**
 * `GET /views/repos`, at the home: an agent's repositories (the agent, its chain, the Tenant's
 * owners) or the Tenant's person's (anyone signed in, filtered to what they see), the home's with
 * the role it acts with and the rest as granted (`effective` false).
 */
async function tenantAgentRepos(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Views.AgentReposQuery,
): Promise<Views.AgentReposAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/views/repos" +
        query({
          accountId: q.accountId,
          after: q.after,
          limit: q.limit,
        }),
    )
  ).json<Views.AgentReposAnswer>();
}

/** `POST /timeline/messages` (repo `timeline`, the Inbox's outbox), at the agents' home. */
async function tenantRecordMessages(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Timeline.RecordBody,
): Promise<Timeline.RecordAnswer> {
  return (
    await callTenant(access, ref, "POST", "/timeline/messages", body)
  ).json<Timeline.RecordAnswer>();
}

/** An agent's timeline read, or one account's agents' together (`creatorId`). */
type TenantTimelineAsk = Omit<Timeline.Query, "of" | "what"> & {
  /** Acts only of these `what`s; absent or empty for every act. */
  readonly what?: readonly string[];
} & (
    | {
        readonly accountId: number;
        readonly creatorId?: undefined;
        readonly all?: undefined;
      }
    | {
        readonly creatorId: number;
        readonly accountId?: undefined;
        readonly all?: undefined;
      }
    | {
        readonly all: true;
        readonly accountId?: undefined;
        readonly creatorId?: undefined;
      }
    | {
        /** A set of agents homed there (at most Timeline.MAX_AGENTS). */
        readonly agentIds: readonly number[];
        readonly accountId?: undefined;
        readonly creatorId?: undefined;
        readonly all?: undefined;
      }
  );

/**
 * `GET /timeline`, at the agent's home: what it said (statuses), was told and told others (messages)
 * and pushed, newest first. Whoever reads its statuses reads all of it; the account named in `with`,
 * only their conversation.
 */
async function tenantAgentTimeline(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: TenantTimelineAsk,
): Promise<Timeline.Page> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/timeline" +
        query({
          accountId: q.accountId ?? null,
          creatorId: q.creatorId ?? null,
          all: q.all === true ? 1 : null,
          agentIds: "agentIds" in q ? q.agentIds.join(",") : null,
          with: q.with,
          kinds: q.kinds.length === 0 ? null : q.kinds.join(","),
          what:
            q.what === undefined || q.what.length === 0
              ? null
              : q.what.join(","),
          told: q.steering ? "steering" : null,
          before: q.before,
          limit: q.limit,
        }),
    )
  ).json<Timeline.Page>();
}

/**
 * `GET /stops/:accountId`, at the home (the agent, its chain, the Tenant's owners): what an agent
 * has going, in the repositories it last worked in (a call each, ≤ 20). 404 when it isn't stopped,
 * revoked or retired.
 */
async function tenantStopLeft(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  accountId: number,
): Promise<Stops.Left> {
  return (
    await callTenant(access, ref, "GET", "/stops/" + seg(accountId))
  ).json<Stops.Left>();
}

/**
 * `GET /views/activity` (the agent, its chain, or the Tenant's owners), at the agent's home: what it
 * acted in at any Tenant, newest first, from `retainedSince`.
 */
async function tenantAgentActivity(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Views.ActivityQuery,
): Promise<Views.ActivityAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/views/activity" +
        query({
          accountId: q.accountId,
          kinds: q.kinds.length === 0 ? null : q.kinds.join(","),
          cursor: q.cursor,
          limit: q.limit,
        }),
    )
  ).json<Views.ActivityAnswer>();
}

/** `POST /statuses` (the agent acting), at its home: what it's on. */
async function sayTenantStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Status.Saying,
): Promise<Status.Val> {
  return (
    await callTenant(access, ref, "POST", "/statuses", body)
  ).json<Status.Val>();
}

/** `GET /statuses/:id` (as `GET /statuses`): one, by its id at this Tenant. */
async function getTenantStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  id: number,
): Promise<Status.Val> {
  return (
    await callTenant(access, ref, "GET", "/statuses/" + seg(id))
  ).json<Status.Val>();
}

/**
 * `GET /statuses/newest` (a front, for its caller), at the agent's home: its newest status to a
 * caller who reads them, or the repositories to ask instead (SaidClient.newest puts the two together).
 */
async function newestTenantStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  agentId: number,
): Promise<Status.Newest> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/statuses/newest" + query({ accountId: agentId }),
    )
  ).json<Status.Newest>();
}

/** `DELETE /statuses/:id` (the agent that said it, or its owner): its words go, here and in every repository given a copy. */
async function removeTenantStatus(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  id: number,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/statuses/" + seg(id));
}

/** The same from a repository given a copy (repo `status`), which has judged it: everywhere but there. */
async function removeTenantStatusFrom(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  id: number,
  from: Status.RemovedFrom,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/statuses/" +
      seg(id) +
      query({ repoId: from.repoId, by: from.by, at: from.at }),
  );
}

/** `GET /statuses` (who answers for the agents asked about), at their home: newest first. */
async function listTenantStatuses(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Status.ListQuery,
): Promise<Status.List> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/statuses" +
        query({
          accountId: q.of.kind === "agent" ? q.of.accountId : null,
          creatorId: q.of.kind === "creator" ? q.of.accountId : null,
          before: q.before,
          limit: q.limit,
        }),
    )
  ).json<Status.List>();
}

/**
 * `GET /statuses/around` (mcp, for the agent acting), at its home: what it and those around it last
 * said. The caller leaves out statuses about repositories the agent can't read.
 */
async function statusesAroundAgent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Status.Around> {
  return (
    await callTenant(access, ref, "GET", "/statuses/around")
  ).json<Status.Around>();
}

/** `GET /statuses/since` (mcp, for the agent acting), at its home: its last status and what it did since. */
async function statusSinceOfAgent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Status.Since> {
  return (
    await callTenant(access, ref, "GET", "/statuses/since")
  ).json<Status.Since>();
}

/** `GET /waiting` (mcp, for the agent acting), at its home: what it's waiting on there. */
async function waitingOfAgent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Waiting.Waiting> {
  return (
    await callTenant(access, ref, "GET", "/waiting")
  ).json<Waiting.Waiting>();
}

/** `GET /statuses/beside` (as `GET /statuses/around`): what its maker's agents said, newest first. */
async function statusesBesideAgent(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: { readonly before: number | null; readonly limit: number },
): Promise<Status.Beside> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/statuses/beside" + query({ before: q.before, limit: q.limit }),
    )
  ).json<Status.Beside>();
}

/** `GET /statuses/latest` (as `GET /statuses`): each agent with the newest thing it said, or null. */
async function latestTenantStatuses(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Status.LatestQuery,
): Promise<Status.LatestPage> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/statuses/latest" +
        query({
          creatorId: q.creatorId,
          repoId: q.repoId,
          after: q.after,
          limit: q.limit,
        }),
    )
  ).json<Status.LatestPage>();
}

/** `GET /reach/invitations` (a principal). */
async function listTenantInvitations(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reach.InvitationsQuery = {},
): Promise<Reach.InvitationsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/invitations" +
        query({ kind: q.kind ?? null, repoId: q.repoId ?? null }),
    )
  ).json<Reach.InvitationsAnswer>();
}

/** `POST /reach/invitations` (an org owner, or a repository admin). */
async function createTenantInvitation(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.InvitationAsk,
): Promise<Reach.Invitation> {
  return (
    await callTenant(access, ref, "POST", "/reach/invitations", body)
  ).json<Reach.Invitation>();
}

/** `DELETE /reach/invitations/:inviteId`: revoke, or decline as the invitee. */
async function deleteTenantInvitation(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  inviteId: number,
): Promise<void> {
  await callTenant(
    access,
    ref,
    "DELETE",
    "/reach/invitations/" + seg(inviteId),
  );
}

/** `POST /reach/invitations/:inviteId/accept` (the invitee). 403 `not-the-invitee`, 410 `invitation-expired`. */
async function acceptTenantInvitation(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  inviteId: number,
): Promise<Reach.Member | null> {
  const response = await callTenant(
    access,
    ref,
    "POST",
    "/reach/invitations/" + seg(inviteId) + "/accept",
  );
  return response.status === 204 ? null : response.json<Reach.Member>();
}

// usage

/** `POST /usage/reserve` (repo `admit`). 403 `over-limit` with a readable message. */
async function reserveTenantUsage(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.ReserveBody,
): Promise<Usage.ReserveAnswer> {
  return (
    await callTenant(access, ref, "POST", "/usage/reserve", body)
  ).json<Usage.ReserveAnswer>();
}

/** `POST /usage/settle` (repo `usage`). Idempotent by id. */
async function settleTenantUsage(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.SettleBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/usage/settle", body);
}

/** `POST /usage/minutes/admit` (repo `admit`): may an agent's container start. */
async function admitTenantMinutes(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Usage.CiAdmitAnswer> {
  return (
    await callTenant(access, ref, "POST", "/usage/minutes/admit", {})
  ).json<Usage.CiAdmitAnswer>();
}

/** `POST /usage/ci/admit` (repo `admit`). */
async function admitTenantCi(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.CiAdmitBody,
): Promise<Usage.CiAdmitAnswer> {
  return (
    await callTenant(access, ref, "POST", "/usage/ci/admit", body)
  ).json<Usage.CiAdmitAnswer>();
}

/** `POST /places` (repo `places`): what a holder has running and wants to start; which may. */
async function askTenantPlaces(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Places.Ask,
): Promise<Places.Answer> {
  return (
    await callTenant(access, ref, "POST", "/places", body)
  ).json<Places.Answer>();
}

/** `PUT /places` (api `places`): the operator's number for a kind. */
async function setTenantPlaces(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Places.Set,
): Promise<Places.State> {
  return (
    await callTenant(access, ref, "PUT", "/places", body)
  ).json<Places.State>();
}

/** `GET /places`: jobs and sessions at once, taken and waiting. */
async function getTenantPlaces(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Places.State> {
  return (await callTenant(access, ref, "GET", "/places")).json<Places.State>();
}

/** `POST /usage/ci/charge` (repo `usage`). Once per charge key per period. */
async function chargeTenantCi(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.CiChargeBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/usage/ci/charge", body);
}

/** `POST /usage/engine` (repo `usage`). */
async function recordTenantEngine(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Usage.EngineBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/usage/engine", body);
}

/** `GET /usage` (auth or repo `usage`, or a principal). */
async function getTenantUsage(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Usage.UsageAnswer> {
  return (
    await callTenant(access, ref, "GET", "/usage")
  ).json<Usage.UsageAnswer>();
}

// feed

/** `GET /feed/pull` (a principal): one source's page for the merge. */
async function pullTenantFeed(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Feed.PullQuery,
): Promise<Feed.PullAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/feed/pull" +
        query({
          kind: q.kind,
          cursor: q.cursor,
          limit: q.limit,
          filter: q.filter,
          state: q.state,
          after: q.after,
          q: q.q,
          reviewKind: q.reviewKind,
          repoId: q.repoId,
          actorId: q.actorId,
          ...(q.narrow === null ? {} : ReviewsNarrow.narrowParams(q.narrow)),
          ...(q.search === undefined
            ? {}
            : DirectoryNarrow.searchParams(q.search)),
        }),
    )
  ).json<Feed.PullAnswer>();
}

/** `GET /feed/head` (a principal inside the Tenant, or repo `head`). */
async function tenantFeedHead(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Feed.Head> {
  return (await callTenant(access, ref, "GET", "/feed/head")).json<Feed.Head>();
}

/** `GET /feed/events` (a principal). 410 `cursor-gone` outside the window. */
async function tenantFeedEvents(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Feed.EventsQuery,
): Promise<Feed.EventsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/feed/events" +
        query({
          cursor: q.cursor,
          limit: q.limit,
          actorId: q.actorId,
          repoId: q.repoId,
        }),
    )
  ).json<Feed.EventsAnswer>();
}

/** `GET /feed/agents` (the owner, or an org's member): its agents, or those among `ids` (≤ 100). */
async function tenantFeedAgents(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  ids: readonly number[] | null = null,
): Promise<Feed.AgentsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/feed/agents" + (ids === null ? "" : "?ids=" + ids.join(",")),
    )
  ).json<Feed.AgentsAnswer>();
}

/**
 * `GET /agents/listing`: a page of the owner's listing rows (MECHANISMS.md §1), in tree order (or
 * the subtree below `below`, an id or a name), newest change first (or only those ready), by when
 * each last spoke (or only those `creator` made), or those with a machine (or a repository's).
 */
async function tenantListing(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Listing.Query,
): Promise<Listing.Page> {
  const params = new URLSearchParams({ sort: q.sort, limit: String(q.limit) });
  if (q.below !== null) params.set("below", String(q.below));
  if (q.ready) params.set("ready", "1");
  if (q.creator !== null) params.set("creator", String(q.creator));
  if (q.repo !== null) params.set("repo", String(q.repo));
  if (q.incident !== null) {
    params.set("cause", q.incident.cause);
    params.set("about", q.incident.about);
  }
  if (q.after !== null) params.set("after", q.after);
  return (
    await callTenant(access, ref, "GET", "/agents/listing?" + params.toString())
  ).json<Listing.Page>();
}

/** `GET /agents/incidents`: what stopped the owner's agents that nobody chose, most agents first. */
async function tenantIncidents(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Listing.Incidents> {
  return (
    await callTenant(access, ref, "GET", "/agents/incidents")
  ).json<Listing.Incidents>();
}

/** `GET /agents/spend?at=`: the team's spend in the days between `bounds`, and its leads'. */
async function tenantSpend(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  bounds: readonly number[],
): Promise<Listing.Spending> {
  return (
    await callTenant(access, ref, "GET", "/agents/spend?at=" + bounds.join(","))
  ).json<Listing.Spending>();
}

/** `GET /agents/home?at=`: what `incidents` and `spend` answer, in one call. */
async function tenantHome(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  bounds: readonly number[],
): Promise<Listing.Home> {
  return (
    await callTenant(access, ref, "GET", "/agents/home?at=" + bounds.join(","))
  ).json<Listing.Home>();
}

/** `GET /agents/listing/rows`: the listing rows of `ids` (≤100), in their order; one it lacks left out. */
async function tenantListingRows(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  ids: readonly number[],
): Promise<Listing.Rows> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/agents/listing/rows?ids=" + ids.join(","),
    )
  ).json<Listing.Rows>();
}

/** Where each of `ids` stands now, for the agents the caller reads statuses of; the rest refused. */
async function tenantFeedAgentsNow(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  ids: readonly number[],
): Promise<Feed.AgentsNowAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/feed/agents/now?ids=" + ids.join(","),
    )
  ).json<Feed.AgentsNowAnswer>();
}

// reviews

/** `GET /reviews` (a principal). */
async function tenantReviews(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  q: Reviews.Query,
): Promise<Reviews.ReviewsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reviews" +
        query({
          filter: q.filter,
          state: q.state,
          repoId: q.repoId,
          kind: q.kind,
          q: q.q,
          sort: q.sort ?? null,
          ...(q.narrow === undefined
            ? {}
            : ReviewsNarrow.narrowParams(q.narrow)),
          cursor: q.cursor,
          limit: q.limit,
        }),
    )
  ).json<Reviews.ReviewsAnswer>();
}

// views

/** `POST /views/receive` (repo `views`): another Tenant's outbox items, in order, once. */
async function receiveTenantViews(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Views.ReceiveBody,
): Promise<Views.ReceiveAnswer> {
  return (
    await callTenant(access, ref, "POST", "/views/receive", body)
  ).json<Views.ReceiveAnswer>();
}

/** `POST /views/hide` (a principal, at their own home). */
async function hideTenantView(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Views.HideBody,
): Promise<void> {
  await callTenant(access, ref, "POST", "/views/hide", body);
}

/**
 * `GET /views/invitations` (a principal, at its home): what it has received, a page at a time; with
 * `accountId`, an agent's homed there, for whoever answers for it.
 */
async function tenantReceivedInvitations(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  cursor: string | null = null,
  accountId: number | null = null,
): Promise<Views.ReceivedAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/views/invitations" + query({ cursor, accountId }),
    )
  ).json<Views.ReceivedAnswer>();
}

/** `GET /views/sources` (a principal). */
async function tenantViewSources(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<Views.SourcesAnswer> {
  return (
    await callTenant(access, ref, "GET", "/views/sources")
  ).json<Views.SourcesAnswer>();
}

/** `PUT /views/sources/:sourceId` (a principal). */
async function putTenantViewSource(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  sourceId: number,
  body: Views.SourcePut,
): Promise<void> {
  await callTenant(access, ref, "PUT", "/views/sources/" + seg(sourceId), body);
}

/** `GET /projects/standing` (a principal's seal): who the caller is to this owner. */
async function getStanding(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<{ readonly standing: Projects.ProjectStanding }> {
  return (await callTenant(access, ref, "GET", "/projects/standing")).json<{
    readonly standing: Projects.ProjectStanding;
  }>();
}

/**
 * `POST /projects/standing` (a principal's seal, or none): the caller's standing, and which of a
 * Project's items' repositories it reads here.
 */
async function postStanding(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repos: readonly number[],
): Promise<Projects.StandingAnswer> {
  return (
    await callTenant(access, ref, "POST", "/projects/standing", { repos })
  ).json<Projects.StandingAnswer>();
}

/** `POST /projects` (a principal's seal): createProjectV2, numbered and made. */
async function createProject(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: {
    readonly title: string;
    readonly ownerLogin: string;
    /** A copy's template (copyProjectV2). */
    readonly template?: Projects.ProjectTemplate | undefined;
  },
): Promise<Projects.ProjectVal> {
  return (
    await callTenant(access, ref, "POST", "/projects", body)
  ).json<Projects.ProjectVal>();
}

/** `GET /issue-types`: the organization's issue types, oldest first; [] for a person. */
async function listIssueTypes(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
): Promise<IssueTypes.Val[]> {
  return (await callTenant(access, ref, "GET", "/issue-types")).json<
    IssueTypes.Val[]
  >();
}

/** `POST /issue-types` (an org owner): the Tenant picks the id. */
async function createIssueType(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: IssueTypes.Save,
): Promise<IssueTypes.Val> {
  return (
    await callTenant(access, ref, "POST", "/issue-types", issueTypeBody(body))
  ).json<IssueTypes.Val>();
}

/** `PUT /issue-types/:typeId` (an org owner): replaced whole. */
async function putIssueType(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  typeId: number,
  body: IssueTypes.Save,
): Promise<IssueTypes.Val> {
  return (
    await callTenant(
      access,
      ref,
      "PUT",
      "/issue-types/" + seg(typeId),
      issueTypeBody(body),
    )
  ).json<IssueTypes.Val>();
}

/** `DELETE /issue-types/:typeId` (an org owner). */
async function deleteIssueType(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  typeId: number,
): Promise<void> {
  await callTenant(access, ref, "DELETE", "/issue-types/" + seg(typeId));
}

/** An issue type's wire body: GitHub's names. */
const issueTypeBody = (b: IssueTypes.Save) => ({
  name: b.name,
  is_enabled: b.isEnabled,
  description: b.description,
  color: b.color,
});

/** `POST /reach/teams` (an org owner): the Tenant picks the id. */
async function createTenantTeam(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  body: Reach.TeamCreate,
): Promise<Reach.Team> {
  return (
    await callTenant(access, ref, "POST", "/reach/teams", body)
  ).json<Reach.Team>();
}

/** `GET /reach/teams/:teamId/members` (a principal), with their roles; `role` keeps those with it alone. */
async function listTenantTeamMembers(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  teamId: number,
  q: Reach.PageQuery,
  role?: Reach.TeamRole,
): Promise<Reach.TeamMembersAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/teams/" +
        seg(teamId) +
        "/members" +
        query({
          after: q.after,
          limit: q.limit,
          skip: skipOf(q),
          role: role ?? null,
        }),
    )
  ).json<Reach.TeamMembersAnswer>();
}

/** `GET /reach/teams/by-slug/:slug` (a principal inside): the team, and whether `accountId` is on it and as what. */
async function tenantTeamNamed(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  slug: string,
  accountId?: number,
): Promise<Reach.TeamNamedAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/teams/by-slug/" +
        seg(slug) +
        query({ account: accountId ?? null }),
    )
  ).json<Reach.TeamNamedAnswer>();
}

/** The path of team `slug`'s grant on `repoId`. */
const slugGrantPath = (slug: string, repoId: number): string =>
  "/reach/team-slugs/" + seg(slug) + "/grants/" + seg(repoId);

/** `GET /reach/team-slugs/:slug/grants/:repoId` (inside the org): the team and its role; 404 none. */
async function getTenantTeamGrantBySlug(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  slug: string,
  repoId: number,
): Promise<{ readonly team: Reach.Team; readonly role: Reach.Role }> {
  return (
    await callTenant(access, ref, "GET", slugGrantPath(slug, repoId))
  ).json<{ readonly team: Reach.Team; readonly role: Reach.Role }>();
}

/** `PUT /reach/team-slugs/:slug/grants/:repoId {role}` (an org owner). */
async function putTenantTeamGrantBySlug(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  slug: string,
  repoId: number,
  role: Reach.Role,
): Promise<void> {
  await callTenant(access, ref, "PUT", slugGrantPath(slug, repoId), { role });
}

/** `DELETE /reach/team-slugs/:slug/grants/:repoId` (an org owner). */
async function deleteTenantTeamGrantBySlug(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  slug: string,
  repoId: number,
): Promise<void> {
  await callTenant(access, ref, "DELETE", slugGrantPath(slug, repoId));
}

/** `GET /reach/team-slugs/:slug/repos` (inside the org): a team's repositories, a page by id. */
async function listTenantTeamRepos(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  slug: string,
  q: Reach.PageQuery,
): Promise<Reach.TeamReposAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/team-slugs/" + seg(slug) + "/repos" + pageOf(q),
    )
  ).json<Reach.TeamReposAnswer>();
}

/** `GET /reach/repos/:repoId/teams` (a repository maintainer): a page by team id. */
async function listTenantRepoTeams(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  q?: Reach.PageQuery,
): Promise<Reach.RepoTeamsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/repos/" +
        seg(repoId) +
        "/teams" +
        (q === undefined ? "" : pageOf(q)),
    )
  ).json<Reach.RepoTeamsAnswer>();
}

/** `GET /reach/repos/:repoId/grants` (a repository admin, or S(api, admin)): a page by account id. */
async function listTenantGrants(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  q?: Reach.PageQuery,
): Promise<Reach.GrantsAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/repos/" +
        seg(repoId) +
        "/grants" +
        query({ after: q?.after ?? null, limit: q?.limit ?? null }),
    )
  ).json<Reach.GrantsAnswer>();
}

/** `GET /reach/repos/:repoId/shut-out` (a repository admin, or S(api, admin)): a page by account id. */
async function listTenantShutOut(
  access: Tenant.DomainAccess,
  ref: Tenant.Ref,
  repoId: number,
  q?: Reach.PageQuery,
): Promise<Reach.ShutOutAnswer> {
  return (
    await callTenant(
      access,
      ref,
      "GET",
      "/reach/repos/" +
        seg(repoId) +
        "/shut-out" +
        query({ after: q?.after ?? null, limit: q?.limit ?? null }),
    )
  ).json<Reach.ShutOutAnswer>();
}

export {
  getStanding as standing,
  postStanding as standingWith,
  createProject,
  listIssueTypes as issueTypes,
  createIssueType,
  putIssueType,
  deleteIssueType,
  listTenantGrants as grants,
  listTenantShutOut as shutOut,
  createTenantTeam as createTeam,
  listTenantTeamMembers as teamMembers,
  tenantTeamNamed as teamNamed,
  listTenantRepoTeams as repoTeams,
  listTenantTeamRepos as teamRepos,
  getTenantTeamGrantBySlug as teamGrantBySlug,
  putTenantTeamGrantBySlug as putTeamGrantBySlug,
  deleteTenantTeamGrantBySlug as deleteTeamGrantBySlug,
  acceptTenantInvitation as acceptInvitation,
  admitTenantCi as admitCi,
  admitTenantMinutes as admitMinutes,
  askTenantPlaces as askPlaces,
  getTenantPlaces as places,
  setTenantPlaces as setPlaces,
  chargeTenantCi as chargeCi,
  createTenant as create,
  createTenantInvitation as createInvitation,
  deleteTenant as delete,
  deleteTenantAccess as deleteAccess,
  deleteTenantInvitation as deleteInvitation,
  deleteTenantMember as deleteMember,
  deleteTenantTeam as deleteTeam,
  deleteTenantTeamGrant as deleteTeamGrant,
  deleteTenantTeamMember as deleteTeamMember,
  deliverToTenant as deliver,
  getTenant as get,
  getTenantVersion as version,
  getTenantUsage as usage,
  hideTenantView as hideView,
  listTenantInvitations as invitations,
  listTenantMembers as members,
  listTenantRepos as listRepos,
  listTenantTeams as teams,
  pullTenantFeed as pull,
  putTenantAccess as putAccess,
  restoreTenantAccess as restoreAccess,
  restoreTenantBase as restoreBase,
  restoreTenantMember as restoreMember,
  nameTenantOwner as nameOwner,
  tellTenantOwners as tellOwners,
  putTenantBase as putBase,
  putTenantMember as putMember,
  putTenantTeam as putTeam,
  putTenantTeamGrant as putTeamGrant,
  putTenantTeamMember as putTeamMember,
  putTenantViewSource as putViewSource,
  receiveTenantViews as receiveViews,
  recordTenantEngine as recordEngine,
  reserveTenantUsage as reserve,
  searchTenantRepos as search,
  settleTenantUsage as settle,
  tenantAccountsWhich as accountsWhich,
  tenantFeedAgents as feedAgents,
  tenantHome as home,
  tenantIncidents as incidents,
  tenantListing as listing,
  tenantSpend as spend,
  tenantListingRows as listingRows,
  tenantFeedAgentsNow as feedAgentsNow,
  tenantFeedEvents as feedEvents,
  tenantFeedHead as head,
  tenantGrant as grant,
  tenantAgentKeyUses as agentKeyUses,
  tenantAgentKeys as agentKeys,
  tenantKeyGrant as keyGrant,
  tenantKeySaver as keySaver,
  tenantNoteAgentKeys as noteAgentKeys,
  tenantKeyStanding as keyStanding,
  compareTenantRoles as compareRoles,
  tenantMembersWhich as membersWhich,
  tenantTeamsWhich as teamsWhich,
  tenantApprovers as approvers,
  tenantAssignable as assignable,
  expandTenantTeams as expandTeams,
  tenantPeople as people,
  tenantPeopleByRole as peopleByRole,
  tenantUsers as users,
  tenantAgentRepos as agentRepos,
  tenantStopLeft as stopLeft,
  tenantRecordMessages as recordMessages,
  tenantAgentTimeline as agentTimeline,
  tenantAgentActivity as agentActivity,
  sayTenantStatus as sayStatus,
  getTenantStatus as status,
  newestTenantStatus as newestStatus,
  listTenantStatuses as statuses,
  removeTenantStatus as removeStatus,
  removeTenantStatusFrom as removeStatusFrom,
  latestTenantStatuses as latestStatuses,
  statusSinceOfAgent as statusSince,
  statusesAroundAgent as statusesAround,
  statusesBesideAgent as statusesBeside,
  waitingOfAgent as waiting,
  tenantReposByName as reposByName,
  shownTenantRepos as shownRepos,
  tenantAgentsWithRole as withRole,
  tenantReviews as reviews,
  tenantRole as role,
  tenantRoles as roles,
  tenantMentioned as mentioned,
  bulkTenantAccess as bulkAccess,
  tenantReceivedInvitations as receivedInvitations,
  tenantViewSources as viewSources,
  unlistTenantRepo as unlist,
  keepTenantAudit as audit,
  listTenantAudit as auditLog,
  listTenantRefused as refused,
  replayTenantRefused as replay,
};

export type { TenantTimelineAsk as TimelineAsk };
