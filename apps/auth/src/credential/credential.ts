// The credential aspect: an account's tokens and sessions, the token format, and the wire types of
// verify, sign-in and the token routes.
//
// The format (scoped-agents.md, phase 2): `gh<k>_` + 43 base64url characters (256 random bits) +
// `.<v>.<accountId>`. The id tail routes a token straight to its account's object with no lookup;
// `v` is the format's version, so a later change is told apart without guessing. The secret is
// never stored: a token is found by its SHA-256, hex (256-bit secrets need no KDF).
//
// The format before phase 2 ended in the account's login instead. The gateway refuses it on its
// shape alone, before any lookup, so the refusal says nothing about whether a login exists.

import type * as Account from "../account/account.ts";
import type * as Rate from "../ratelimit/ratelimit.ts";

/**
 * p: a personal access token; s: a web session (`gho_`, GitHub's OAuth user-token prefix); u, r and
 * c: the connector's access token, refresh token and authorization code; a: an agent's session
 * token, minted for its runner. Only p and s are Token rows.
 */
type TokenKind = "p" | "s" | "u" | "r" | "c" | "a";

/** The kinds kept in the Token table. */
type StoredTokenKind = "p" | "s";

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
};
const KIND_OF_LETTER: Readonly<Record<string, TokenKind>> = {
  p: "p",
  o: "s",
  u: "u",
  r: "r",
  c: "c",
  a: "a",
};
const TOKEN_FORMAT =
  /^gh([pourca])_([A-Za-z0-9_-]{43})\.([1-9][0-9]{0,5})\.([1-9][0-9]{0,15})$/;
/** The format before phase 2: the secret, then a login (an owned agent's included). */
const LOGIN_TAILED_FORMAT = /^gh[pourca]_[A-Za-z0-9_-]{43}.+$/;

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

/** What defines a token. Its id is minted with it, so Def extends Ref. */
interface TokenDef extends TokenRef, TokenLimits {
  readonly kind: StoredTokenKind;
  readonly name: string;
  /** SHA-256 of the token, hex. */
  readonly hash: string;
  readonly full: boolean;
  readonly expiresAt: number | null;
}

interface TokenVal extends TokenDef {
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  readonly createdAt: number;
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
};

function fromTokenRow(row: TokenRow): TokenVal {
  return {
    ...row,
    full: row.full !== 0,
    permissions: JSON.parse(row.permissions) as TokenLimits["permissions"],
    repositories: JSON.parse(row.repositories) as TokenLimits["repositories"],
    refs: row.refs === null ? null : (JSON.parse(row.refs) as string[]),
    paths: row.paths === null ? null : (JSON.parse(row.paths) as string[]),
  };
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
/** A web session. */
const SESSION_MS = 7 * 24 * 3600 * 1000;
/** last_used_at is written at most this often per token. */
const TOUCH_MS = 60 * 1000;

/** A token as its account, owner or an administrator sees it: never its hash. */
type TokenView = Omit<TokenVal, "hash">;

/**
 * POST /verify's body; the raw credential is the request's bearer. `aud` names the objects the
 * seal is for: 1 to 5 object names, or 422. `meter` is what the request costs; null charges nothing.
 */
interface CredentialVerifyBody {
  readonly aud: readonly string[];
  readonly rid: string;
  readonly meter: Rate.Meter | null;
}

/**
 * POST /verify's answer. `seal` is null when the rate limit refused (`rate.refused` says which).
 * `token` is the token's own limits, for the front's headers and its own checks; null for a
 * session. The seal carries the same limits to the Domains it's for.
 */
interface CredentialVerified {
  readonly seal: string | null;
  readonly account: Account.Val;
  readonly kind: StoredTokenKind;
  readonly token: TokenView | null;
  readonly rate: Rate.State | null;
}

/** POST /sessions and POST /sessions/oidc: a new web session. Its text is shown once. */
interface CredentialSessionOpened {
  readonly session: string;
  readonly expiresAt: number;
  readonly account: Account.PublicView;
}

/** POST /tokens: a new token. `expiresAt` null takes the default (90 days); a year at most. */
interface CredentialTokenCreateBody {
  readonly name: string;
  readonly full: boolean;
  readonly permissions: Readonly<Record<string, "read" | "write">>;
  readonly repositories: "all" | readonly number[];
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly expiresAt: number | null;
}

/** POST /tokens' answer: the token's text, shown once, and the token. */
interface CredentialTokenCreated {
  readonly token: string;
  readonly view: TokenView;
}

/** GET /tokens: the live tokens, newest first; `more` when there are past the page. */
interface CredentialTokenList {
  readonly tokens: readonly TokenView[];
  readonly more: boolean;
}

export type {
  TokenView as View,
  CredentialVerifyBody as VerifyBody,
  CredentialVerified as Verified,
  CredentialSessionOpened as SessionOpened,
  CredentialTokenCreateBody as TokenCreateBody,
  CredentialTokenCreated as TokenCreated,
  CredentialTokenList as TokenList,
};
export type {
  TokenKind as Kind,
  StoredTokenKind as StoredKind,
  ParsedToken as Parsed,
  TokenRef as Ref,
  TokenLimits as Limits,
  TokenDef as Def,
  TokenVal as Val,
  TokenRow as Row,
};
export {
  fromTokenRow as fromRow,
  mintToken as mint,
  parseToken as parse,
  isLoginTailed,
  isTokenLive as isLive,
  TOKEN_VERSION as VERSION,
  MAX_TOKEN_MS,
  DEFAULT_TOKEN_MS,
  SESSION_MS,
  TOUCH_MS,
};
