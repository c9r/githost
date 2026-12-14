// Who may reach a repository, and changing it, through platform's GitHub-shaped API
// (docs/api/v3.md, "Repository administration"): direct collaborators with our `ref_patterns`
// (the agent scoping: an agent's writes limited to matching refs) and the teams granted it.
// The only place that knows these shapes. Each call is one subrequest.
import { ApiError, type Api } from "./api";
import { paged, type Paged } from "./paging";

/** GitHub's five repository roles, as the API's `permission` takes them. */
export const PERMISSIONS = [
  { key: "pull", label: "Read", hint: "clone, fetch, comment" },
  {
    key: "triage",
    label: "Triage",
    hint: "and manage issues and pull requests",
  },
  { key: "push", label: "Write", hint: "and push" },
  {
    key: "maintain",
    label: "Maintain",
    hint: "and manage settings, short of access",
  },
  { key: "admin", label: "Admin", hint: "everything, access included" },
] as const;
export type Permission = (typeof PERMISSIONS)[number]["key"];

export interface Collaborator {
  login: string;
  type: "User" | "Bot";
  permission: Permission;
  /** Writes limited to refs matching these; null: every ref. */
  refPatterns: string[] | null;
  /** An agent's chain caps what it does here (V2): who, and their role (null: no access). */
  limitedBy: { login: string; permission: Permission | null } | null;
}
export interface RepoTeam {
  slug: string;
  name: string;
  permission: Permission;
}

/**
 * A ref pattern a writer is limited to, in words: `refs/heads/agents/builder-7/**` is "branches
 * under agents/builder-7/", `refs/heads/main` is "the main branch", tags likewise. A pattern of
 * another shape is shown as written.
 */
export function refLimitWords(p: string): string {
  const m = /^refs\/(heads|tags)\/(.*)$/.exec(p);
  if (m === null) return p;
  const kind = m[1] === "heads" ? "branch" : "tag";
  const rest = m[2] ?? "";
  const under = /^(.*\/)\*{1,2}$/.exec(rest);
  if (under !== null)
    return `${kind === "branch" ? "branches" : "tags"} under ${under[1]}`;
  if (rest === "*" || rest === "**") return `any ${kind}`;
  return `the ${rest} ${kind}`;
}

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
/** A string with something in it: an absent, empty or non-string field is none. */
const filled = (v: unknown) =>
  typeof v === "string" && v !== "" ? v : undefined;
const seg = encodeURIComponent;
/** The API's `owner/name` for a page's repository handle (acceptance's are bare names). */
export const fullName = (repo: string) =>
  repo.includes("/") ? repo : `acceptance/${repo}`;
const base = (repo: string) =>
  `/repos/${fullName(repo).split("/").map(seg).join("/")}`;

const ROLE: Record<string, Permission> = {
  read: "pull",
  reader: "pull",
  pull: "pull",
  triage: "triage",
  write: "push",
  writer: "push",
  push: "push",
  maintain: "maintain",
  admin: "admin",
};
/** A role or permission name, from either API, as a Permission. */
export const toPermission = (role: string | null | undefined): Permission =>
  ROLE[role ?? ""] ?? "pull";
export const permissionLabel = (p: Permission) =>
  PERMISSIONS.find((x) => x.key === p)?.label ?? p;

/** From a GitHub `permissions` object, the highest one held. */
function highest(o: unknown, fallback: string | null): Permission {
  const p = (typeof o === "object" && o !== null ? o : {}) as Record<
    string,
    unknown
  >;
  for (const k of ["admin", "maintain", "push", "triage", "pull"] as const)
    if (p[k] === true) return k;
  return toPermission(fallback);
}

/**
 * A page of the direct collaborators, by login (`affiliation=direct`, which says where an agent's
 * chain limits it, V2), each with its grant's role, and how many there are (x-total-count).
 */
export async function listCollaborators(
  api: Api,
  repo: string,
  page = 1,
  perPage = 50,
): Promise<Paged<Collaborator>> {
  const { data, headers } = await api.v3read<Json[] | null>(
    `${base(repo)}/collaborators?affiliation=direct&per_page=${perPage}&page=${page}`,
  );
  // An empty body parses as null.
  const list = data ?? [];
  return paged(collaboratorsOf(list), headers, page, perPage);
}

