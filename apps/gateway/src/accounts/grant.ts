// An agent's grant (V2, program agents-tree.md "The rule": grants only narrow). The fine-grained
// token's shape, `{permissions, repositories, refs?, expires_at?}`, with repositories kept by id
// (a rename never changes what a grant covers) and shown as owner/name. Checked once, at creation:
// a new agent's grant must lie within its creator's (a person's is everything its roles allow).
import { TOKEN_PERMISSIONS } from "../auth/actions";
import type { AgentGrant } from "../auth/can";
import { parsePaths, pathsExceed } from "../auth/paths";
import { query } from "../d1";
import { normalizePattern } from "../patterns";

/** At most this many repositories in a grant (a token's limit). */
export const MAX_GRANT_REPOS = 100;
/** At most this many ref patterns. */
export const MAX_GRANT_REFS = 20;

/** A grant as the API takes it, before its repositories are resolved; or the refusal's words. */
export type GrantInput = {
  permissions: Record<string, "read" | "write">;
  repositories: string[] | "all";
  /** undefined: no ref restriction (the API's null or absent refs). */
  refs: string[] | undefined;
  /** undefined: every path (the API's null or absent paths); see auth/paths.ts. */
  paths: string[] | undefined;
  expiresAt: number | null;
  /** V9: its budget in micro-dollars (the API's budget_usd); null: none given. Not part of what
   *  authorizes (AgentGrant): it's kept on the agent (runners/budget-sql.ts). */
  budget: number | null;
};

/** The largest budget one agent may be given, USD. */
export const MAX_BUDGET_USD = 1_000_000;

/** A budget_usd as the API takes it: micro-dollars, null when absent, or the refusal's words. */
export function parseBudget(
  v: unknown,
  what = "budget_usd",
): number | null | string {
  if (v === undefined || v === null) return null;
  if (
    typeof v !== "number" ||
    !Number.isFinite(v) ||
    v < 0 ||
    v > MAX_BUDGET_USD
  )
    return `${what} must be a number of US dollars from 0 to ${MAX_BUDGET_USD}`;
  return Math.round(v * 1_000_000);
}

export function parseGrant(v: unknown, now = Date.now()): GrantInput | string {
  if (v === null || typeof v !== "object" || Array.isArray(v))
    return 'grant must be an object: {"permissions", "repositories", "refs"?, "paths"?, "expires_at"?, "budget_usd"?}';
  const g = v as Record<string, unknown>;
  const p = g.permissions;
  if (p === null || typeof p !== "object" || Array.isArray(p))
    return 'grant.permissions must be an object, e.g. {"contents": "write"}';
  const permissions: Record<string, "read" | "write"> = {};
  for (const [k, lvl] of Object.entries(p as Record<string, unknown>)) {
    if (!(TOKEN_PERMISSIONS as readonly string[]).includes(k))
      return `unknown permission ${k}; one of ${TOKEN_PERMISSIONS.join(", ")}`;
    if (lvl !== "read" && lvl !== "write")
      return `permission ${k} must be read or write`;
    permissions[k] = lvl;
  }
  const r = g.repositories;
  let repositories: string[] | "all";
  if (r === undefined || r === "all") repositories = "all";
  else if (
    Array.isArray(r) &&
    r.length <= MAX_GRANT_REPOS &&
    r.every((x) => typeof x === "string" && /^[^/\s]+\/[^/\s]+$/.test(x))
  )
    repositories = [...new Set((r as string[]).map((x) => x.toLowerCase()))];
  else
    return `grant.repositories must be "all" or a list of at most ${MAX_GRANT_REPOS} "owner/name"`;
  let refs: string[] | undefined;
  if (g.refs !== undefined && g.refs !== null) {
    if (
      !Array.isArray(g.refs) ||
      g.refs.length === 0 ||
      g.refs.length > MAX_GRANT_REFS ||
      !g.refs.every(
        (x) => typeof x === "string" && x.length > 0 && x.length <= 200,
      )
    )
      return `grant.refs must be a list of 1 to ${MAX_GRANT_REFS} ref patterns`;
    refs = [...new Set((g.refs as string[]).map((x) => normalizePattern(x)))];
  }
  let paths: string[] | undefined;
  if (g.paths !== undefined && g.paths !== null) {
    const p = parsePaths(g.paths, "grant.paths");
    if (typeof p === "string") return p;
    paths = p;
  }
  let expiresAt: number | null = null;
  if (g.expires_at !== undefined && g.expires_at !== null) {
    const raw = g.expires_at;
    expiresAt =
      typeof raw === "string" || typeof raw === "number"
        ? Date.parse(String(raw))
        : Number.NaN;
    if (!Number.isFinite(expiresAt) || expiresAt <= now)
      return "grant.expires_at must be an ISO 8601 time in the future";
  }
  const budget = parseBudget(g.budget_usd, "grant.budget_usd");
  if (typeof budget === "string") return budget;
  return { permissions, repositories, refs, paths, expiresAt, budget };
}

