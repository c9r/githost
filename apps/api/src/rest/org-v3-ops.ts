// An organization's writes and owner reads at GitHub's paths (docs/api/v3.md "Organizations",
// billing.md, rate-limits.md), as main's gateway answered them (api/v3-orgs.ts), so gh and Octokit
// callers keep working:
//
//   PATCH  /orgs/:org {name, description, default_repository_permission, …} → the org (owners)
//   PUT    /orgs/:org/memberships/:username {role}          → the membership     (owners; a site
//          administrator, to name an owner where none can act)
//   DELETE /orgs/:org/members/:username, /memberships/:u    → 204                (owners; self)
//   POST   /orgs/:org/teams {name}                          → 201 the team       (owners)
//   DELETE /orgs/:org/teams/:team_slug                      → 204                (owners)
//   DELETE /orgs/:org/teams/:team_slug/memberships/:u       → 204                (owners)
//   GET    /orgs/:org/teams/:team_slug/repos                → the team's repos   (members)
//   GET    /orgs/:org/plan                                  → plan and usage     (members)
//   GET    /orgs/:org/issue-types                           → its issue types    (anyone)
//   POST   /orgs/:org/issue-types {name, is_enabled, …}     → 200 the type       (owners)
//   PUT    /orgs/:org/issue-types/:id {name, is_enabled, …} → the type, replaced (owners)
//   DELETE /orgs/:org/issue-types/:id                       → 204                (owners)
//   PATCH  /orgs/:org/agents/:name {rate_limit}             → {login, rate_limit} (owners)
//
// Each is the caller's own seal at the Domain that decides: the org's Tenant for membership and
// teams (an owner, a member for themselves leaving; anyone outside 404), auth's Account for the
// plan (its reader rule) and an agent's caps (its person owner, its org's owners, a site
// administrator). api resolves names in one directory read and shapes GitHub's answer.
//
// Subrequests beyond the caller's (routes.ts adds CALLER_CALLS) are each function's BOUNDS.

import { updateProfile } from "@githost/auth/account-client";
import { getPlanUsage } from "@githost/auth/plan-client";
import { setRateCaps } from "@githost/auth/ratelimit-client";
import {
  accountsByLoginsQuery,
  agentsByLogins,
  agentsByLoginsQuery,
  batch,
} from "@githost/directory/read";
import { issueTypeShape } from "@githost/github-shapes/issues";
import {
  orgMembershipShape,
  teamMembershipShape,
  teamShape,
} from "@githost/github-shapes/orgs";
import type { Account } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";
import { orgNamed } from "@githost/rest/names";
import * as Agents from "@githost/rest/agents";
import * as Invitations from "@githost/rest/invitations";
import * as Orgs from "@githost/rest/orgs";
import { planShape } from "@githost/rest/plans";
import * as TenantClient from "@githost/repo/tenant";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  depsFor,
  depsOf,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";
import { adminTenant, isSiteAdmin } from "./org-people-ops.ts";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";

/** Each route's subrequests beyond the caller's. */
const BOUNDS = {
  patchOrg: 3 + Orgs.BOUNDS.getOrg,
  putMembership: 4,
  deleteMember: 2,
  postTeam: 2,
  deleteTeam: 3,
  patchTeam: 3,
  deleteTeamMembership: 3,
  putTeamMembership: 3,
  teamRepos: Orgs.BOUNDS.orgTeamRepos,
  orgPlan: 2,
  issueTypes: 2,
  postIssueType: 2,
  putIssueType: 2,
  deleteIssueType: 2,
  patchOrgAgent: 2,
  orgAgents: Math.max(
    Agents.BOUNDS.listOrgAgents,
    Agents.BOUNDS.listOrgListing,
  ),
  orgInvitations: Invitations.BOUNDS.orgInvitations,
  cancelOrgInvitation: Invitations.BOUNDS.cancelOrgInvitation,
  repoInvitations: Invitations.BOUNDS.repoInvitations,
  cancelRepoInvitation: Invitations.BOUNDS.cancelRepoInvitation,
  userMemberships: Invitations.BOUNDS.userMemberships,
  userMembership: Invitations.BOUNDS.userMembership,
  answerMembership: Invitations.BOUNDS.answerMembership,
  agentInvitation: 1 + Invitations.BOUNDS.acceptReceivedInvitation,
  agentInvitations: 1 + Invitations.BOUNDS.listReceivedInvitations,
} as const;

