// Organizations, read through platform's GitHub-shaped API (GET /api/v3/orgs/:org, its members
// and teams; projects/platform/MODEL.md §4). This adapter is the only place that knows their
// shapes. Each loader is one subrequest.
import { ApiError, type Api } from "./api";
import { paged, type Paged } from "./paging";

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
  /** Their account is revoked: they keep their place here, and can't sign in to use it. */
  revoked?: boolean;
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

/** null when the org doesn't exist, the viewer may not read it (401/404, as
 *  teams answer outsiders), or the API isn't there yet (501). */

async function get<T>(api: Api, path: string): Promise<T | null> {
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

/** One page of a GitHub-shaped list, with what its Link and x-total-count say about the rest. */
async function getPage<T>(
  api: Api,
  path: string,
  page: number,
  perPage: number,
): Promise<Paged<T> | null> {
  const sep = path.includes("?") ? "&" : "?";
  try {
    const { data, headers } = await api.v3read<T[] | null>(
      `${path}${sep}per_page=${perPage}&page=${page}`,
    );
    return paged(data ?? [], headers, page, perPage);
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

/** The organizations the signed-in account belongs to (GET /api/me/orgs). */
export async function loadMyOrgs(
  api: Api,
): Promise<{ org: string; role: "owner" | "member" }[]> {
  const list = (await api.myOrgs()) as Json[];
  return list.map((o) => ({
    org: str(o.org) ?? "?",
    role: o.role === "owner" ? "owner" : "member",
  }));
}

/** A page of the org's teams, by slug. */
export async function loadOrgTeams(
  api: Api,
  org: string,
  page = 1,
  perPage = 100,
): Promise<Paged<OrgTeam> | null> {
  const list = await getPage<Json>(
    api,
    `/orgs/${encodeURIComponent(org)}/teams`,
    page,
    perPage,
  );
  return list === null
    ? null
    : {
        ...list,
        items: list.items.map((t) => ({
          slug: str(t.slug) ?? "?",
          name: str(t.name) ?? str(t.slug) ?? "?",
          description: str(t.description),
          members: num(t.members_count),
          repos: num(t.repos_count),
        })),
      };
}

/** The role every member gets on every org repository, as the org pages offer it. */
export type BaseRole = "none" | "read" | "write" | "admin";

/** The base roles as a new organization's form offers them, read first (the API's default). */
export const BASE_ROLES: readonly {
  value: BaseRole;
  label: string;
  description: string;
}[] = [
  {
    value: "read",
    label: "Read",
    description: "Every member can clone and comment.",
  },
  { value: "write", label: "Write", description: "Every member can push." },
  {
    value: "admin",
    label: "Admin",
    description: "Every member administers every repository.",
  },
  {
    value: "none",
    label: "No access",
    description: "Only what teams and grants give.",
  },
];
