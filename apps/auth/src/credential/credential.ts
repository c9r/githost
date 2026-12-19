// The credential aspect: an account's tokens and sessions, the token format, and the wire types of
// verify, sign-in and the token routes.
//
// The format (scoped-agents.md, phase 2): `gh<k>_` + 43 base64url characters (256 random bits) +
// `.<v>.<accountId>`. The id tail routes a token straight to its account's object with no lookup;
// `v` is the format's version, so a later change is told apart without guessing. The secret is
// never stored: a token is found by the SHA-256 of its whole text, tail included, hex (256-bit
// secrets need no KDF). The tail picks the object, so the object checks it too: verify compares the
// parsed id with its own before the lookup, and the hash covers the tail, so a token whose tail was
// changed to another account's id matches nothing there.
//
// Shapes verify refuses on sight, before any lookup, with the one 401 (`refusalOf`): the format
// before phase 2 (login-tailed), a job token (`ghs_`, repo's; it never reaches auth), a runner
// credential (`ghn_`, which /runner/verify takes), and the connector's refresh tokens and codes
// (which only /connector/token takes).
//
// The format before phase 2 ended in the account's login instead. It is refused on its shape alone,
// so the refusal says nothing about whether a login exists.

import type * as Account from "../account/account.ts";
import type * as Claims from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type * as Rate from "@githost/lib/ratelimit";
import type * as Routes from "../routes.ts";

/**
 * p: a personal access token; s: a web session (`gho_`, GitHub's OAuth user-token prefix); u, r and
 * c: the connector's access token, refresh token and authorization code; a: an agent's session
 * token, minted for its runner; n: a runner's credential, whose tail is its owner's id (a Runner
 * row's hash, src/runner/); w: an agent's session in its browser, the page cookie (`ghw_`); b: the
 * one-time code a session's token gets to sign a browser in with (`ghb_`, only /signin/session takes
 * it). Only p and s are Token rows; a, w and b are kept beside their session (credential/0002, 0009).
 */
type TokenKind = "p" | "s" | "u" | "r" | "c" | "a" | "n" | "w" | "b";

/** The kinds kept in the Token table. */
type StoredTokenKind = "p" | "s";

/**
 * The kinds POST /verify takes as its bearer: personal tokens, web sessions, the connector's access
 * tokens (mcp's OAuth clients), agents' session tokens (an agent working on its runner), and an
 * agent's browser session (only for web's pages: verify refuses it to any other caller).
 */
type VerifiedTokenKind = "p" | "s" | "u" | "a" | "w";

const VERIFIED_KINDS: ReadonlySet<TokenKind> = new Set([
  "p",
  "s",
  "u",
  "a",
  "w",
]);

/** The format version this release mints. */
const TOKEN_VERSION = 1;

const SECRET_LENGTH = 43;
const PREFIX_OF_KIND: Readonly<Record<TokenKind, string>> = {
  p: "ghp_",
  s: "gho_",
  u: "ghu_",
  r: "ghr_",
  c: "ghc_",
  a: "gha_",
  n: "ghn_",
  w: "ghw_",
  b: "ghb_",
};
const KIND_OF_LETTER: Readonly<Record<string, TokenKind>> = {
  p: "p",
  o: "s",
  u: "u",
  r: "r",
  c: "c",
  a: "a",
  n: "n",
  w: "w",
  b: "b",
};
const TOKEN_FORMAT =
  /^gh([pourcanwb])_([A-Za-z0-9_-]{43})\.([1-9][0-9]{0,5})\.([1-9][0-9]{0,15})$/;
/** The format before phase 2: the secret, then a login (an owned agent's included). */
const LOGIN_TAILED_FORMAT = /^gh[pourcanwb]_[A-Za-z0-9_-]{43}.+$/;

/** What a token names, read from its text alone. */
interface ParsedToken {
  readonly kind: TokenKind;
  readonly version: number;
  readonly accountId: number;
}

/** A token's address in its account. */
interface TokenRef {
  readonly accountId: number;
  readonly tokenId: string;
}

