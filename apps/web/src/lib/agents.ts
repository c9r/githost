// Agents you own, through platform's /api/v3/user/agents (create, list, revoke) and the
// profile write, PATCH /api/v3/user. The shapes are plat-accounts' (agents-and-profile
// increment); this adapter is the only place that knows them. Behind FEATURES.userAgents and
// FEATURES.profileWrite (lib/nav.ts) until that increment is on main. Each call is one subrequest.
import type { Api } from "./api";

export interface OwnedAgent {
  login: string;
  name: string | null;
  owner: string | null;
  createdAt: number | null;
  revoked: boolean;
  /** Repositories it holds a grant on, when the API says. */
  reposCount: number | null;
  /** Its last ref update anywhere, when the API says. */
  pushedAt: number | null;
}

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

function agent(a: Json): OwnedAgent {
  const owner = a.agent_owner as Json | string | null | undefined;
  return {
    login: str(a.login) ?? "?",
    name: str(a.name),
    owner: typeof owner === "string" ? owner : str(owner?.login),
    createdAt: typeof a.created_at === "string" ? Date.parse(a.created_at) : null,
    revoked: a.revoked === true,
    // Asked of platform (2026-12-10): what it reaches and when it last pushed, in the list itself.
    // Optional until GET /user/agents carries them; then the row shows them.
    reposCount: typeof a.repos_count === "number" ? a.repos_count : null,
    pushedAt: typeof a.pushed_at === "string" ? Date.parse(a.pushed_at) : null,
  };
}

/** Your agents, by login, live ones first. One page of up to 100 (the API pages by `after`). */
export async function listMyAgents(api: Api): Promise<OwnedAgent[]> {
  const list = ((await api.v3<Json[]>("/user/agents?per_page=100")) ?? []).map(agent);
  return list.sort((a, b) => Number(a.revoked) - Number(b.revoked) || a.login.localeCompare(b.login));
}

export async function createAgent(api: Api, login: string, name?: string | null): Promise<OwnedAgent> {
  return agent(await api.v3send<Json>("POST", "/user/agents", { login, ...(name ? { name } : {}) }));
}

/** Revokes the agent: every token and session ends and stays ended (minting a token answers 409)
 *  until it is restored. The account, its grants (granting nothing) and its history stay. */
export async function revokeAgent(api: Api, login: string): Promise<void> {
  await api.v3send<void>("DELETE", `/user/agents/${encodeURIComponent(login)}`);
}

/** The one way back from a revocation; the agent then needs a new token. */
export async function restoreAgent(api: Api, login: string): Promise<OwnedAgent> {
  return agent(await api.v3send<Json>("POST", `/user/agents/${encodeURIComponent(login)}/restore`));
}

/** PATCH /api/v3/user: your display name and bio. */
export async function updateProfile(api: Api, p: { name?: string; bio?: string }): Promise<void> {
  await api.v3send<unknown>("PATCH", "/user", p);
}
