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
async function get<T>(api: Api, path: string): Promise<T | null> {
  if (!FEATURES.orgs) return null;
  try {
    return (await api.v3<T>(path)) ?? null;
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 404 || e.status === 501)) return null;
    throw e;
  }
}

export async function loadOrg(api: Api, org: string): Promise<Org | null> {
  const o = await get<Json>(api, `/orgs/${encodeURIComponent(org)}`);
  if (!o || o.type !== undefined && o.type !== "Organization") return null;
  return {
    login: str(o.login) ?? org,
    name: str(o.name),
    description: str(o.description),
    createdAt: str(o.created_at) ? Date.parse(o.created_at as string) : null,
    publicRepos: num(o.public_repos),
    viewerRole: o.viewer_role === "owner" || o.viewer_role === "member" ? o.viewer_role : null,
    baseRole: o.default_repository_permission === "none" || o.default_repository_permission === "read" || o.default_repository_permission === "write" || o.default_repository_permission === "admin" ? o.default_repository_permission : null,
  };
}

/** Members by login, owners marked (GitHub's members list has no role: owners are `role=admin`,
 *  a second subrequest). Outsiders get [] (no membership is public). */
export async function loadOrgMembers(api: Api, org: string): Promise<OrgMember[] | null> {
  const path = `/orgs/${encodeURIComponent(org)}/members`;
  const [list, owners] = await Promise.all([get<Json[]>(api, `${path}?per_page=100`), get<Json[]>(api, `${path}?role=admin&per_page=100`)]);
  const own = new Set((owners ?? []).map((m) => str(m.login)));
  return list?.map((m) => ({ login: str(m.login) ?? "?", type: m.type === "Bot" ? "Bot" : "User", role: own.has(str(m.login)) ? "owner" : "member" })) ?? null;
}

/** The organizations the signed-in account belongs to (GET /api/me/orgs). */
export async function loadMyOrgs(api: Api): Promise<{ org: string; role: "owner" | "member" }[]> {
  if (!FEATURES.orgs) return [];
  const list = (await api.myOrgs()) as Json[];
  return list.map((o) => ({ org: str(o.org) ?? "?", role: o.role === "owner" ? "owner" : "member" }));
}

export async function loadOrgTeams(api: Api, org: string): Promise<OrgTeam[] | null> {
  const list = await get<Json[]>(api, `/orgs/${encodeURIComponent(org)}/teams?per_page=100`);
  return list?.map((t) => ({ slug: str(t.slug) ?? "?", name: str(t.name) ?? str(t.slug) ?? "?", description: str(t.description), members: num(t.members_count), repos: num(t.repos_count) })) ?? null;
}
