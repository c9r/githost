// Fine-grained tokens, read and written through platform's /api/v3/user/tokens (or, for an agent
// you own, /api/v3/users/:agent/tokens): docs/api/auth.md, "Fine-grained tokens". This adapter is the
// only place that knows the shapes. Each call is one subrequest.
import type { Api } from "./api";

/** The permissions a token can carry, in the order the form shows them. */
export const TOKEN_PERMISSIONS = [
  { key: "contents", label: "Contents", hint: "clone, fetch, push" },
  { key: "pull_requests", label: "Pull requests", hint: "open, review, merge" },
  { key: "issues", label: "Issues", hint: "open, comment, triage" },
  { key: "checks", label: "Checks", hint: "report check runs" },
  { key: "actions", label: "Actions", hint: "re-run and cancel workflow runs" },
  {
    key: "repository_hooks",
    label: "Webhooks",
    hint: "manage repository webhooks",
  },
  { key: "administration", label: "Administration", hint: "settings, delete" },
  { key: "metadata", label: "Metadata", hint: "read repository metadata" },
] as const;
export type TokenPermission = (typeof TOKEN_PERMISSIONS)[number]["key"];
export type Access = "read" | "write";

export interface Token {
  id: string;
  name: string;
  fullAccess: boolean;
  permissions: Partial<Record<TokenPermission, Access>>;
  /** "all", or `owner/name`s. */
  repositories: "all" | string[];
  refs: string[] | null;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  createdAt: number | null;
}
export interface NewToken {
  name: string;
  permissions: Partial<Record<TokenPermission, Access>>;
  repositories: "all" | string[];
  /** ISO time; null: never (agents only); undefined: the API's default (90 days for people). */
  expiresAt?: string | null;
}

type Json = Record<string, unknown>;

/** A string or number field as text; anything else (absent, null, an object) as "". */
function scalarText(v: unknown): string {
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
}
const time = (v: unknown) => (typeof v === "string" ? Date.parse(v) : null);
const base = (agent?: string | null) =>
  agent !== undefined && agent !== null && agent !== ""
    ? `/users/${encodeURIComponent(agent)}/tokens`
    : "/user/tokens";

function token(t: Json): Token {
  const repos = t.repositories;
  return {
    id: scalarText(t.id),
    name: typeof t.name === "string" ? t.name : "(unnamed)",
    fullAccess: t.full_access === true,
    permissions: (t.permissions as Token["permissions"] | undefined) ?? {},
    repositories: Array.isArray(repos) ? repos.map(String) : "all",
    refs: Array.isArray(t.refs) ? t.refs.map(String) : null,
    expiresAt: time(t.expires_at),
    lastUsedAt: time(t.last_used_at),
    revokedAt: time(t.revoked_at),
    createdAt: time(t.created_at),
  };
}

/**
 * The viewer's tokens, or an owned agent's; newest first, live ones before revoked ones. `cut`: the
 * gateway listed every live token but left out older ended ones.
 */
export async function listTokens(
  api: Api,
  agent?: string | null,
): Promise<{ tokens: Token[]; cut: boolean }> {
  const { data, headers } = await api.v3read<Json[] | null>(base(agent));
  // An empty answer parses as null.
  const list = (data ?? []).map(token);
  const revoked = (t: Token) => Number(t.revokedAt !== null);
  const tokens = list.sort((a, b) => {
    const live = revoked(a) - revoked(b);
    return live !== 0 ? live : (b.createdAt ?? 0) - (a.createdAt ?? 0);
  });
  return { tokens, cut: headers.get("x-githost-truncated") === "true" };
}

/** Creates a token; the secret is in the answer only, once. */
export async function createToken(
  api: Api,
  t: NewToken,
  agent?: string | null,
): Promise<{ token: Token; secret: string }> {
  const body: Json = {
    name: t.name,
    permissions: t.permissions,
    repositories: t.repositories,
  };
  if (t.expiresAt !== undefined) body.expires_at = t.expiresAt;
  const r = await api.v3send<Json>("POST", base(agent), body);
  return { token: token(r), secret: scalarText(r.token) };
}

export async function revokeToken(
  api: Api,
  id: string,
  agent?: string | null,
): Promise<void> {
  await api.v3send<void>("DELETE", `${base(agent)}/${encodeURIComponent(id)}`);
}

/** "Contents: write, Issues: read" (or "Full access"). */
export function describePermissions(
  t: Pick<Token, "fullAccess" | "permissions">,
): string {
  if (t.fullAccess) return "Full access";
  const parts = TOKEN_PERMISSIONS.filter(
    (p) => t.permissions[p.key] !== undefined,
  ).map((p) => `${p.label}: ${t.permissions[p.key]}`);
  return parts.length > 0 ? parts.join(", ") : "No permissions";
}