/** A fine-grained token's narrowing; a full token has none. */
interface TokenLimits {
  readonly permissions: Readonly<Record<string, "read" | "write">>;
  /** Repository ids (the gateway resolves names before it asks). */
  readonly repositories: "all" | readonly number[];
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

/** The kind of credential a token's maker presented. */
type MadeWith = Claims.Credential["kind"];

/** What defines a token. Its id is minted with it, so Def extends Ref. */
interface TokenDef extends TokenRef, TokenLimits {
  /** The organization whose agents it manages ("agents: write"); null: none. Never a full token's. */
  readonly agentsOrg: number | null;
  readonly kind: StoredTokenKind;
  readonly name: string;
  /** SHA-256 of the token, hex. */
  readonly hash: string;
  readonly full: boolean;
  readonly expiresAt: number | null;
  /** A session's: the personal token whose sign-in opened it; null otherwise. */
  readonly openedBy: string | null;
  /** Who made it: null for a session, or with no principal. */
  readonly madeBy: number | null;
  /** What its maker presented: null with no maker, or for a token from before it was kept. */
  readonly madeWith: MadeWith | null;
  /**
   * Its person's own hands (gh's device flow): what they do with it is shown as theirs alone. Any
   * other personal token's acts are shown as its name's, for its person (githost#112).
   */
  readonly ownHands: boolean;
}

interface TokenVal extends TokenDef {
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  readonly createdAt: number;
  /**
   * A personal token's program's app id, random (lib's newTokenAppId): what its acts carry as
   * GitHub's performed_via_github_app, and what GET /apps/:appId finds it by. A rotation keeps it.
   * null for a session (githost#112).
   */
  readonly appId: number | null;
}

/** The SQL row: booleans as 0 or 1, the narrowing as JSON. */
type TokenRow = {
  readonly accountId: number;
  readonly tokenId: string;
  readonly kind: StoredTokenKind;
  readonly name: string;
  readonly hash: string;
  readonly full: number;
  readonly permissions: string;
  readonly repositories: string;
  readonly refs: string | null;
  readonly paths: string | null;
  readonly expiresAt: number | null;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  readonly createdAt: number;
  readonly openedBy: string | null;
  readonly agentsOrg: number | null;
  readonly madeBy: number | null;
  readonly madeWith: string | null;
  readonly ownHands: number;
  readonly appId: number | null;
};

/** A stored row that doesn't decode: the row is damaged, never the caller's error. */
function malformed(column: string): Error {
  return new Error("token row: malformed " + column);
}

function decodePermissions(text: string): TokenLimits["permissions"] {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw malformed("permissions");
  const entries: [string, unknown][] = Object.entries(value);
  const permissions: Record<string, "read" | "write"> = {};
  for (const [name, level] of entries) {
    if (level !== "read" && level !== "write") throw malformed("permissions");
    permissions[name] = level;
  }
  return permissions;
}

function decodeRepositories(text: string): TokenLimits["repositories"] {
  const value: unknown = JSON.parse(text);
  if (value === "all") return "all";
  if (!Array.isArray(value)) throw malformed("repositories");
  const items: unknown[] = value;
  const ids: number[] = [];
  for (const id of items) {
    if (typeof id !== "number" || !Number.isSafeInteger(id))
      throw malformed("repositories");
    ids.push(id);
  }
  return ids;
}

function decodeStrings(column: string, text: string | null): string[] | null {
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value)) throw malformed(column);
  const items: unknown[] = value;
  const strings: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") throw malformed(column);
    strings.push(item);
  }
  return strings;
}

function decodeMadeWith(text: string | null): MadeWith | null {
  switch (text) {
    case null:
    case "signed-in":
    case "token":
    case "session":
    case "browser":
    case "connector":
      return text;
    default:
      throw malformed("madeWith");
  }
}

/** A row as a token; a row that doesn't decode throws rather than pass for one. */
function fromTokenRow(row: TokenRow): TokenVal {
  return {
    ...row,
    full: row.full !== 0,
    ownHands: row.ownHands !== 0,
    permissions: decodePermissions(row.permissions),
    repositories: decodeRepositories(row.repositories),
    refs: decodeStrings("refs", row.refs),
    paths: decodeStrings("paths", row.paths),
    madeWith: decodeMadeWith(row.madeWith),
  };
}

