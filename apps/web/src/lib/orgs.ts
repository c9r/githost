// Organizations, read through platform's GitHub-shaped API (GET /api/v3/orgs/:org, its members
// and teams; projects/platform/MODEL.md §4). The UI's org pages are off (FEATURES.orgs in
// lib/nav.ts) until those endpoints land; then this adapter is the only place that knows their
// shapes. Each loader is one subrequest.
import { ApiError, type Api } from "./api";
import { FEATURES } from "./nav";
import { paged, type Paged, type Tally } from "./paging";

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

/** One page of a GitHub-shaped list, with what its Link and x-total-count say about the rest. */
async function getPage<T>(
  api: Api,
  path: string,
  page: number,
  perPage: number,
): Promise<Paged<T> | null> {
  if (!orgsOn) return null;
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

/** A page of members by login, owners marked (GitHub's members list has no role: owners are
 *  `role=admin`, a second subrequest, read whole: an org has a handful, and past 100 the rest
 *  read as role null, not as members). Outsiders get an empty page (no membership is public). */
export async function loadOrgMembers(
  api: Api,
  org: string,
  page = 1,
  perPage = 50,
): Promise<(Paged<OrgMember> & { owners: Tally | null }) | null> {
  const path = `/orgs/${encodeURIComponent(org)}/members`;
  const [list, owners] = await Promise.all([
    getPage<Json>(api, path, page, perPage),
    getPage<Json>(api, `${path}?role=admin`, 1, 100),
  ]);
  if (list === null) return null;
  const own = new Set((owners?.items ?? []).map((m) => str(m.login)));
  const allOwners = owners !== null && owners.next === null;
  return {
    ...list,
    owners: owners?.total ?? null,
    items: list.items.map((m) => ({
      login: str(m.login) ?? "?",
      type: m.type === "Bot" ? "Bot" : "User",
      role: own.has(str(m.login)) ? "owner" : allOwners ? "member" : null,
    })),
  };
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

// ---- Owners' changes (docs/api/v3.md, "Organizations: members and teams (writes)"). The API
// decides who may: a refusal comes back as an ApiError for the page to show.
const o = (org: string) => `/orgs/${encodeURIComponent(org)}`;
const s = encodeURIComponent;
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

/**
 * Creates the organization `login`, owned by `owner` (the signed-in person), with base role
 * `base`: its login, or the form's error, and whether the name is what's wrong (so the page marks
 * the field). A refusal (bad or reserved name, taken, not allowed) is the form's error; a 5xx
 * throws. One subrequest.
 */
export async function createOrg(
  api: Api,
  b: { login: string; fullName: string; base: BaseRole; owner: string },
): Promise<{ login: string } | { formError: string; badName: boolean }> {
  if (b.login === "")
    return { formError: "Give the organization a name.", badName: true };
  try {
    const made = await api.createOrg({
      login: b.login,
      fullName: b.fullName !== "" ? b.fullName : null,
      baseRole: b.base,
      owners: [b.owner],
    });
    return { login: made.login };
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500) throw e;
    return {
      badName: e.status === 409 || e.status === 400,
      formError:
        e.status === 409
          ? `${b.login} is taken: choose another name.`
          : e.status === 400
            ? `${b.login} can't be an organization's name: ${e.message}.`
            : `That wasn't allowed: ${e.message}.`,
    };
  }
}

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
/** A page of a team's members, by login. */
export async function loadTeamMembers(
  api: Api,
  org: string,
  slug: string,
  page = 1,
  perPage = 100,
): Promise<Paged<{ login: string; type: "User" | "Bot" }> | null> {
  const list = await getPage<Json>(
    api,
    `${o(org)}/teams/${s(slug)}/members`,
    page,
    perPage,
  );
  return list === null
    ? null
    : {
        ...list,
        items: list.items.map((m) => ({
          login: str(m.login) ?? "?",
          type: m.type === "Bot" ? ("Bot" as const) : ("User" as const),
        })),
      };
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
