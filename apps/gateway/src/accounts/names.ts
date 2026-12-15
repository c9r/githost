// Logins and repository names (MODEL.md §1).

/** GitHub's login rule: 1–39 characters, starting with a letter or digit. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,38}$/;
/** Agents made by `POST /acceptance/agents` keep the rule the acceptance interface had. */
const ACCEPTANCE_LOGIN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
/** The longest login of any kind: an owned agent's, an acceptance-length owner, `/`, a name (scopedParts). */
export const MAX_LOGIN = 100 + 1 + 39;

/** Top-level paths of the UI and the API: no account may take them. */
export const RESERVED = new Set(
  [
    // Ours: the API, the UI's top-level pages (apps/web/src/pages) and static files.
    "api acceptance-admin settings notifications orgs login logout signin signout new explore search admin internal healthz",
    // githost's MCP server and, with the owner's connector, its OAuth endpoints (src/mcp/mcp.ts).
    "mcp oauth",
    // The documentation and the changelog, served on every instance (apps/web/src/pages/docs, changelog).
    "docs changelog",
    "assets _astro r repos agents activity reviews pulls issues seen 404 429 500 favicon.svg favicon.ico robots.txt manifest.webmanifest",
    // GitHub's top-level paths an owner page could be confused with, kept free as the UI grows.
    "user users organizations dashboard about features marketplace sponsors topics trending collections",
    "codespaces copilot join sessions session password_reset site security contact pricing enterprise apps",
    "account stars watching gist gists raw releases",
    // Where every avatar_url points (`/avatars/<login>`, api/shapes.ts): an account by this name would own those paths.
    "avatars",
    // Identities the host acts as itself, so no account can pass for them: CI's job-token bot (ci JOB_ACTOR).
    "github-actions",
    // The username gh's git credential helper sends with a token (auth/credentials.ts).
    "x-access-token",
  ]
    .join(" ")
    .split(" "),
);

/** The built-in org that owns acceptance agents and repositories. */
export const ACCEPTANCE_ORG = "acceptance";

/** The error for a login that failed validLogin/validAcceptanceLogin: names a reserved one. */
export const invalidLogin = (base: string, s: unknown): string =>
  typeof s === "string" && RESERVED.has(s.toLowerCase())
    ? `${base}: "${s}" is reserved`
    : base;
/**
 * The second segments of `/users/{u}/…` that are endpoints, GitHub's and ours: an agent may not be
 * named one, so `/users/acme/repos` is always acme's repositories and never the agent acme/repos.
 */
export const USER_ENDPOINTS = new Set(
  [
    "events received_events followers following gists starred subscriptions orgs repos keys",
    "gpg_keys ssh_signing_keys hovercard packages projects settings docker installation attestations",
    "social_accounts",
    // Ours (api/agents.ts, api/tokens.ts, api/v3-repos.ts, runners/budget-routes.ts, runners/reach-routes.ts).
    "tokens retire restore adopt memberships repository_invitations agents sessions runners messages budget reach",
  ]
    .join(" ")
    .split(" "),
);

/**
 * An owned agent's login: `owner/name` (program project/product users-and-agents-2026-12-13.md).
 * Agents an administrator makes without an owner, the acceptance interface's included, keep bare
 * global names. The name is unique within its owner; the directory's one login column, with its
 * unique lower-cased copy, holds the whole string, so the global uniqueness of `acme/reviewer` is
 * exactly per-owner uniqueness of `reviewer`.
 */
/**
 * An agent's page on the site, `/agents/<login>`: an owned agent's is `/agents/<owner>/<name>`,
 * each segment encoded and the slash kept. The web builds the same path (apps/web/src/lib/format.ts
 * agentPath); tests/paths/agent-urls.test.ts holds the two together. Every URL the gateway gives
 * out to an agent's page or session (notifications, MCP, Agent-Session trailers) is built here.
 */
export const agentPage = (login: string): string =>
  `/agents/${login.split("/").map(encodeURIComponent).join("/")}`;