/** SHA-256 of the token's whole text, tail included, hex: how a token is found. */
async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** A new token's text for account `accountId`. */
function mintToken(kind: TokenKind, accountId: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  if (secret.length !== SECRET_LENGTH) throw new Error("token: secret length");
  return PREFIX_OF_KIND[kind] + secret + "." + TOKEN_VERSION + "." + accountId;
}

/** What `token` names, or undefined when it isn't one of this format's. */
function parseToken(token: string): ParsedToken | undefined {
  const match = TOKEN_FORMAT.exec(token);
  if (match === null) return undefined;
  const kind = KIND_OF_LETTER[match[1] ?? ""];
  const version = Number(match[3]);
  const accountId = Number(match[4]);
  if (kind === undefined || !Number.isSafeInteger(accountId)) return undefined;
  return { kind, version, accountId };
}

/**
 * The refusal of a credential: the same body whatever was wrong with it, but for an ended agent's
 * own token (endedAgent).
 */
const BAD_CREDENTIALS = {
  type: "bad_credentials",
  message: "Bad credentials",
} as const;

/** The types of endedAgent's refusals. */
const AGENT_REVOKED = "agent-revoked";
const AGENT_RETIRED = "agent-retired";

/**
 * The 401 for a token an ended agent really held, found by its hash: that the agent was revoked or
 * retired, and when, so it can tell that from a broken token. Never who did it or why, nor that it
 * followed an agent above it: whoever holds a leaked token reads this too.
 */
function endedAgent(entity: {
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
}): HttpError {
  const { revokedAt, retiredAt } = entity;
  const at = new Date(retiredAt ?? revokedAt ?? 0)
    .toISOString()
    .replace(/\.\d+Z$/, "Z");
  return new HttpError({
    status: 401,
    type: retiredAt === null ? AGENT_REVOKED : AGENT_RETIRED,
    message:
      "This agent was " +
      (retiredAt === null ? "revoked" : "retired") +
      " at " +
      at,
  });
}

/** What endedAgent's refusal says, for a front to answer in place of its "bad credentials"; undefined for any other error. */
function endedAgentMessage(error: unknown): string | undefined {
  return error instanceof HttpError &&
    error.status === 401 &&
    (error.type === AGENT_REVOKED || error.type === AGENT_RETIRED)
    ? error.message
    : undefined;
}

/**
 * What a bearer for POST /verify names, or null when its shape alone refuses it: not this format
 * (login-tailed, a job token, a runner credential, anything else), a version this release doesn't
 * mint, or a kind verify doesn't take.
 * Refused with BAD_CREDENTIALS before any lookup, so a refusal looks the same however it came.
 * The client calls it before choosing the object; the object calls it again, and then checks that
 * the id is its own.
 */
function verifiable(token: string): ParsedToken | null {
  const parsed = parseToken(token);
  if (
    parsed === undefined ||
    parsed.version !== TOKEN_VERSION ||
    !VERIFIED_KINDS.has(parsed.kind)
  )
    return null;
  return parsed;
}

/** Is `token` in the format before phase 2 (login-tailed)? Decided on its shape alone. */
function isLoginTailed(token: string): boolean {
  return !TOKEN_FORMAT.test(token) && LOGIN_TAILED_FORMAT.test(token);
}

/** Is `token` live at `now`: not revoked and not expired? */
function isTokenLive(token: TokenVal, now: number): boolean {
  return (
    token.revokedAt === null &&
    (token.expiresAt === null || now < token.expiresAt)
  );
}

/** Most a token may live: a year. People's default: 90 days. */
const MAX_TOKEN_MS = 366 * 24 * 3600 * 1000;
const DEFAULT_TOKEN_MS = 90 * 24 * 3600 * 1000;
/**
 * A web session a person opened by signing in ends after this long unused: each use slides its end
 * forward (SLIDE_MS), so someone who keeps using githost stays signed in, as on GitHub. Sign-out and
 * every revocation still delete the row at once. A session a token opened ends with that token, and
 * never later than this after it opened.
 */