/** The longest login asked for: an agent's `owner/name` at its longest. */
const MAX_LOGIN = 100;
/** A team's slug as the Tenant keeps it. */
const TEAM_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** GitHub's 422. */
const unprocessable = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/**
 * The org and a user or agent by login, in one directory batch (the accounts and the agents
 * queries): 404 for no such organization; `person` undefined for no such user or agent.
 */
async function orgAndPerson(
  deps: Deps,
  orgLogin: string,
  login: string,
): Promise<{
  readonly org: Account;
  readonly person: Account | undefined;
}> {
  if (orgLogin === "" || orgLogin.length > MAX_LOGIN) return notFound();
  const asked = login.length <= MAX_LOGIN ? login : "";
  const [accounts, agents] = await batch(deps.directory, [
    accountsByLoginsQuery(asked.includes("/") ? [orgLogin] : [orgLogin, asked]),
    agentsByLoginsQuery(asked.includes("/") ? [asked] : []),
  ] as const);
  const org = accounts.find((a) => a.asked === orgLogin.toLowerCase());
  if (org === undefined || org.type !== "Organization") return notFound();
  const user = accounts.find(
    (a) =>
      a.asked === asked.toLowerCase() &&
      a.type === "User" &&
      a.retired_at === null,
  );
  const agent = agents[0];
  const person: Account | undefined =
    user !== undefined
      ? { id: user.id, login: user.login, type: "User" }
      : agent !== undefined
        ? {
            id: agent.id,
            login: agent.owner + "/" + agent.name,
            type: "Bot",
          }
        : undefined;
  return {
    org: { id: org.id, login: org.login, type: "Organization" },
    person,
  };
}

/** `none`, `read`, `write` or `admin`: the base role every member has on every org repository. */
function baseOf(v: unknown): TenantClient.Reach.Role | null {
  if (v === "none") return null;
  if (v === "read" || v === "write" || v === "admin") return v;
  return unprocessable(
    "default_repository_permission must be none, read, write or admin",
  );
}

/** Why members can't make an organization's repositories: githost's rule, which no setting changes. */
const OWNERS_CREATE =
  "only an organization's owners make its repositories on githost";

/**
 * GitHub's organization settings that githost holds fixed: the one value each takes (what the
 * organization's answer shows), and why. Sending that value changes nothing and isn't refused, so a
 * client that sends back what it read succeeds.
 */
const FIXED_SETTINGS: ReadonlyMap<
  string,
  { readonly value: unknown; readonly why: string }
> = new Map([
  ["members_can_create_repositories", { value: false, why: OWNERS_CREATE }],
  [
    "members_can_create_public_repositories",
    { value: false, why: OWNERS_CREATE },
  ],
  [
    "members_can_create_private_repositories",
    { value: false, why: OWNERS_CREATE },
  ],
  [
    "members_can_create_internal_repositories",
    { value: false, why: OWNERS_CREATE },
  ],
  [
    "members_allowed_repository_creation_type",
    { value: "none", why: OWNERS_CREATE },
  ],
]);

/** A profile text field: a string, or null to clear it. */
function profileText(
  body: Readonly<Record<string, unknown>>,
  field: string,
): string | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (v === null) return "";
  return typeof v === "string"
    ? v
    : unprocessable(
        "Validation Failed: " + field + " must be a string or null",
      );
}

/**
 * @route PATCH /api/v3/orgs/:org
 *
 * GitHub's organization settings, by an owner: `name` (its display name) and `description` at the
 * organization's Account in auth, which keeps them as its profile's name and bio, and
 * `default_repository_permission` at its Tenant, whose audit log keeps who changed it. The whole
 * body is checked before anything changes, so a refused field leaves everything as it was. A field
 * githost doesn't keep is refused and named, never dropped: whoever sent it would think it took.
 */