export const scopedLogin = (owner: string, name: string): string =>
  `${owner}/${name}`;

/** An owned agent's login's owner and name, or null for any other login. */
export function scopedParts(
  login: string,
): { owner: string; name: string } | null {
  const i = login.indexOf("/");
  if (i < 0) return null;
  const owner = login.slice(0, i);
  const name = login.slice(i + 1);
  return (LOGIN.test(owner) || ACCEPTANCE_LOGIN.test(owner)) && LOGIN.test(name)
    ? { owner, name }
    : null;
}

/** Whether `s` is a name an owned agent may take: a login, not reserved, not a `/users` endpoint. */
export const validAgentName = (s: string): boolean =>
  validLogin(s) && !USER_ENDPOINTS.has(s.toLowerCase());

/** Whether `s` could be any account's login (a token's claimed login is checked before any DO call). */
export const loginShaped = (s: string): boolean =>
  LOGIN.test(s) || ACCEPTANCE_LOGIN.test(s) || scopedParts(s) !== null;

/** Whether `s` names an account of any kind: a user's, an org's, an instance agent's or an owned agent's. */
export const validAccountLogin = (s: string): boolean =>
  validLogin(s) || scopedParts(s) !== null;
export const validLogin = (s: string): boolean =>
  LOGIN.test(s) && !RESERVED.has(s.toLowerCase());
export const validAcceptanceLogin = (s: string): boolean =>
  ACCEPTANCE_LOGIN.test(s) && !RESERVED.has(s.toLowerCase());

export function validRepoName(name: string): boolean {
  return (
    /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(name) && !name.endsWith(".git")
  );
}

export const validTeamSlug = (s: string): boolean =>
  /^[a-z0-9][a-z0-9_-]{0,99}$/.test(s);

export const slugify = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);

/**
 * A repository named by the old one-segment form or `owner/name`. The one-segment form means
 * `acceptance/<name>` (the URLs the acceptance interface fixed).
 */
export interface RepoName {
  owner: string;
  name: string;
  /** `owner/name`, as created. */
  full: string;
  /** The name the old `/api/*`, the index and the UI use: `<name>` for acceptance repos. */
  handle: string;
}

/**
 * The repository's page in the UI, `<origin>/<owner>/<name>`, as GitHub's `html_url`. Every
 * html_url the gateway builds starts here; add `/pull/<n>`, `/issues/<n>`, … after it.
 */
export const repoHtmlUrl = (
  origin: string,
  r: Pick<RepoName, "owner" | "name">,
): string =>
  `${origin}/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}`;

export function repoName(owner: string, name: string): RepoName {
  const full = `${owner}/${name}`;
  return {
    owner,
    name,
    full,
    handle: owner.toLowerCase() === ACCEPTANCE_ORG ? name : full,
  };
}

/** `x` or `owner/x` → the repository, or undefined if malformed. */
export function parseRepo(s: string): RepoName | undefined {
  const i = s.indexOf("/");
  if (i < 0) return validRepoName(s) ? repoName(ACCEPTANCE_ORG, s) : undefined;
  const owner = s.slice(0, i);
  const name = s.slice(i + 1);
  if (
    !(LOGIN.test(owner) || ACCEPTANCE_LOGIN.test(owner)) ||
    !validRepoName(name)
  )
    return undefined;
  return repoName(owner, name);
}

/** The Repo DO's name: the full name, lowercased. */
export const repoKey = (r: RepoName): string => r.full.toLowerCase();

/** Where the engine and R2 keep a repository's packs: its numeric id, so renames don't move bytes. */
export const storageKey = (id: number): string => `r${id}`;

/** A repository that exists: its names, its id and where its packs are kept. */
export interface RepoRef extends RepoName {
  id: number;
  key: string;
}

export const repoRef = (r: RepoName, id: number): RepoRef => ({
  ...r,
  id,
  key: storageKey(id),
});
