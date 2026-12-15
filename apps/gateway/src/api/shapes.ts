// GitHub v3 JSON shapes for platform's objects: users, bots, orgs, repositories. snake_case,
// ISO 8601 times without milliseconds; our additions are extra fields only.
import { repoHtmlUrl } from "../accounts/names";
import type { Role } from "../auth/actions";
import { permissionsOf } from "./permissions";
import { nodeId as gqlNodeId } from "./graphql/ids";

export const iso = (ms: number | null | undefined): string | null =>
  ms == null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A text (a name, a bio, a description) on GitHub's wire: an empty one is null. */
export const textOrNull = (s: string): string | null => (s === "" ? null : s);

/** A stable numeric id for accounts that don't have one yet (today's directory principals). */
export function provisionalId(login: string): number {
  let h = 0x811c9dc5;
  for (const ch of login.toLowerCase()) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // GitHub's ids are positive (and repoShape reads a repository id of 0 as none), so a hash of 0 becomes 1.
  const id = h & 0x3fffffff;
  return id === 0 ? 1 : id;
}

export const nodeId = (prefix: string, id: number) =>
  btoa(`${prefix}_${id}`).replace(/=+$/, "");

export interface AccountLike {
  /** null or absent: no id yet (a login not registered), shown by a provisional one. */
  id?: number | null | undefined;
  login: string;
  type: "User" | "Bot" | "Organization";
  siteAdmin?: boolean | undefined;
  name?: string | null | undefined;
  createdAt?: number | null | undefined;
  /** A Bot's owner (our addition: `agent_owner`). */
  owner?: string | null | undefined;
  /** That owner's type: null when not known (kept before v0.3.1, or the owner renamed or deleted). */
  ownerType?: "User" | "Bot" | "Organization" | null | undefined;
  bio?: string | null | undefined;
}

/** Our `agent_owner`: a Bot's owner, {login, type} (type null when not known), or null. */
export interface AgentOwner {
  login: string;
  type: "User" | "Bot" | "Organization" | null;
}

export function agentOwner(
  owner: string | null | undefined,
  type?: "User" | "Bot" | "Organization" | null,
): AgentOwner | null {
  // SQL rows spell no owner null; accounts, undefined.
  return owner === null || owner === undefined
    ? null
    : { login: owner, type: type ?? null };
}

/** GitHub's "simple user" (owner, actor, collaborator...). */
export function simpleUser(origin: string, a: AccountLike) {
  const id = a.id ?? provisionalId(a.login);
  const api = `${origin}/api/v3/${a.type === "Organization" ? "orgs" : "users"}/${encodeURIComponent(a.login)}`;
  const users = `${origin}/api/v3/users/${encodeURIComponent(a.login)}`;
  return {
    login: a.login,
    id,
    node_id: nodeId(
      a.type === "Organization" ? "O" : a.type === "Bot" ? "BOT" : "U",
      id,
    ),
    avatar_url: `${origin}/avatars/${encodeURIComponent(a.login)}`,
    gravatar_id: "",
    url: api,
    html_url: `${origin}/${encodeURIComponent(a.login)}`,
    followers_url: `${users}/followers`,
    following_url: `${users}/following{/other_user}`,
    gists_url: `${users}/gists{/gist_id}`,
    starred_url: `${users}/starred{/owner}{/repo}`,
    subscriptions_url: `${users}/subscriptions`,
    organizations_url: `${users}/orgs`,
    repos_url: `${api}/repos`,
    events_url: `${users}/events{/privacy}`,
    received_events_url: `${users}/received_events`,
    type: a.type,
    site_admin: a.siteAdmin === true,
    ...(a.type === "Bot"
      ? { agent_owner: agentOwner(a.owner, a.ownerType) }
      : {}),
  };
}

/** GitHub's full user (`GET /user`, `GET /users/:login`). */
export function fullUser(origin: string, a: AccountLike) {
  const t = iso(a.createdAt ?? null);
  return {
    ...simpleUser(origin, a),
    name: a.name ?? null,
    company: null,
    blog: "",
    location: null,
    email: null,
    hireable: null,
    bio: a.bio ?? null,
    twitter_username: null,
    public_repos: 0,
    public_gists: 0,
    followers: 0,
    following: 0,
    created_at: t,
    updated_at: t,
  };
}

export interface RepoLike {
  id?: number | undefined;
  owner: AccountLike;
  name: string;
  visibility: "private" | "public";
  description?: string | null | undefined;
  defaultBranch: string | null;
  createdAt: number | null;
  updatedAt?: number | null | undefined;
  pushedAt?: number | null | undefined;
  /** The viewer's role (roleOf()), for `permissions` and our `role_name`. */
  role: Role | null;
  /** Our addition: protected ref patterns. */
  protected?: string[] | undefined;
  /** Today's clone URL (acceptance repositories keep `/<name>.git`). */
  cloneUrl: string;
  /** Whether it's a fork: known where the Repo DO answered (GET /repos/:o/:r); false elsewhere. */
  fork?: boolean | undefined;
}

/** GitHub's full repository object. */
export function repoShape(origin: string, r: RepoLike) {
  const full = `${r.owner.login}/${r.name}`;
  const api = `${origin}/api/v3/repos/${full}`;
  // An id of 0 is no id yet, as in simpleUser.
  const id = r.id === undefined || r.id === 0 ? provisionalId(full) : r.id;
  const branch = r.defaultBranch?.replace(/^refs\/heads\//, "") ?? "main";
  return {
    id,
    node_id: gqlNodeId("Repository", {
      id,
      owner: r.owner.login,
      name: r.name,
    }),
    name: r.name,
    full_name: full,
    private: r.visibility !== "public",
    owner: simpleUser(origin, r.owner),
    html_url: repoHtmlUrl(origin, { owner: r.owner.login, name: r.name }),
    description: r.description ?? null,
    fork: r.fork ?? false,
    url: api,
    archive_url: `${api}/{archive_format}{/ref}`,
    branches_url: `${api}/branches{/branch}`,
    collaborators_url: `${api}/collaborators{/collaborator}`,
    commits_url: `${api}/commits{/sha}`,
    contents_url: `${api}/contents/{+path}`,
    events_url: `${api}/events`,
    hooks_url: `${api}/hooks`,
    issues_url: `${api}/issues{/number}`,
    pulls_url: `${api}/pulls{/number}`,
    teams_url: `${api}/teams`,
    git_url: r.cloneUrl,
    ssh_url: null,
    clone_url: r.cloneUrl,
    svn_url: null,
    homepage: null,
    size: 0,
    stargazers_count: 0,
    watchers_count: 0,
    forks_count: 0,
    open_issues_count: 0,
    language: null,
    has_issues: true,
    has_projects: false,
    has_wiki: false,
    has_pages: false,
    has_downloads: false,
    archived: false,
    disabled: false,
    visibility: r.visibility,
    topics: [],
    default_branch: branch,
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt ?? r.createdAt),
    pushed_at: iso(r.pushedAt ?? null),
    permissions: permissionsOf(r.role),
    // Ours.
    role_name: r.role,
    ...(r.protected === undefined ? {} : { protected_refs: r.protected }),
  };
}
