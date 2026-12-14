// Agents you started, through platform's /api/v3/user/agents (create, list, revoke), an org's agents
// (the same calls under /api/v3/orgs/:org/agents, managed by its owners; pass `org`), and the
// profile write, PATCH /api/v3/user. The shapes are plat-accounts' (agents-and-profile
// increment); this adapter is the only place that knows them. Behind FEATURES.userAgents and
// FEATURES.profileWrite (lib/nav.ts) until that increment is on main. Each call is one subrequest.
import { ApiError, type Api } from "./api";
import { paged, type Paged } from "./paging";
import { formText } from "./form";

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
  return (
    (await listAgents(api, null, page)) ??
    paged([], new Headers(), 1, 50)
  );
}

export async function createAgent(
  api: Api,
  login: string,
  name?: string | null,
  org?: string | null,
): Promise<OwnedAgent> {
  return agent(
    await api.v3send<Json>("POST", base(org), {
      login,
      ...(name !== undefined && name !== null && name !== "" ? { name } : {}),
    }),
  );
}

/** Revokes the agent: every token and session ends and stays ended (minting a token answers 409)
 *  until it is restored. The account, its grants (granting nothing) and its history stay. */
export async function revokeAgent(
  api: Api,
  login: string,
  org?: string | null,
): Promise<void> {
  await api.v3send<void>("DELETE", `${base(org)}/${encodeURIComponent(login)}`);
}

/** The one way back from a revocation; the agent then needs a new token. */
export async function restoreAgent(
  api: Api,
  login: string,
  org?: string | null,
): Promise<OwnedAgent> {
  return agent(
    await api.v3send<Json>(
      "POST",
      `${base(org)}/${encodeURIComponent(login)}/restore`,
    ),
  );
}

/** The agents pages' POST (create, revoke, restore), for /settings/agents and /orgs/:org/agents:
 *  where to redirect (303), or the create form's error to show. API refusals other than a bad
 *  login come back as a `failed=` flash; a 5xx throws. */
export async function agentsAction(
  api: Api,
  form: FormData,
  at: {
    org?: string | null;
    here: string;
    tokensFor: (login: string, q?: Record<string, string>) => string;
  },
): Promise<{ redirect: string } | { formError: string } | null> {
  const action = formText(form, "action");
  const login = formText(form, "login").trim();
  const flash = (q: Record<string, string>) =>
    `${at.here}?${new URLSearchParams(q)}`;
  try {
    if (action === "create") {
      const name = formText(form, "name").trim();
      if (login === "")
        return {
          formError: "Give the agent a login: letters, digits and hyphens.",
        };
      const a = await createAgent(
        api,
        login,
        name !== "" ? name : null,
        at.org,
      );
      return {
        redirect: at.tokensFor(a.login, {
          new: "1",
          done: `${a.login} is created. Give it a token so it can work.`,
        }),
      };
    }
    if (action === "revoke") {
      await revokeAgent(api, login, at.org);
      return {
        redirect: flash({
          done: `${login} is revoked: its tokens and sessions have ended, and it can't get new ones until it's restored.`,
        }),
      };
    }
    if (action === "restore") {
      await restoreAgent(api, login, at.org);
      return {
        redirect: at.tokensFor(login, {
          new: "1",
          done: `${login} is restored. Its old tokens and sessions stay ended: give it a new token.`,
        }),
      };
    }
    return null;
  } catch (e) {
    if (!(e instanceof ApiError) || e.status >= 500) throw e;
    if (action === "create")
      return {
        formError:
          e.status === 422
            ? `That login won't do: ${e.message}.`
            : `The agent wasn't created: ${e.message}.`,
      };
    return { redirect: flash({ failed: `That didn't work: ${e.message}.` }) };
  }
}

/** PATCH /api/v3/user: your display name and bio. */
export async function updateProfile(
  api: Api,
  p: { name?: string; bio?: string },
): Promise<void> {
  await api.v3send<unknown>("PATCH", "/user", p);
}