const SESSION_MS = 30 * 24 * 3600 * 1000;
/**
 * However it's used, a sliding session ends this long after its sign-in: a stolen cookie in daily
 * use still dies, and a person signs in afresh once a quarter.
 */
const SESSION_MAX_MS = 90 * 24 * 3600 * 1000;
/** A sliding session's end is written forward at most this often (once a day of use). */
const SLIDE_MS = 24 * 3600 * 1000;
/**
 * A sliding session's cookie lasts as long as the session can: its hard end. The row is what ends the
 * session sooner; a cookie that outlives it is refused and dropped on its next use.
 */
const SESSION_COOKIE_S = SESSION_MAX_MS / 1000;
/**
 * A token's lastUsedAt is written at most this often (MECHANISMS.md §2): a credential's use writes
 * nothing, and its last use to the hour is what anyone reads (a token's page, a warning that an
 * agent's tokens are ending).
 */
const TOUCH_MS = 3_600_000;

/** A token as its account and those over it see it: never its hash, its opener, or its app id. */
type TokenView = Omit<TokenVal, "hash" | "openedBy" | "appId">;

/**
 * POST /verify's body; the raw credential is the request's bearer. `aud` names the Workers the seal
 * is for, the ones the front will call (git's is `["repo"]`): 1 to 7, each once, or 422. A seal is never bound
 * to an object; a fine-grained token's reach is its limits in the seal, which each Domain checks
 * against its own id. `meter` is what the request costs; null charges nothing.
 */
interface CredentialVerifyBody {
  readonly aud: readonly Routes.Issuer[];
  readonly rid: string;
  readonly meter: Rate.Meter | null;
  /**
   * True from web's page identity alone (the session cookie of a page or a form): the only verify an
   * agent's browser session (`ghw_`) passes. Absent everywhere else: git, the API, MCP and a
   * download's Authorization never take it.
   */
  readonly page?: true | undefined;
}

/**
 * POST /service/credentials/verify, a front's one call for who is asking (git has no Account
 * binding; the others use it too). The caller's service claim (purpose `verify`) is the bearer, and
 * the raw credential rides in the body: a token, a session cookie's token, or an OAuth bearer. auth
 * reads the account from the credential's tail and verifies it there (1 subrequest).
 */
interface CredentialServiceVerifyBody extends CredentialVerifyBody {
  readonly credential: string;
}

/**
 * POST /verify/front at the Account: auth's service scope verifying for a front. Its own service
 * claim is the bearer, so no other Worker can call it, and `via` is the front's iss, read from the
 * front's opened claim. A connector token verifies only via mcp: who may verify it is what limits
 * it to mcp, so its seal carries the aud mcp asks for, as any other does.
 */
interface CredentialFrontVerifyBody extends CredentialServiceVerifyBody {
  readonly via: Routes.Issuer;
}

/** Who a credential is: identity only, never authority (no site-admin; that's asked per call). */
interface CredentialPrincipal {
  readonly accountId: number;
  readonly login: string;
  readonly type: Account.Type;
  /** An owned agent's owner; null for people and organizations. */
  readonly ownerId: number | null;
}

/**
 * What a web session's row says of it, read from what verify already holds, at no subrequest. It
 * isn't in the seal, and no front acts on it.
 */
interface CredentialViewer {
  /** Display-only: whether a link shows. Every administrator's route asks the caller's Account. */
  readonly siteAdmin: boolean;
  /**
   * The person signed in to this session themselves; false when a token opened it. auth's sign-in
   * flow links an identity only for the first: one a leaked token linked would outlive the token.
   */
  readonly signedIn: boolean;
}

/**
 * POST /verify's answer. `seal` is null when the rate limit refused (`rate.refused` says which).
 * `limits` is a fine-grained personal token's narrowing, `scopes` a connector token's; both null
 * otherwise. The seal carries the same to the Workers it's for.
 */