async function patchOrg(call: RestCall, login: string): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const body = await bodyOf(call.request);
  const refused: string[] = [];
  for (const [field, v] of Object.entries(body)) {
    if (
      field === "name" ||
      field === "description" ||
      field === "default_repository_permission"
    )
      continue;
    const fixed = FIXED_SETTINGS.get(field);
    if (fixed === undefined)
      refused.push(field + " isn't kept for an organization on githost");
    else if (v !== fixed.value)
      refused.push(
        field +
          " can only be " +
          JSON.stringify(fixed.value) +
          ": " +
          fixed.why,
      );
  }
  if (refused.length > 0)
    unprocessable("Validation Failed: " + refused.join("; "));
  const name = profileText(body, "name");
  const bio = profileText(body, "description");
  const base =
    "default_repository_permission" in body
      ? { base: baseOf(body["default_repository_permission"]) }
      : undefined;
  const org = await orgNamed(deps, login);
  // auth admits an owner of the organization (its Tenant says) and checks the lengths.
  if (name !== undefined || bio !== undefined)
    await updateProfile(
      deps.auth,
      { accountId: org.id },
      {
        ...(name === undefined ? {} : { name }),
        ...(bio === undefined ? {} : { bio }),
      },
    );
  if (base !== undefined)
    await TenantClient.putBase(deps.tenant, { tenantId: org.id }, base);
  return json(await Orgs.getOrg(deps, org.login));
}

/** The Tenant refused whoever asked: they're outside the organization, or not its owner. */
const refusedCaller = (error: unknown): boolean =>
  error instanceof HttpError && (error.status === 403 || error.status === 404);

/**
 * An owner named by a site administrator, for an organization with no owner who can act (auth's
 * word that they administer 1, the Tenant 1, which asks the directory itself). Undefined for anyone
 * else, and where an owner can act: the Tenant's first refusal stands, so neither is told more than
 * a stranger is.
 */
async function nameOwner(
  call: RestCall,
  caller: RestCaller,
  orgId: number,
  personId: number,
): Promise<Awaited<ReturnType<typeof TenantClient.nameOwner>> | undefined> {
  const p = caller.principal;
  if (p === undefined || !(await isSiteAdmin(call, caller, p)))
    return undefined;
  try {
    return await TenantClient.nameOwner(
      await adminTenant(call, caller, p.id),
      { tenantId: orgId },
      personId,
    );
  } catch (error) {
    if (error instanceof HttpError && error.type === "has-owner")
      return undefined;
    throw error;
  }
}

/** @route PUT /api/v3/orgs/:org/memberships/:username */
async function putMembership(
  call: RestCall,
  orgLogin: string,
  login: string,
): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const deps = await depsFor(call, caller);
  const body = await bodyOf(call.request);
  const r = body["role"];
  const role =
    r === undefined || r === "member"
      ? "member"
      : r === "admin"
        ? "owner"
        : unprocessable("role must be member or admin");
  const { org, person } = await orgAndPerson(deps, orgLogin, login);
  if (person === undefined) return notFound();
  const m = await TenantClient.putMember(
    deps.tenant,
    { tenantId: org.id },
    person.id,
    { role },
  ).catch(async (error: unknown) => {
    const named =
      role === "owner" && person.type === "User" && refusedCaller(error)
        ? await nameOwner(call, caller, org.id, person.id)
        : undefined;
    if (named === undefined) throw error;
    return named;
  });
  return json({
    ...orgMembershipShape(deps.origin, org, person, m.role),
    // An invitation to accept until they do (GitHub's `pending`); active when they joined at once.
    state: m.state,
  });
}

/** @route DELETE /api/v3/orgs/:org/members/:username, /api/v3/orgs/:org/memberships/:username */
async function deleteMember(
  call: RestCall,
  orgLogin: string,
  login: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const { org, person } = await orgAndPerson(deps, orgLogin, login);
  if (person === undefined) return notFound();
  await TenantClient.deleteMember(deps.tenant, { tenantId: org.id }, person.id);
  return new Response(null, { status: 204 });
}

