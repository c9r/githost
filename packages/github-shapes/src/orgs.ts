// GitHub's organization and team JSON (docs/api/v3.md), copied field for field from the gateway's
// orgShape and teamShape (apps/gateway/src/api/v3-accounts.ts), so the port answers as it did.
import type { Role } from "./permissions.ts";
import { iso, textOrNull } from "./time.ts";
import { accountNodeId, simpleUser, type Account } from "./users.ts";

/** An organization as its shape needs it: the directory's names and the profile. */
export interface Org {
  readonly id: number;
  readonly login: string;
  /** The profile's display name; "" for none. */
  readonly name: string;
  readonly createdAt: number;
}

/** The org's role for every member (its Tenant's base role), or null for none. */
export type BaseRole = Role | null;

/** The caller's standing in an org: their role, or null when they aren't a member. */
export interface OrgStanding {
  readonly member: boolean;
  readonly role: "owner" | "member" | null;
  readonly baseRole: BaseRole;
}

const orgApi = (origin: string, login: string): string =>
  origin + "/api/v3/orgs/" + encodeURIComponent(login);

/** GitHub's organization; members also see `default_repository_permission` and our `viewer_role`. */
export function orgShape(origin: string, a: Org, view: OrgStanding) {
  const api = orgApi(origin, a.login);
  return {
    login: a.login,
    id: a.id,
    node_id: accountNodeId("Organization", a.id),
    url: api,
    repos_url: api + "/repos",
    events_url: api + "/events",
    hooks_url: api + "/hooks",
    issues_url: api + "/issues",
    members_url: api + "/members{/member}",
    public_members_url: api + "/public_members{/member}",
    avatar_url: origin + "/avatars/" + encodeURIComponent(a.login),
    description: null,
    name: textOrNull(a.name),
    company: null,
    blog: "",
    location: null,
    email: null,
    is_verified: false,
    has_organization_projects: false,
    has_repository_projects: false,
    public_repos: 0,
    public_gists: 0,
    followers: 0,
    following: 0,
    html_url: origin + "/" + encodeURIComponent(a.login),
    created_at: iso(a.createdAt),
    updated_at: iso(a.createdAt),
    type: "Organization",
    ...(view.member
      ? {
          default_repository_permission: view.baseRole ?? "none",
          members_can_create_repositories: false,
          // Ours: the caller's role in the org, "owner" or "member".
          viewer_role: view.role,
        }
      : {}),
  };
}

/**
 * GitHub's organization in a list (`GET /user/orgs`); `role` is ours, GitHub's names ("admin" for
 * owners), present when the caller's role is known.
 */
export function orgListShape(
  origin: string,
  a: { readonly id: number; readonly login: string },
  role?: "admin" | "member",
) {
  const api = orgApi(origin, a.login);
  return {
    login: a.login,
    id: a.id,
    node_id: accountNodeId("Organization", a.id),
    url: api,
    repos_url: api + "/repos",
    events_url: api + "/events",
    hooks_url: api + "/hooks",
    issues_url: api + "/issues",
    members_url: api + "/members{/member}",
    public_members_url: api + "/public_members{/member}",
    avatar_url: origin + "/avatars/" + encodeURIComponent(a.login),
    description: null,
    ...(role === undefined ? {} : { role }),
  };
}

/**
 * A team's id: the org's id and the team's own never-reused number, as one integer, so it is
 * unique across orgs and stable for the team's life.
 */
export const teamId = (orgId: number, tid: number): number =>
  orgId * 1_000_000 + tid;

/** GitHub's REST `node_id` for a team: base64 of `T_<id>`. */
export const teamNodeId = (id: number): string =>
  btoa("T_" + String(id)).replace(/=+$/, "");

/** A team as its shape needs it: the org's own number for it, and its member count when known. */
export interface Team {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  /** null when the answer it came from doesn't count them. */
  readonly members: number | null;
}

export function teamShape(
  origin: string,
  org: { readonly id: number; readonly login: string },
  t: Team,
) {
  const path =
    encodeURIComponent(org.login) + "/teams/" + encodeURIComponent(t.slug);
  const api = origin + "/api/v3/orgs/" + path;
  const id = teamId(org.id, t.id);
  return {
    id,
    node_id: teamNodeId(id),
    url: api,
    html_url: origin + "/orgs/" + path,
    name: t.name,
    slug: t.slug,
    description: null,
    privacy: "closed",
    notification_setting: "notifications_enabled",
    permission: "pull",
    members_url: api + "/members{/member}",
    repositories_url: api + "/repos",
    parent: null,
    members_count: t.members,
  };
}

/**
 * GitHub's org membership (`GET /orgs/:org/memberships/:username`), as the gateway's
 * membershipShape: always `active` (an invitation isn't a membership yet), an owner's role `admin`.
 */
export function orgMembershipShape(
  origin: string,
  org: { readonly id: number; readonly login: string },
  user: Account,
  role: "owner" | "member",
) {
  const api = orgApi(origin, org.login);
  return {
    url: api + "/memberships/" + encodeURIComponent(user.login),
    state: "active",
    role: role === "owner" ? "admin" : "member",
    organization_url: api,
    organization: simpleUser(origin, {
      id: org.id,
      login: org.login,
      type: "Organization",
    }),
    user: simpleUser(origin, user),
  };
}

/** GitHub's team membership (`GET /orgs/:org/teams/:slug/memberships/:username`), as the gateway's. */
export function teamMembershipShape(
  origin: string,
  org: string,
  slug: string,
  login: string,
) {
  return {
    url:
      orgApi(origin, org) +
      "/teams/" +
      encodeURIComponent(slug) +
      "/memberships/" +
      encodeURIComponent(login),
    role: "member",
    state: "active",
  };
}