interface CredentialVerified {
  readonly seal: string | null;
  readonly principal: CredentialPrincipal;
  readonly kind: VerifiedTokenKind;
  readonly limits: TokenLimits | null;
  readonly scopes: readonly string[] | null;
  /** When the credential stops working; null: never (a token with no expiry). */
  readonly expiresAt: number | null;
  readonly rate: Rate.State | null;
  /** What a web session's row says of it; null for every other kind. */
  readonly viewer: CredentialViewer | null;
}

/** POST /sessions and POST /sessions/oidc: a new web session. Its text is shown once. */
interface CredentialSessionOpened {
  readonly session: string;
  readonly expiresAt: number;
  /** A person's own sign-in: its end slides forward with use, so its cookie is kept long. */
  readonly slides: boolean;
  readonly account: Account.PublicView;
}

/**
 * When a new token stops working: auth's default (DEFAULT_TOKEN_MS, 90 days, for a person's; never
 * for an agent's, or with the token that gives it), a time within a
 * year (MAX_TOKEN_MS), or never, which an agent's token may be (an agent supervisor runs for months
 * on one token) and a person's fine-grained one (as GitHub's), but never a person's full token.
 */
type TokenExpiry =
  | { readonly kind: "default" }
  | { readonly kind: "at"; readonly at: number }
  | { readonly kind: "never" };

/** POST /tokens: a new token. */
interface CredentialTokenCreateBody {
  readonly name: string;
  readonly full: boolean;
  readonly permissions: Readonly<Record<string, "read" | "write">>;
  readonly repositories: "all" | readonly number[];
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  /**
   * The organization whose agents it manages ("agents: write"); null: none. A person's
   * fine-grained token only (422 otherwise); whether they own the organization is checked live at
   * each use, not here.
   */
  readonly agentsOrg: number | null;
  readonly expires: TokenExpiry;
}

/** POST /tokens/full: a person's full-access token; `never` is refused (422). */
interface CredentialFullTokenBody {
  readonly name: string;
  readonly expires: TokenExpiry;
}

/** POST /tokens' body from auth itself, for a new agent's creator: with what they presented. */
interface CredentialIssueBody extends CredentialTokenCreateBody {
  readonly madeWith: MadeWith | null;
}

/** An agent a token made, issued a token for or changed the grant of, and when it first did. A type, so it is a row. */
type CredentialTokenAgent = {
  readonly agentId: number;
  readonly at: number;
};

/** GET /tokens/:tokenId/agents: a page by agent id; `next` is the `after` of the next, null: last. */
interface CredentialTokenAgents {
  readonly agents: readonly CredentialTokenAgent[];
  readonly next: number | null;
}

/**
 * GET /apps/:appId: a person's named token as GitHub's app (githost#112): its app id and its name,
 * which the record's acts already carry.
 */
interface CredentialApp {
  readonly appId: number;
  readonly name: string;
}

/** POST /tokens/:tokenId/agents: the agent the token made, issued a token for or changed the grant of. */
/** The warnings before an agent's tokens run out: a week before, and the day before. */
type CredentialEndingWarning = "week" | "day";

/** An agent whose last token ends, or ended, at `endsAt`, as it said of itself. */
interface CredentialEndingAgent {
  readonly agentId: number;
  readonly login: string;
  readonly endsAt: number;
  readonly madeAt: number;
  /** When its tokens were last used, as of the warning; null: never. */
  readonly usedAt: number | null;
}

/** POST /tokens/ending, at the person an agent answers to: the last of its tokens ends at `endsAt`. */
interface CredentialEndingBody extends CredentialEndingAgent {
  /** The agents above it, up to the person, who isn't in it. */
  readonly chain: readonly number[];
  readonly warning: CredentialEndingWarning;
}

/** An agent in the list: being carried on until `until`, or refused, and what its Account said. */
interface CredentialEndingListed extends CredentialEndingAgent {
  readonly until: number | null;
  readonly refused: string | null;
  /**
   * A token of this person's that made it, or one above it, or gave one a token, was revoked since, or
   * is gone: it may be what a stolen token left. Null: none was.
   */
  readonly madeWith: "revoked" | "gone" | null;
}