/** main's slugify: lowercase, every run of other characters one dash, none at the ends. */
const slugify = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_LOGIN);

/** A team's name as asked for, and the slug it makes; 422 for one that makes none. */
function teamNamed(raw: unknown): {
  readonly name: string;
  readonly slug: string;
} {
  const name =
    typeof raw === "string" && raw.trim() !== "" && raw.length <= MAX_LOGIN
      ? raw.trim()
      : unprocessable("name is required");
  const slug = slugify(name);
  if (!TEAM_SLUG.test(slug))
    unprocessable("name must contain a letter or digit");
  return { name, slug };
}

/** @route POST /api/v3/orgs/:org/teams */
async function postTeam(call: RestCall, orgLogin: string): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const { name, slug } = teamNamed((await bodyOf(call.request))["name"]);
  const org = await orgNamed(deps, orgLogin);
  try {
    const made = await TenantClient.createTeam(
      deps.tenant,
      { tenantId: org.id },
      { slug, name },
    );
    return json(
      teamShape(deps.origin, org, {
        id: made.teamId,
        slug: made.slug,
        name: made.name,
        members: made.members,
      }),
      201,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 409)
      return unprocessable(error.message);
    throw error;
  }
}

/** GitHub's team settings githost doesn't keep, each with the one value it can have, as a team's answer says it. */
const TEAM_FIXED: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["description", null],
  ["privacy", "closed"],
  ["notification_setting", "notifications_enabled"],
  ["permission", "pull"],
  ["parent_team_id", null],
]);

/**
 * A team renamed, its slug from its new name as GitHub's: its members, its grants and the branch rules
 * that name it stay, since each holds its id. With no name, it answers the team as it stands.
 * A setting githost doesn't keep is refused unless it's sent back as it was read.
 *
 * @route PATCH /api/v3/orgs/:org/teams/:team_slug
 */
async function patchTeam(
  call: RestCall,
  orgLogin: string,
  slug: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  if (!TEAM_SLUG.test(slug)) return notFound();
  const body = await bodyOf(call.request);
  const refused = Object.entries(body).flatMap(([field, v]) =>
    field === "name" || (TEAM_FIXED.has(field) && v === TEAM_FIXED.get(field))
      ? []
      : [field + " isn't kept for a team on githost"],
  );
  if (refused.length > 0)
    unprocessable("Validation Failed: " + refused.join("; "));
  const asked = body["name"];
  const named = asked === undefined ? undefined : teamNamed(asked);
  const org = await orgNamed(deps, orgLogin);
  const ref = { tenantId: org.id };
  const { teams } = await TenantClient.teamsWhich(deps.tenant, ref, {
    slugs: [slug],
  });
  const team = teams.find((t) => t.slug === slug);
  if (team === undefined) return notFound();
  try {
    const now = await TenantClient.putTeam(
      deps.tenant,
      ref,
      team.teamId,
      named ?? { name: team.name, slug: team.slug },
    );
    return json(
      teamShape(deps.origin, org, {
        id: now.teamId,
        slug: now.slug,
        name: now.name,
        members: now.members,
      }),
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 409)
      return unprocessable(error.message);
    throw error;
  }
}

/**
 * Its members' roles through it and its repository grants go with it.
 *
 * @route DELETE /api/v3/orgs/:org/teams/:team_slug
 */
async function deleteTeam(
  call: RestCall,
  orgLogin: string,
  slug: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  if (!TEAM_SLUG.test(slug)) return notFound();
  const org = await orgNamed(deps, orgLogin);
  const ref = { tenantId: org.id };
  const { teams } = await TenantClient.teamsWhich(deps.tenant, ref, {
    slugs: [slug],
  });
  const team = teams.find((t) => t.slug === slug);
  if (team === undefined) return notFound();
  await TenantClient.deleteTeam(deps.tenant, ref, team.teamId);
  return new Response(null, { status: 204 });
}

