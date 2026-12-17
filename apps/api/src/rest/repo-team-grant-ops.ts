// A team's grant on an organization's repository, at main's path, which scripts/backup.ts's regrant
// restores (program tests/parity/backup.ts B-13):
//
//   PUT /api/repos/<owner%2Fname>/teams/:slug {role} → {slug, role}
//
// Over the org's Tenant (PUT /reach/teams/:teamId/grants/:repoId). A team is the org owners' to
// arrange, so the caller is an owner of the org or a site administrator (who counts as every org's
// owner, as on main; org-people-ops.ts standingOf asks auth and acts on S(api, admin)): a member is
// refused 403, anyone else 404. Main let a repository's admins grant too; the Tenant keeps that to the
// owners, so a repository admin from outside the org can't hand one of its teams a role.
//
// Subrequests (beyond the caller's): the repository in the directory's primary (1, a restore reads
// what it has just written); the caller's standing (Tenant membersWhich, 1, and auth's site-admin, 1,
// for someone not an owner); the team by slug (Tenant teamsWhich, 1); the Tenant's PUT (1).
import { primary, reads, repoByNameQuery } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { onlyFields } from "@githost/rest/body";
import { requireStanding, standingOf, teamIdOf } from "./org-people-ops.ts";
import { WRITE_METER, bodyOf, callerOf, type RestCall } from "./rest-ops.ts";

type Role = TenantClient.Reach.Role;

/** The route's subrequests beyond the caller's (routes.ts adds CALLER_CALLS). */
const ROUTE_CALLS = 5;

/** A grant's role, by ours or GitHub's name for it (pull and push, as a team's `permission` says). */
const ROLES: ReadonlyMap<string, Role> = new Map([
  ["read", "read"],
  ["pull", "read"],
  ["triage", "triage"],
  ["write", "write"],
  ["push", "write"],
  ["maintain", "maintain"],
  ["admin", "admin"],
]);

const fail = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

function roleOf(v: unknown): Role {
  return (
    (typeof v === "string" ? ROLES.get(v) : undefined) ??
    fail(
      400,
      "contract",
      "role must be one of read, triage, write, maintain or admin",
    )
  );
}

/** @route PUT /api/repos/:repo/teams/:slug */
async function putRepoTeamGrant(
  call: RestCall,
  owner: string,
  name: string,
  slug: string,
): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const body = await bodyOf(call.request);
  onlyFields(body, ["role"]);
  const role = roleOf(body["role"]);
  const [rows] = await primary(reads(call.env.directory), [
    repoByNameQuery(owner, name),
  ] as const);
  const repo = rows[0];
  if (repo === undefined) return fail(404, "not-found", "Not Found");
  if (repo.owner_type !== "Organization")
    // Its owner hears why; anyone else learns nothing of a repository they may not see.
    return caller.principal?.id === repo.owner_id
      ? fail(422, "invalid", "only an organization's repositories have teams")
      : fail(404, "not-found", "Not Found");
  const { standing, tenant } = await standingOf(
    call,
    caller,
    repo.owner_id,
    "owner",
  );
  requireStanding(standing, "owner");
  const teamId = await teamIdOf(tenant, repo.owner_id, slug);
  if (teamId === undefined) return fail(404, "not-found", "no such team");
  await TenantClient.putTeamGrant(
    tenant,
    { tenantId: repo.owner_id },
    teamId,
    repo.id,
    {
      role,
      refs: null,
      paths: null,
    },
  );
  return Response.json({ slug, role });
}

export { ROUTE_CALLS, putRepoTeamGrant };
