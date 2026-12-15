// An agent's row as the agents lists show it (OwnedAgent), and the gateway's list of the agents
// you started (/api/v3/user/agents), still read by the home page. The agents settings pages read
// and write through auth instead (lib/account/agents.ts). One subrequest a call.
import { ApiError, type Api } from "./api";
import { paged, type Paged } from "./paging";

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
  /** Its latest event of any kind (V2-2 last_active_at), within the feed's 90 days; null past them or never. */
  activeAt: number | null;
}

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);

function agent(a: Json): OwnedAgent {
  const owner = a.agent_owner as Json | null | undefined;
  return {
    login: str(a.login) ?? "?",
    name: str(a.name),
    owner: str(owner?.login),
    createdAt:
      typeof a.created_at === "string" ? Date.parse(a.created_at) : null,
    revoked: a.revoked === true,
    // Asked of platform (2026-12-10): what it reaches and when it last pushed, in the list itself.
    // Optional until GET /user/agents carries them; then the row shows them.
    reposCount: typeof a.repos_count === "number" ? a.repos_count : null,
    pushedAt: typeof a.pushed_at === "string" ? Date.parse(a.pushed_at) : null,
    activeAt:
      typeof a.last_active_at === "string"
        ? Date.parse(a.last_active_at)
        : null,
  };
}

/** Where the agents live: yours (`/user/agents`) or an org's (`/orgs/:org/agents`). */
const base = (org?: string | null) =>
  org !== undefined && org !== null && org !== ""
    ? `/orgs/${encodeURIComponent(org)}/agents`
    : "/user/agents";

/** A page of the agents, by login, and how many there are (x-total-count). For an org, null when
 *  the API refuses (not a member): the page answers 404. */
export async function listAgents(
  api: Api,
  org?: string | null,
  page = 1,
  perPage = 50,
): Promise<Paged<OwnedAgent> | null> {
  try {
    const { data, headers } = await api.v3read<Json[] | null>(
      `${base(org)}?per_page=${perPage}&page=${page}`,
    );
    // An empty answer parses as null.
    return paged((data ?? []).map(agent), headers, page, perPage);
  } catch (e) {
    if (
      org !== undefined &&
      org !== null &&
      org !== "" &&
      e instanceof ApiError &&
      (e.status === 404 || e.status === 403)
    )
      return null;
    throw e;
  }
}

/** A page of the agents you started (see listAgents). */
export async function listMyAgents(
  api: Api,
  page = 1,
): Promise<Paged<OwnedAgent>> {
  return (await listAgents(api, null, page)) ?? paged([], new Headers(), 1, 50);
}
