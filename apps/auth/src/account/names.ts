// Logins: who may be named what (ported from the gateway's accounts/names.ts as is; repository
// names are repo's). auth owns them: it makes every account, so it is the one place a login is
// checked. RESERVED also keeps account names off every top-level path the host serves, auth's
// own routed paths included (routes.ts PUBLIC; test/routes.test.ts holds the two together).

/**
 * Any login an account may have been given: 1–39 characters, starting with a letter or digit. What
 * a request may name, so an account made before NEW_LOGIN is still found.
 */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,38}$/;
/**
 * GitHub's rule for a new login: letters, digits and single hyphens, neither first nor last, 1–39
 * characters. No dots or underscores, so two logins never differ only in punctuation (foo-bar and
 * foo_bar would read as one person); hyphens can't double or end one for the same reason.
 */
const NEW_LOGIN = /^(?=.{1,39}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
/** Agents made by `POST /acceptance/agents` keep the rule the acceptance interface had. */
const ACCEPTANCE_LOGIN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/** Top-level paths of the UI and the API: no account may take them. */
const RESERVED = new Set(
  [
    // Ours: the API, the UI's top-level pages (apps/web/src/pages) and static files.
    "api acceptance-admin acceptance-agents settings notifications orgs login logout signin signout new explore search admin internal healthz",
    // githost's MCP server and, with the owner's connector, its OAuth endpoints (src/mcp/mcp.ts).
    "mcp oauth",
    // gh's Dev Tunnels calls for a codespace, served by api at the origin's root.
    "tunnels",
    // The documentation and the changelog, served on every instance (apps/web/src/pages/docs, changelog).
    "docs changelog",
    "assets _astro r repos agents activity reviews pulls issues seen 404 429 500 favicon.svg favicon.ico robots.txt manifest.webmanifest",
    // GitHub's top-level paths an owner page could be confused with, kept free as the UI grows.
    "user users organizations dashboard about features marketplace sponsors topics trending collections",
    "codespaces copilot join sessions session password_reset site security contact pricing enterprise apps",
    "account stars watching gist gists raw releases",
    // Where every avatar_url points (`/avatars/<login>`, api/shapes.ts): an account by this name would own those paths.
    "avatars",
    // auth's public paths on the apex (routes.ts PUBLIC): the Stripe webhook, at /billing/webhook.
    "billing",
    // web's OAuth consent page, where auth's /oauth/authorize sends the browser.
    "connect",
    // Identities the host acts as itself, so no account can pass for them: CI's job-token bot, and a
    // repository's mods (ci JOB_ACTOR).
    "github-actions githost-mods",
    // The username gh's git credential helper sends with a token (auth/credentials.ts).
    "x-access-token",
  ]
    .join(" ")
    .split(" "),
);

/** The built-in org that owns the acceptance interface's repositories (directory id 1). */
const ACCEPTANCE_ORG = "acceptance";

/**
 * The account that holds the acceptance interface's agents: a person nobody signs in as, owning no
 * repositories, so its agents reach the acceptance org's repositories only by the grants the
 * battery gives them (repo's reach gives an owner's agents the owner's standing, plat-git).
 */
const ACCEPTANCE_AGENTS = "acceptance-agents";

/** The error for a login that failed validLogin/validAcceptanceLogin: names a reserved one. */
const invalidLogin = (base: string, s: unknown): string =>
  typeof s === "string" && RESERVED.has(s.toLowerCase())
    ? `${base}: "${s}" is reserved`
    : base;
/**
 * The second segments of `/users/{u}/…` that are endpoints, GitHub's and ours: an agent may not be
 * named one, so `/users/acme/repos` is always acme's repositories and never the agent acme/repos.
 */
const USER_ENDPOINTS = new Set(
  [
    "events received_events followers following gists starred subscriptions orgs repos keys",
    "gpg_keys ssh_signing_keys hovercard packages projects settings docker installation attestations",
    "social_accounts",
    // Ours (api/agents.ts, api/tokens.ts, api/v3-repos.ts, runners/budget-routes.ts).
    "tokens retire restore adopt memberships repository_invitations agents sessions runners messages budget reach",
    "statuses timeline stop usage site_admin reassign",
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
const agentPage = (login: string): string =>
  `/agents/${login.split("/").map(encodeURIComponent).join("/")}`;
const scopedLogin = (owner: string, name: string): string => `${owner}/${name}`;

/** An owned agent's login's owner and name, or null for any other login. */
function scopedParts(login: string): { owner: string; name: string } | null {
  const i = login.indexOf("/");
  if (i < 0) return null;
  const owner = login.slice(0, i);
  const name = login.slice(i + 1);
  // The acceptance interface's agents keep its name rule.
  const nameOk =
    owner.toLowerCase() === ACCEPTANCE_AGENTS
      ? ACCEPTANCE_LOGIN.test(name)
      : LOGIN.test(name);
  return (LOGIN.test(owner) || ACCEPTANCE_LOGIN.test(owner)) && nameOk
    ? { owner, name }
    : null;
}

/** Whether `s` is a name an owned agent may take: a login, not reserved, not a `/users` endpoint. */
const validAgentName = (s: string): boolean =>
  validLogin(s) && !USER_ENDPOINTS.has(s.toLowerCase());

/**
 * Whether `s` is a name no agent may take for what it is, rather than for its shape: a reserved login,
 * or one of the `/users/{u}/…` endpoints. Its refusal says so (`invalid login: "x" is reserved`).
 */
const reservedAgentName = (s: string): boolean =>
  RESERVED.has(s.toLowerCase()) || USER_ENDPOINTS.has(s.toLowerCase());

/** Whether `s` could be any account's login (a token's claimed login is checked before any DO call). */
const loginShaped = (s: string): boolean =>
  LOGIN.test(s) || ACCEPTANCE_LOGIN.test(s) || scopedParts(s) !== null;

/** Whether `s` names an account of any kind: a user's, an org's, an instance agent's or an owned agent's. */
const validAccountLogin = (s: string): boolean =>
  validLogin(s) || scopedParts(s) !== null;
/** Whether a new account (a person, an organization) or an owned agent's name may be `s`. */
const validLogin = (s: string): boolean =>
  NEW_LOGIN.test(s) && !RESERVED.has(s.toLowerCase());
const validAcceptanceLogin = (s: string): boolean =>
  ACCEPTANCE_LOGIN.test(s) && !RESERVED.has(s.toLowerCase());

export {
  reservedAgentName,
  ACCEPTANCE_AGENTS,
  ACCEPTANCE_LOGIN,
  ACCEPTANCE_ORG,
  LOGIN,
  NEW_LOGIN,
  RESERVED,
  USER_ENDPOINTS,
  agentPage,
  invalidLogin,
  loginShaped,
  scopedLogin,
  scopedParts,
  validAccountLogin,
  validAcceptanceLogin,
  validAgentName,
  validLogin,
};