/**
 * The org, the person and the team `slug` names there (Tenant teamsWhich, which answers 404 to
 * anyone outside the org): one directory batch and one Tenant read. 404 for no such team.
 */
async function teamAndPerson(
  deps: Deps,
  orgLogin: string,
  slug: string,
  login: string,
): Promise<{
  readonly org: Account;
  readonly person: Account | undefined;
  readonly teamId: number;
}> {
  if (!TEAM_SLUG.test(slug)) return notFound();
  const { org, person } = await orgAndPerson(deps, orgLogin, login);
  const { teams } = await TenantClient.teamsWhich(
    deps.tenant,
    { tenantId: org.id },
    { slugs: [slug] },
  );
  const team = teams.find((t) => t.slug === slug);
  if (team === undefined) return notFound();
  return { org, person, teamId: team.teamId };
}

/** @route PUT /api/v3/orgs/:org/teams/:team_slug/memberships/:username */
async function putTeamMembership(
  call: RestCall,
  orgLogin: string,
  slug: string,
  login: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const asked = (await bodyOf(call.request))["role"];
  // GitHub's default: a repeat PUT without a role makes a maintainer a member again.
  const role =
    asked === undefined || asked === "member"
      ? "member"
      : asked === "maintainer"
        ? "maintainer"
        : unprocessable("role must be member or maintainer");
  const { org, person, teamId } = await teamAndPerson(
    deps,
    orgLogin,
    slug,
    login,
  );
  const notMember = (): never =>
    unprocessable(
      login +
        " is not a member of " +
        org.login +
        ": add them first with PUT /orgs/" +
        org.login +
        "/memberships/" +
        login,
    );
  if (person === undefined) return notMember();
  let now: "member" | "maintainer";
  try {
    now = await TenantClient.putTeamMember(
      deps.tenant,
      { tenantId: org.id },
      teamId,
      person.id,
      role,
    );
  } catch (error) {
    // The Tenant's not-a-member is said with the way in; any other 422 (an agent made a maintainer) in its own words.
    if (error instanceof HttpError && error.status === 422)
      return error.type === "not-a-member"
        ? notMember()
        : unprocessable(error.message);
    throw error;
  }
  return json(
    teamMembershipShape(deps.origin, org.login, slug, person.login, now),
  );
}

