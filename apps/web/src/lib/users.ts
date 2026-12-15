// People, agents (Bots) and organizations by login, read through platform's GitHub-shaped API:
// GET /api/v3/users/:login (type User | Bot | Organization; `agent_owner` on Bots) and
// GET /api/v3/users/:login/repos, /api/v3/orgs/:org/repos (filtered to the viewer). Off until
// those reads land (FEATURES.users in lib/nav.ts); the profile pages fall back to /api/agents/:name
// meanwhile. This adapter is the only place that knows the shapes. Each loader is one subrequest.
import { ApiError, type Api } from "./api";
import { paged, type Paged } from "./paging";
import { FEATURES } from "./nav";

export interface Account {
  login: string;
  type: "User" | "Bot" | "Organization";
  name: string | null;
  /** A Bot's owner: the person or organization it acts for. */
  owner: string | null;
  bio: string | null;
  createdAt: number | null;
  /** An agent's creator (V2): a person, or another agent; null for a root. */
  creator: string | null;
  /** An agent's chain, nearest first, ending at a person: it does at most what each of them can. */
  chain: string[];
  /** Where its chain took away a role it held (shown to the agent, its chain, its owner, administrators). */
  narrowed: { repo: string; was: string; now: string | null; by: string }[];
  /** An org's agent whose creator left the org (V2-2): until an org owner adopts it, or they come back. */
  stopped: { org: string } | null;
  /** A revoke or retirement working down the agents below it (V2-2, V2-3), while it runs. */
  cascade: { kind: "revoke" | "retire" } | null;
}
export interface AccountRepo {
  /** `owner/name`. */
  fullName: string;
  name: string;
  private: boolean;
  description: string | null;
  pushedAt: number | null;
  /** The viewer's permissions on it, when the API sends them. */
  permissions: {
    admin: boolean;
    maintain: boolean;
    push: boolean;
    triage: boolean;
    pull: boolean;
  } | null;
}

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : null);
const time = (v: unknown) => (typeof v === "string" ? Date.parse(v) : null);

/** null when the feature is off, the login doesn't exist, or the API isn't there yet (404/501). */
/** The flag as a flag: `FEATURES` is `as const`, but turning it off must still work here. */
const usersOn: boolean = FEATURES.users;

async function get<T>(api: Api, path: string): Promise<T | null> {
  if (!usersOn) return null;
  try {
    return (await api.v3<T>(path)) ?? null;
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 501))
      return null;
    throw e;
  }
}

export async function loadAccount(
  api: Api,
  login: string,
): Promise<Account | null> {
  const u = await get<Json>(api, `/users/${encodeURIComponent(login)}`);
  if (u === null) return null;
  const stoppedOrg = str((u.stopped as Json | null | undefined)?.org);
  const owner = u.agent_owner as Json | null | undefined;
  return {
    login: str(u.login) ?? login,
    type: u.type === "Bot" || u.type === "Organization" ? u.type : "User",
    name: str(u.name),
    owner: str(owner?.login),
    bio: str(u.bio),
    createdAt: time(u.created_at),
    creator: str((u.creator as Json | null | undefined)?.login),
    chain: Array.isArray(u.chain)
      ? (u.chain as Json[])
          .map((l) => str(l.login))
          .filter((l): l is string => l !== null && l !== "")
      : [],
    narrowed: Array.isArray(u.narrowed)
      ? (u.narrowed as Json[]).map((n) => ({
          repo: str(n.repository) ?? "?",
          was: str(n.was) ?? "?",
          now: str(n.now),
          by: str(n.limited_by) ?? "?",
        }))
      : [],
    stopped:
      stoppedOrg !== null && stoppedOrg !== "" ? { org: stoppedOrg } : null,
    cascade:
      (u.cascade as Json | null | undefined)?.kind === "revoke" ||
      (u.cascade as Json | null | undefined)?.kind === "retire"
        ? { kind: (u.cascade as Json).kind as "revoke" | "retire" }
        : null,
  };
}

function repo(r: Json): AccountRepo {
  const p = r.permissions as AccountRepo["permissions"] | undefined;
  return {
    fullName: str(r.full_name) ?? str(r.name) ?? "?",
    name: str(r.name) ?? "?",
    private: r.private !== false,
    description: str(r.description),
    // When it last changed: its last push, else its last update (a repository with no push yet).
    pushedAt: time(r.pushed_at) ?? time(r.updated_at),
    permissions: p ?? null,
  };
}

/** A page of the repositories of a user or agent, or of an organization, that the viewer can
 *  see. The API doesn't count them: the total is exact on the last page, a lower bound before. */
export async function loadAccountRepos(
  api: Api,
  login: string,
  type: Account["type"] = "User",
  page = 1,
  perPage = 30,
): Promise<Paged<AccountRepo> | null> {
  if (!usersOn) return null;
  const base =
    type === "Organization"
      ? `/orgs/${encodeURIComponent(login)}`
      : `/users/${encodeURIComponent(login)}`;
  try {
    const { data, headers } = await api.v3read<Json[] | null>(
      `${base}/repos?per_page=${perPage}&page=${page}&sort=pushed`,
    );
    return paged((data ?? []).map(repo), headers, page, perPage);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 501))
      return null;
    throw e;
  }
}

/** Creates a repository you own (`owner` null) or an organization's (POST /api/v3/user/repos or
 *  /orgs/:org/repos); its full name. 422 for a taken or invalid name, 403 for a member who isn't
 *  an owner. Not behind FEATURES.users: the endpoints are on main. */
export async function createRepo(
  api: Api,
  owner: string | null,
  name: string,
  visibility: "private" | "public",
  description?: string,
): Promise<string> {
  const path =
    owner !== null && owner !== ""
      ? `/orgs/${encodeURIComponent(owner)}/repos`
      : "/user/repos";
  const r = await api.v3send<Json>("POST", path, {
    name,
    visibility,
    ...(description !== undefined && description !== "" ? { description } : {}),
  });
  return str(r.full_name) ?? `${owner ?? "?"}/${name}`;
}

/** An agent's person, whose it is: the person its chain ends at, else its creator; null for anyone
 *  else, and for an agent with neither (the acceptance organization's). */
export function personOf(a: Account): string | null {
  if (a.type !== "Bot") return null;
  return a.chain.at(-1) ?? a.creator ?? null;
}