/** GET /tokens/ending: the agents whose tokens end within a week or have, soonest first. */
interface CredentialEndingList {
  readonly agents: readonly CredentialEndingListed[];
  /** More than the list holds. */
  readonly more: boolean;
}

/** Most agents one PUT /tokens/ending carries on, and the list names. */
const MAX_ENDING = 200;

/** PUT /tokens/ending: the person carries these agents of their list on until `expiresAt`. */
interface CredentialCarryBody {
  readonly agents: readonly number[];
  readonly expiresAt: number;
}

/** PUT /tokens/end, at an agent, by its owner signed in: its tokens go on until `expiresAt`. */
interface CredentialEndBody {
  readonly expiresAt: number;
}

interface CredentialTokenAgentBody {
  readonly agentId: number;
}

/** A runner a token registered, and when. A type, so it is a row. */
type CredentialTokenRunner = {
  /** Whose runner it is: this person, or an organization. */
  readonly ownerId: number;
  readonly runnerId: string;
  readonly name: string;
  readonly at: number;
};

/** GET /tokens/:tokenId/runners: a page by runner id; `next` is the `after` of the next, null: last. */
interface CredentialTokenRunners {
  readonly runners: readonly CredentialTokenRunner[];
  readonly next: string | null;
}

/** POST /tokens/:tokenId/runners: the runner the token is registering for an organization. */
interface CredentialTokenRunnerBody {
  readonly ownerId: number;
  readonly runnerId: string;
  readonly name: string;
}

/** POST /tokens' answer: the token's text, shown once, and the token. */
interface CredentialTokenCreated {
  readonly token: string;
  readonly view: TokenView;
}

/** POST /tokens/:tokenId/rotate's answer: the new token, shown once, and what ended. */
/** DELETE /credentials' answer: how many tokens and sessions ended. */
interface CredentialEnded {
  readonly ended: number;
}

interface CredentialTokenRotated {
  readonly token: string;
  readonly view: TokenView;
  /** The old token's id, and how many sessions it had opened that ended with it. */
  readonly ended: { readonly tokenId: string; readonly sessions: number };
}

/** GET /tokens: the live tokens, newest first; `more` when there are past the page. */
interface CredentialTokenList {
  readonly tokens: readonly TokenView[];
  readonly more: boolean;
}

/**
 * An agent's session token as kept (credential/0002): its hash, the session it stands for, and its
 * hour. A type, so it is a row.
 */
type CredentialSessionTokenVal = {
  readonly accountId: number;
  readonly hash: string;
  readonly session: string;
  readonly createdAt: number;
  readonly expiresAt: number;
};

/**
 * An agent's browser session or sign-in code as kept (credential/0009): its hash and the session it
 * stands for. A code's `next` is the page its sign-in goes on to; a browser session's is null.
 */
type CredentialBrowserVal = {
  readonly accountId: number;
  readonly hash: string;
  /**
   * The agent's session it signs in for; a person's code: the full personal token that made it; an
   * agent's own link: its token, as `token`.
   */
  readonly session: string;
  readonly next: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** The agent's own token that made it, for a browser no session made; else null. */
  readonly token: string | null;
  /** With `token`: the agent's grant version when the code was made, which its browser keeps. */
  readonly grantVersion: number | null;
};

/** POST /browser/code's body: the caller's own session, and where its browser goes once signed in. */
interface CredentialBrowserCodeBody {
  /** The agent's own session; undefined for a person's link, made with their full personal token. */
  readonly session: string | undefined;
  readonly next: string;
}

/** A browser sign-in code minted (once, to the session that asked) and when it stops. */
interface CredentialBrowserCode {
  readonly code: string;
  readonly expiresAt: number;
}

/** POST /browser/sessions's body: the one-time code, at its account. */
interface CredentialBrowserSignInBody {
  readonly code: string;
}