function collaboratorsOf(list: Json[]): Collaborator[] {
  return list.flatMap((c) => {
    const sources = Array.isArray(c.sources)
      ? (c.sources as Json[])
      : undefined;
    const direct = sources?.find((s) => s.kind === "direct");
    if (sources !== undefined && direct === undefined) return [];
    const lim = c.limited_by as Json | null | undefined;
    const limLogin = filled(lim?.login);
    const role = filled(direct?.role_name) ?? filled(c.role_name);
    const limRole = filled(lim?.role_name);
    return [
      {
        login: str(c.login) ?? "?",
        type: c.type === "Bot" ? "Bot" : "User",
        permission:
          role !== undefined
            ? toPermission(role)
            : highest(c.permissions, null),
        refPatterns: Array.isArray(c.ref_patterns)
          ? c.ref_patterns.filter((x): x is string => typeof x === "string")
          : null,
        limitedBy:
          limLogin !== undefined
            ? {
                login: limLogin,
                permission:
                  limRole !== undefined ? toPermission(limRole) : null,
              }
            : null,
      },
    ];
  });
}

/**
 * Add or change a collaborator. `refPatterns` null: every ref. "invited": they have an invitation
 * to accept first (GitHub's 201); "added": done at once (204).
 */
export async function setCollaborator(
  api: Api,
  repo: string,
  login: string,
  permission: Permission,
  refPatterns: string[] | null,
): Promise<"added" | "invited"> {
  const r = await api.v3send<{ id?: number } | null>(
    "PUT",
    `${base(repo)}/collaborators/${seg(login)}`,
    { permission, ref_patterns: refPatterns },
  );
  return typeof r === "object" && r !== null && typeof r.id === "number"
    ? "invited"
    : "added";
}

export async function removeCollaborator(
  api: Api,
  repo: string,
  login: string,
): Promise<void> {
  await api.v3send("DELETE", `${base(repo)}/collaborators/${seg(login)}`);
}

/** A page of the teams granted the repository; empty when it has none or isn't an org's. */
export async function listRepoTeams(
  api: Api,
  repo: string,
  page = 1,
  perPage = 50,
): Promise<Paged<RepoTeam>> {
  try {
    const { data, headers } = await api.v3read<Json[] | null>(
      `${base(repo)}/teams?per_page=${perPage}&page=${page}`,
    );
    return paged(teamsOf(data ?? []), headers, page, perPage);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 501))
      return paged([], new Headers(), 1, perPage);
    throw e;
  }
}

function teamsOf(list: Json[]): RepoTeam[] {
  return list.map((t) => {
    const role = filled(t.role_name) ?? filled(t.permission);
    return {
      slug: str(t.slug) ?? "?",
      name: str(t.name) ?? str(t.slug) ?? "?",
      permission:
        role !== undefined ? toPermission(role) : highest(t.permissions, null),
    };
  });
}

/** Grant a team (org owners only; the org's own repositories). */
export async function setRepoTeam(
  api: Api,
  repo: string,
  slug: string,
  permission: Permission,
): Promise<void> {
  const [org] = fullName(repo).split("/");
  await api.v3send(
    "PUT",
    `/orgs/${seg(org!)}/teams/${seg(slug)}${base(repo)}`,
    { permission },
  );
}

export async function removeRepoTeam(
  api: Api,
  repo: string,
  slug: string,
): Promise<void> {
  const [org] = fullName(repo).split("/");
  await api.v3send(
    "DELETE",
    `/orgs/${seg(org!)}/teams/${seg(slug)}${base(repo)}`,
  );
}

/** "refs/heads/agent/*, refs/tags/v*" or one per line → patterns; empty → null (every ref). */
export function parsePatterns(text: string): string[] | null {
  const list = text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : null;
}

/** PATCH the repository's visibility (repository admins; acceptance repositories stay private). */
export async function setVisibility(
  api: Api,
  repo: string,
  visibility: "private" | "public",
): Promise<void> {
  await api.v3send("PATCH", base(repo), { visibility });
}

/** The repository's GitHub-shaped description and default branch (short name). */
export async function loadAbout(
  api: Api,
  repo: string,
): Promise<{ description: string | null; defaultBranch: string | null }> {
  const r = (await api.v3<Json | null>(base(repo))) ?? {};
  return {
    description: filled(r.description) ?? null,
    defaultBranch: str(r.default_branch) ?? null,
  };
}

/** PATCH description and/or default branch (repository admins; the branch must exist: 422). */
export async function setAbout(
  api: Api,
  repo: string,
  about: {
    description?: string | null | undefined;
    default_branch?: string | undefined;
  },
): Promise<void> {
  await api.v3send("PATCH", base(repo), about);
}
