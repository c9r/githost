// Logins and repository names (MODEL.md §1).

/** GitHub's login rule: 1–39 characters, starting with a letter or digit. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,38}$/;
/** Agents made by `POST /acceptance/agents` keep the rule the acceptance interface had. */
const ACCEPTANCE_LOGIN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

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
/** Whether `s` could be any account's login (a token's claimed login is checked before any DO call). */
export const loginShaped = (s: string): boolean =>
  LOGIN.test(s) || ACCEPTANCE_LOGIN.test(s);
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

/** `x` or `owner/x` → the repository, or null if malformed. */
export function parseRepo(s: string): RepoName | null {
  const i = s.indexOf("/");
  if (i < 0) return validRepoName(s) ? repoName(ACCEPTANCE_ORG, s) : null;
  const owner = s.slice(0, i);
  const name = s.slice(i + 1);
  if (
    !(LOGIN.test(owner) || ACCEPTANCE_LOGIN.test(owner)) ||
    !validRepoName(name)
  )
    return null;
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