/** Repository ids by owner/name (lower case), from the directory: one D1 query. */
export async function repoIds(
  env: object,
  names: string[],
): Promise<Map<string, number>> {
  if (names.length === 0) return new Map();
  const rows = await query<{ id: number; full_name_lc: string }>(
    env,
    "accounts",
    {
      sql: "SELECT id, full_name_lc FROM repos WHERE full_name_lc IN (SELECT lower(value) FROM json_each(?))",
      params: [JSON.stringify(names.slice(0, MAX_GRANT_REPOS))],
    },
  );
  return new Map(rows.map((r) => [r.full_name_lc, r.id]));
}

/** owner/name by repository id, from the directory: one D1 query (what a grant shows). */
export async function repoNames(
  env: object,
  ids: number[],
): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = await query<{ id: number; owner: string; name: string }>(
    env,
    "accounts",
    {
      sql: "SELECT id, owner, name FROM repos WHERE id IN (SELECT value FROM json_each(?))",
      params: [JSON.stringify(ids.slice(0, MAX_GRANT_REPOS))],
    },
  );
  return new Map(rows.map((r) => [r.id, `${r.owner}/${r.name}`]));
}

const LEVEL = { read: 1, write: 2 } as const;

/** A grant as stored (grant_json): refs or paths null or absent for "no restriction", as written before. */
export type StoredGrant = Omit<AgentGrant, "refs" | "paths"> & {
  refs?: string[] | null | undefined;
  paths?: string[] | null | undefined;
};

/**
 * A stored grant, read once: null or absent refs are no restriction (undefined). An empty list is
 * kept: it allows no ref, and "none" read from storage must never widen to "all" (auth fails
 * closed).
 */
export function storedGrant(g: StoredGrant): AgentGrant {
  const { refs, paths, ...rest } = g;
  return {
    ...rest,
    ...(refs === null || refs === undefined ? {} : { refs }),
    ...(paths === null || paths === undefined ? {} : { paths }),
  };
}

/**
 * Whether `child` lies within `parent` (null: a person's, everything): the words naming what
 * exceeds it, or null. Permissions by level, repositories as a set (by id), refs as a set of
 * patterns (the child must keep every one the parent has, or narrower ones it lists itself, which
 * this checks as a subset), paths each inside one of the parent's (a folder within a folder, or a
 * file within either), and expiry no later.
 */
export function exceeds(
  child: AgentGrant,
  parent: AgentGrant | null,
  names: (id: number) => string = (id) => `repository ${id}`,
): string | null {
  if (parent === null) return null;
  for (const [k, lvl] of Object.entries(child.permissions)) {
    const have = parent.permissions[k];
    if (have === undefined || LEVEL[lvl] > LEVEL[have])
      return `permission ${k}: ${lvl} exceeds the creator's grant (${have !== undefined ? `${k}: ${have}` : `no ${k}`})`;
  }
  if (parent.repositories !== "all") {
    if (child.repositories === "all")
      return 'repositories "all" exceeds the creator\'s grant (a list)';
    const extra = child.repositories.find(
      (id) => !(parent.repositories as number[]).includes(id),
    );
    if (extra !== undefined)
      return `${names(extra)} is outside the creator's grant`;
  }
  const parentRefs = parent.refs;
  if (parentRefs !== undefined) {
    const childRefs = child.refs;
    if (childRefs === undefined)
      return parentRefs.length === 0
        ? "refs: the creator's grant allows no refs"
        : `refs: the creator's grant is limited to ${parentRefs.join(", ")}`;
    const extra = childRefs.find((p) => !parentRefs.includes(p));
    if (extra !== undefined)
      return `ref pattern ${extra} is outside the creator's grant (${parentRefs.join(", ")})`;
  }
  const parentPaths = parent.paths;
  if (parentPaths !== undefined) {
    const childPaths = child.paths;
    if (childPaths === undefined)
      return `paths: the creator's grant is limited to ${parentPaths.join(", ")}`;
    const extra = pathsExceed(childPaths, parentPaths);
    if (extra !== null)
      return `path ${extra} is outside the creator's grant (${parentPaths.join(", ")})`;
  }
  if (
    parent.expiresAt !== null &&
    (child.expiresAt === null || child.expiresAt > parent.expiresAt)
  )
    return `expires_at must be no later than the creator's grant (${new Date(parent.expiresAt).toISOString()})`;
  return null;
}

/** An agent's grant as the API shows it: repositories by owner/name (null: everything its roles allow). */
export function grantJson(g: AgentGrant | null, names: Map<number, string>) {
  if (g === null) return null;
  return {
    permissions: g.permissions,
    repositories:
      g.repositories === "all"
        ? "all"
        : g.repositories.map((id) => names.get(id) ?? `#${id}`),
    refs: g.refs ?? null,
    paths: g.paths ?? null,
    expires_at:
      g.expiresAt == null ? null : new Date(g.expiresAt).toISOString(),
  };
}
