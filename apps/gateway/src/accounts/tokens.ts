// Token format (MODEL.md §3): `gh<k>_` + 43 base64url characters (256 random bits) + the
// account's login. The secret has a fixed length, so the login parses off the end and the
// token routes straight to its Account DO with no lookup. Stored as SHA-256 hex: 256-bit
// secrets need no KDF.

export type TokenKind = "p" | "s";

const SECRET = 43;
const FORMAT = /^gh([po])_([A-Za-z0-9_-]{43})(.+)$/;

// Sessions are `gho_` (GitHub's prefix for OAuth user tokens); `ghs_` is a job's GITHUB_TOKEN
// (auth/jobtoken.ts), as on GitHub. The stored kind stays "s".
const PREFIX: Record<TokenKind, string> = { p: "ghp_", s: "gho_" };

export function mintToken(kind: TokenKind, login: string): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  const secret = btoa(String.fromCharCode(...b))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  if (secret.length !== SECRET) throw new Error("token length");
  return `${PREFIX[kind]}${secret}${login}`;
}

/** The kind and login a token names, or null if it isn't one of ours. */
export function parseToken(
  token: string,
): { kind: TokenKind; login: string } | null {
  const m = FORMAT.exec(token);
  if (m === null) return null;
  const [, k, , login] = m;
  return login === undefined ? null : { kind: k === "o" ? "s" : "p", login };
}

/** Most a token may live: a year. People's default: 90 days. */
export const MAX_TOKEN_MS = 366 * 24 * 3600 * 1000;
export const DEFAULT_TOKEN_MS = 90 * 24 * 3600 * 1000;
export const SESSION_MS = 7 * 24 * 3600 * 1000;
