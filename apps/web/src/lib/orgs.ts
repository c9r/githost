// Organizations, read through platform's GitHub-shaped API (GET /api/v3/orgs/:org, its members
// and teams; projects/platform/MODEL.md §4). The UI's org pages are off (FEATURES.orgs in
// lib/nav.ts) until those endpoints land; then this adapter is the only place that knows their
// shapes. Each loader is one subrequest.
import { ApiError, type Api } from "./api";
import { FEATURES } from "./nav";

export interface Org {
  login: string;
  name: string | null;
  description: string | null;
  createdAt: number | null;
  publicRepos: number | null;
  /** The viewer's membership: null when not a member (members only learn the next two). */
  viewerRole: "owner" | "member" | null;
  /** The role every member gets on every org repository. */
  baseRole: "none" | "read" | "write" | "admin" | null;
}
export interface OrgMember {
  login: string;
  type: "User" | "Bot";
  role: "member" | "owner" | null;
}
export interface OrgTeam {
  slug: string;
  name: string;
  description: string | null;
  members: number | null;
  repos: number | null;
}

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (typeof v === "number" ? v : null);

/** null when org pages are off, the org doesn't exist, the viewer may not read it (401/404, as
 *  teams answer outsiders), or the API isn't there yet (501). */
/** The flag as a flag: `FEATURES` is `as const`, but turning it off must still work here. */
const orgsOn: boolean = FEATURES.orgs;

async function get<T>(api: Api, path: string): Promise<T | null> {
  if (!orgsOn) return null;
  try {
    return (await api.v3<T>(path)) ?? null;
  } catch (e) {
    if (
      e instanceof ApiError &&
      (e.status === 401 || e.status === 404 || e.status === 501)
    )
      return null;
    throw e;
  }
}

export async function loadOrg(api: Api, org: string): Promise<Org | null> {
  const o = await get<Json>(api, `/orgs/${encodeURIComponent(org)}`);
  if (o === null || (o.type !== undefined && o.type !== "Organization"))
    return null;
  const created = str(o.created_at);
  return {
    login: str(o.login) ?? org,
    name: str(o.name),
    description: str(o.description),
    createdAt: created !== null && created !== "" ? Date.parse(created) : null,
    publicRepos: num(o.public_repos),
    viewerRole:
      o.viewer_role === "owner" || o.viewer_role === "member"
        ? o.viewer_role
        : null,
    baseRole:
      o.default_repository_permission === "none" ||
      o.default_repository_permission === "read" ||
      o.default_repository_permission === "write" ||
      o.default_repository_permission === "admin"
        ? o.default_repository_permission
        : null,
  };
}

/** Members by login, owners marked (GitHub's members list has no role: owners are `role=admin`,
 *  a second subrequest). Outsiders get [] (no membership is public). */
export async function loadOrgMembers(
  api: Api,
  org: string,
): Promise<OrgMember[] | null> {
  const path = `/orgs/${encodeURIComponent(org)}/members`;
  const [list, owners] = await Promise.all([
    get<Json[]>(api, `${path}?per_page=100`),
    get<Json[]>(api, `${path}?role=admin&per_page=100`),
  ]);
  const own = new Set((owners ?? []).map((m) => str(m.login)));
  return (
    list?.map((m) => ({
      login: str(m.login) ?? "?",
      type: m.type === "Bot" ? "Bot" : "User",
      role: own.has(str(m.login)) ? "owner" : "member",
    })) ?? null
  );
}

/** The organizations the signed-in account belongs to (GET /api/me/orgs). */
export async function loadMyOrgs(
  api: Api,
): Promise<{ org: string; role: "owner" | "member" }[]> {
  if (!orgsOn) return [];
  const list = (await api.myOrgs()) as Json[];
  return list.map((o) => ({
    org: str(o.org) ?? "?",
    role: o.role === "owner" ? "owner" : "member",
  }));
}

export async function loadOrgTeams(
  api: Api,
  org: string,
): Promise<OrgTeam[] | null> {
  const list = await get<Json[]>(
    api,
    `/orgs/${encodeURIComponent(org)}/teams?per_page=100`,
  );
  return (
    list?.map((t) => ({
      slug: str(t.slug) ?? "?",
      name: str(t.name) ?? str(t.slug) ?? "?",
      description: str(t.description),
      members: num(t.members_count),
      repos: num(t.repos_count),
    })) ?? null
  );
}

// ---- Owners' changes (docs/api/v3.md, "Organizations: members and teams (writes)"). The API
// decides who may: a refusal comes back as an ApiError for the page to show.
const o = (org: string) => `/orgs/${encodeURIComponent(org)}`;
const s = encodeURIComponent;
export type BaseRole = "none" | "read" | "write" | "admin";

export async function setBaseRole(
  api: Api,
  org: string,
  role: BaseRole,
): Promise<void> {
  await api.v3send("PATCH", o(org), { default_repository_permission: role });
}
/**
 * Add a member, or change one's role. "invited": they have an invitation to accept first (GitHub's
 * `state: "pending"`); "added": a member now (agents the org or you own, and role changes).
 */
export async function setMembership(
  api: Api,
  org: string,
  login: string,
  role: "member" | "owner",
): Promise<"added" | "invited"> {
  const r = await api.v3send<{ state?: string } | null>(
    "PUT",
    `${o(org)}/memberships/${s(login)}`,
    { role: role === "owner" ? "admin" : "member" },
  );
  return r?.state === "pending" ? "invited" : "added";
}
export async function removeMember(
  api: Api,
  org: string,
  login: string,
): Promise<void> {
  await api.v3send("DELETE", `${o(org)}/memberships/${s(login)}`);
}
/** Returns the new team's slug. */
export async function createTeam(
  api: Api,
  org: string,
  name: string,
): Promise<string> {
  // An empty answer parses as null.
  const t = await api.v3send<Json | null>("POST", `${o(org)}/teams`, { name });
  return str(t?.slug) ?? name;
}
export async function deleteTeam(
  api: Api,
  org: string,
  slug: string,
): Promise<void> {
  await api.v3send("DELETE", `${o(org)}/teams/${s(slug)}`);
}
export async function loadTeamMembers(
  api: Api,
  org: string,
  slug: string,
): Promise<{ login: string; type: "User" | "Bot" }[] | null> {
  const list = await get<Json[]>(
    api,
    `${o(org)}/teams/${s(slug)}/members?per_page=100`,
  );
  return (
    list?.map((m) => ({
      login: str(m.login) ?? "?",
      type: m.type === "Bot" ? "Bot" : "User",
    })) ?? null
  );
}
export async function setTeamMember(
  api: Api,
  org: string,
  slug: string,
  login: string,
): Promise<void> {
  await api.v3send(
    "PUT",
    `${o(org)}/teams/${s(slug)}/memberships/${s(login)}`,
    {},
  );
}
export async function removeTeamMember(
  api: Api,
  org: string,
  slug: string,
  login: string,
): Promise<void> {
  await api.v3send(
    "DELETE",
    `${o(org)}/teams/${s(slug)}/memberships/${s(login)}`,
  );
}
/** Grant a team one of the org's repositories (`name`, without the owner). */
export async function grantTeamRepo(
  api: Api,
  org: string,
  slug: string,
  repo: string,
  permission: string,
): Promise<void> {
  await api.v3send(
    "PUT",
    `${o(org)}/teams/${s(slug)}/repos/${s(org)}/${s(repo)}`,
    { permission },
  );
}