/** A browser signed in: the cookie's token, when it ends, and the page to go on to. */
interface CredentialBrowserOpened {
  readonly token: string;
  readonly expiresAt: number;
  readonly next: string;
}

/** A session token minted: its text, shown once to the runner, and when it stops. */
interface CredentialSessionTokenMinted {
  readonly token: string;
  readonly expiresAt: number;
}

/** POST /credential/leaked's body: what to end, and where it was found, in words for its holder. */
interface CredentialLeakedBody {
  readonly hashes: readonly string[];
  /** Where they were found, after "was": "in a push by scout to acme/atlas". */
  readonly where: string;
  /** What became of what held them, a sentence, for a computer's key, which isn't ended; null: not said. */
  readonly note: string | null;
}

/** What ended: the ids of tokens and sessions, how many hashes named nothing live there, and the computers whose key was found (told, not ended). */
interface CredentialLeakedResult {
  readonly revoked: readonly string[];
  readonly unknown: number;
  readonly computers: readonly string[];
}

export type {
  CredentialBrowserVal as BrowserVal,
  CredentialBrowserCodeBody as BrowserCodeBody,
  CredentialBrowserCode as BrowserCode,
  CredentialBrowserSignInBody as BrowserSignInBody,
  CredentialBrowserOpened as BrowserOpened,
  CredentialLeakedBody as LeakedBody,
  CredentialLeakedResult as LeakedResult,
  CredentialSessionTokenVal as SessionTokenVal,
  CredentialSessionTokenMinted as SessionTokenMinted,
  TokenView as View,
  CredentialVerifyBody as VerifyBody,
  CredentialFrontVerifyBody as FrontVerifyBody,
  CredentialServiceVerifyBody as ServiceVerifyBody,
  CredentialPrincipal as Principal,
  CredentialViewer as Viewer,
  CredentialVerified as Verified,
  CredentialSessionOpened as SessionOpened,
  CredentialFullTokenBody as FullTokenBody,
  CredentialTokenCreateBody as TokenCreateBody,
  CredentialIssueBody as IssueBody,
  MadeWith,
  CredentialTokenAgent as TokenAgent,
  CredentialTokenAgents as TokenAgents,
  CredentialApp as App,
  CredentialTokenAgentBody as TokenAgentBody,
  CredentialCarryBody as CarryBody,
  CredentialEndBody as EndBody,
  CredentialEndingAgent as EndingAgent,
  CredentialEndingBody as EndingBody,
  CredentialEndingList as EndingList,
  CredentialEndingListed as EndingListed,
  CredentialEndingWarning as EndingWarning,
  CredentialTokenRunner as TokenRunner,
  CredentialTokenRunners as TokenRunners,
  CredentialTokenRunnerBody as TokenRunnerBody,
  TokenExpiry as Expiry,
  CredentialTokenCreated as TokenCreated,
  CredentialTokenRotated as TokenRotated,
  CredentialEnded as Ended,
  CredentialTokenList as TokenList,
};
/** What a backup token started an export of: a repository or a Project by id, or (null) the accounts. */
type ExportedByToken =
  | { readonly repository: number | null }
  | { readonly project: number };

export type {
  ExportedByToken,
  TokenKind as Kind,
  StoredTokenKind as StoredKind,
  VerifiedTokenKind as VerifiedKind,
  ParsedToken as Parsed,
  TokenRef as Ref,
  TokenLimits as Limits,
  TokenDef as Def,
  TokenVal as Val,
  TokenRow as Row,
};
export {
  fromTokenRow as fromRow,
  hashToken as hash,
  verifiable,
  BAD_CREDENTIALS,
  endedAgent,
  endedAgentMessage,
  mintToken as mint,
  parseToken as parse,
  isLoginTailed,
  isTokenLive as isLive,
  TOKEN_VERSION as VERSION,
  MAX_ENDING,
  MAX_TOKEN_MS,
  DEFAULT_TOKEN_MS,
  SESSION_MS,
  SLIDE_MS,
  SESSION_MAX_MS,
  SESSION_COOKIE_S,
  TOUCH_MS,
};