/** @route DELETE /api/v3/orgs/:org/teams/:team_slug/memberships/:username */
async function deleteTeamMembership(
  call: RestCall,
  orgLogin: string,
  slug: string,
  login: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const { org, person, teamId } = await teamAndPerson(
    deps,
    orgLogin,
    slug,
    login,
  );
  if (person === undefined) return notFound();
  await TenantClient.deleteTeamMember(
    deps.tenant,
    { tenantId: org.id },
    teamId,
    person.id,
  );
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/orgs/:org/teams/:team_slug/repos */
async function getTeamRepos(
  call: RestCall,
  orgLogin: string,
  slug: string,
): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const deps = await depsFor(call, caller);
  const page = await Orgs.orgTeamRepos(
    deps,
    orgLogin,
    slug,
    pageQueryOf(call.url),
    caller.principal?.token?.repos ?? "all",
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/plan */
async function getOrgPlan(call: RestCall, orgLogin: string): Promise<Response> {
  const deps = await depsOf(call);
  if (deps.viewer === undefined) return notFound();
  const org = await orgNamed(deps, orgLogin);
  try {
    const usage = await getPlanUsage(deps.auth, { accountId: org.id });
    return json(planShape(org.login, usage));
  } catch (error) {
    // auth's reader rule refuses anyone else; billing.md answers them as for no plan at all.
    if (error instanceof HttpError && error.status === 403) return notFound();
    throw error;
  }
}

/** An issue type's id from the path: 404 for anything that can't be one. */
const typeIdOf = (raw: string): number =>
  /^[1-9]\d{0,15}$/.test(raw) ? Number(raw) : notFound();

/** GitHub's issue type body, as the Tenant saves it: 422 naming what's wrong. */
async function issueTypeSave(
  call: RestCall,
): Promise<TenantClient.IssueTypes.Save> {
  const save = TenantClient.IssueTypes.saveOf(await bodyOf(call.request));
  return "wrong" in save ? unprocessable(save.wrong) : save;
}

/**
 * Anyone the org answers reads them, since a public repository's issues show their type.
 *
 * @route GET /api/v3/orgs/:org/issue-types
 */
async function getIssueTypes(
  call: RestCall,
  orgLogin: string,
): Promise<Response> {
  const deps = await depsOf(call);
  const org = await orgNamed(deps, orgLogin);
  const types = await TenantClient.issueTypes(deps.tenant, {
    tenantId: org.id,
  });
  return json(types.map((t) => issueTypeShape(org.login, t)));
}

/**
 * The org's owners; at most 25, names unique without regard to case (422).
 *
 * @route POST /api/v3/orgs/:org/issue-types
 */
async function postIssueType(
  call: RestCall,
  orgLogin: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const save = await issueTypeSave(call);
  const org = await orgNamed(deps, orgLogin);
  const made = await TenantClient.createIssueType(
    deps.tenant,
    { tenantId: org.id },
    save,
  );
  return json(issueTypeShape(org.login, made));
}

/**
 * Replaced whole, as GitHub's PUT is (the org's owners).
 *
 * @route PUT /api/v3/orgs/:org/issue-types/:issue_type_id
 */
async function putIssueType(
  call: RestCall,
  orgLogin: string,
  rawId: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const typeId = typeIdOf(rawId);
  const save = await issueTypeSave(call);
  const org = await orgNamed(deps, orgLogin);
  const saved = await TenantClient.putIssueType(
    deps.tenant,
    { tenantId: org.id },
    typeId,
    save,
  );
  return json(issueTypeShape(org.login, saved));
}

/**
 * The issues of that type are left with none (the org's owners).
 *
 * @route DELETE /api/v3/orgs/:org/issue-types/:issue_type_id
 */
async function deleteIssueType(
  call: RestCall,
  orgLogin: string,
  rawId: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const typeId = typeIdOf(rawId);
  const org = await orgNamed(deps, orgLogin);
  await TenantClient.deleteIssueType(deps.tenant, { tenantId: org.id }, typeId);
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/orgs/:org/agents */
async function getOrgAgents(
  call: RestCall,
  orgLogin: string,
): Promise<Response> {
  const deps = await depsOf(call);
  const ask = Agents.listingAskOf(call.url.searchParams);
  const page =
    ask === null
      ? await Agents.listOrgAgents(deps, orgLogin, pageQueryOf(call.url))
      : await Agents.listOrgListing(deps, orgLogin, ask, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route PATCH /api/v3/orgs/:org/agents/:name */
async function patchOrgAgent(
  call: RestCall,
  orgLogin: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const body = await bodyOf(call.request);
  const caps = Agents.ownerCapsOf(body["rate_limit"]);
  const { person } = await orgAndPerson(deps, orgLogin, orgLogin + "/" + name);
  if (person === undefined || person.type !== "Bot") return notFound();
  const view = await setRateCaps(deps.auth, { accountId: person.id }, { caps });
  return json(Agents.ownerCapsShape(person.login, view.caps));
}

/** A wire invitation id: digits; anything else names no invitation (0). */
const wireId = (id: string): number => (/^\d{1,16}$/.test(id) ? Number(id) : 0);

/** @route GET /api/v3/orgs/:org/invitations */
async function getOrgInvitations(
  call: RestCall,
  orgLogin: string,
): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Invitations.orgInvitations(deps, orgLogin);
  return pageResponse(deps.origin, call.url, page);
}

/** @route DELETE /api/v3/orgs/:org/invitations/:invitation_id */
async function deleteOrgInvitation(
  call: RestCall,
  orgLogin: string,
  id: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  await Invitations.cancelOrgInvitation(deps, orgLogin, wireId(id));
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/repos/:owner/:repo/invitations */
async function getRepoInvitations(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call);
  const page = await Invitations.repoInvitations(deps, owner, name);
  return pageResponse(deps.origin, call.url, page);
}

/** @route DELETE /api/v3/repos/:owner/:repo/invitations/:invitation_id */
async function deleteRepoInvitation(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  await Invitations.cancelRepoInvitation(deps, owner, name, wireId(id));
  return new Response(null, { status: 204 });
}

/** `?state=active|pending`, or both. */
function stateOf(url: URL): "active" | "pending" | undefined {
  const v = url.searchParams.get("state");
  if (v === null) return undefined;
  if (v === "active" || v === "pending") return v;
  return unprocessable("state must be active or pending");
}

/** @route GET /api/v3/user/memberships/orgs */
async function getUserMemberships(call: RestCall): Promise<Response> {
  const state = stateOf(call.url);
  const deps = await depsOf(call);
  const page = await Invitations.userMemberships(
    deps,
    state,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/**
 * @route GET /api/v3/user/memberships/orgs/:org
 * @route PATCH /api/v3/user/memberships/orgs/:org
 * @route DELETE /api/v3/user/memberships/orgs/:org
 */
async function userMembership(
  call: RestCall,
  orgLogin: string,
): Promise<Response> {
  const method = call.request.method;
  if (method === "GET")
    return json(await Invitations.userMembership(await depsOf(call), orgLogin));
  const deps = await depsOf(call, WRITE_METER);
  if (method === "DELETE") {
    await Invitations.answerMembership(deps, orgLogin, false);
    return new Response(null, { status: 204 });
  }
  const body = await bodyOf(call.request);
  if (body["state"] !== "active")
    return unprocessable('state must be "active": accepting is the change');
  return json(await Invitations.answerMembership(deps, orgLogin, true));
}

/**
 * @route PATCH /api/v3/users/:agent/repository_invitations/:invitation_id
 * @route DELETE /api/v3/users/:agent/repository_invitations/:invitation_id
 * An agent's, answered by whoever answers for it (its person, its org's owners): the inviting
 * Tenant decides, as for the caller's own. 404 unless `agent` names a live agent.
 */
async function answerAgentInvitation(
  call: RestCall,
  agent: string,
  id: string,
  accept: boolean,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  if (!agent.includes("/") || agent.length > MAX_LOGIN) return notFound();
  const found = await agentsByLogins(deps.directory, [agent]);
  if (!found.has(agent.toLowerCase())) return notFound();
  if (accept) await Invitations.acceptReceivedInvitation(deps, wireId(id));
  else await Invitations.declineReceivedInvitation(deps, wireId(id));
  return new Response(null, { status: 204 });
}

/**
 * @route GET /api/v3/users/:agent/repository_invitations
 * An agent's received repository invitations, as GET /user/repository_invitations lists the
 * caller's: at its home (its owner's Tenant), which shows them to whoever answers for it (its
 * person, an owner of its organization) and answers anyone else 404.
 */
async function getAgentInvitations(
  call: RestCall,
  agent: string,
): Promise<Response> {
  const deps = await depsOf(call);
  if (!agent.includes("/") || agent.length > MAX_LOGIN) return notFound();
  const found = (await agentsByLogins(deps.directory, [agent])).get(
    agent.toLowerCase(),
  );
  if (found === undefined) return notFound();
  const page = await Invitations.listReceivedInvitations(
    deps,
    pageQueryOf(call.url),
    { accountId: found.id, ownerId: found.ownerId },
  );
  return pageResponse(deps.origin, call.url, page);
}

export {
  BOUNDS,
  answerAgentInvitation,
  getAgentInvitations,
  getOrgAgents,
  deleteOrgInvitation,
  deleteRepoInvitation,
  getOrgInvitations,
  getRepoInvitations,
  getUserMemberships,
  userMembership,
  deleteMember,
  deleteTeam,
  patchTeam,
  deleteTeamMembership,
  getOrgPlan,
  getIssueTypes,
  postIssueType,
  putIssueType,
  deleteIssueType,
  getTeamRepos,
  patchOrg,
  patchOrgAgent,
  postTeam,
  putMembership,
  putTeamMembership,
};
