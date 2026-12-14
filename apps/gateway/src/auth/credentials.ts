// The ways in (MODEL.md §3): Bearer, `token`, HTTP Basic, and the session cookie.
import type { Request } from "@cloudflare/workers-types";
import { type Env, timingSafeEqual } from "../env";
import { isJobToken } from "./jobtoken";
import { parseToken } from "../accounts/tokens";
import { scopedParts } from "../accounts/names";

export const SESSION_COOKIE = "githost_session";
/**
 * Over https the session cookie is `__Host-githost_session`: the prefix makes browsers insist on
 * Secure, Path=/ and no Domain, so no other host (a sibling subdomain included) can set or shadow
 * it. Plain http (local development) can't carry the prefix and keeps the plain name. Both are read.
 */
export const HOST_SESSION_COOKIE = "__Host-githost_session";
export const sessionCookieName = (https: boolean) =>
  https ? HOST_SESSION_COOKIE : SESSION_COOKIE;

export type Credential =
  /** `$ACCEPTANCE_TOKEN`: the built-in site admin. */
  | { kind: "admin" }
  /** HTTP Basic `login:token` (git); the login must match the token's (or be `x-access-token`). */
  | { kind: "basic"; login: string; token: string }
  /** `Authorization: Bearer <t>` or `Authorization: token <t>`. */
  | { kind: "bearer"; token: string }
  /** The session cookie (subject to CSRF checks on writes). */
  | { kind: "cookie"; token: string }
  /** A job's GITHUB_TOKEN (`ghs_`, auth/jobtoken.ts): Bearer, `token`, or Basic with any username. */
  | { kind: "job"; token: string };

/** Every value of the cookie `name` in `req`'s Cookie header, in the order sent. */
function cookies(req: Request, name: string): string[] {
  const values: string[] = [];
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name)
      values.push(part.slice(i + 1).trim());
  }
  return values;
}

export function cookie(req: Request, name: string): string | null {
  return cookies(req, name)[0] ?? null;
}

/**
 * The places a request presents a token, in the order credential() prefers them: the Authorization
 * header's Bearer, `token` or Basic (one header, so at most one of these), then the session
 * cookie, its `__Host-` name first.
 */
export const TOKEN_PLACES = [
  "bearer",
  "token",
  "basic",
  "host-cookie",
  "cookie",
] as const;
export type TokenPlace = (typeof TOKEN_PLACES)[number];

/** A token presented in a place with no username: Bearer, `token` or a session cookie. */
interface PresentedBareToken {
  readonly place: Exclude<TokenPlace, "basic">;
  readonly token: string;
}

/** HTTP Basic's password, with the username it came with. */
interface PresentedBasicToken {
  readonly place: "basic";
  readonly token: string;
  readonly login: string;
}

/** One token a request presents, and where. */
export type PresentedToken = PresentedBareToken | PresentedBasicToken;

/** What a request presents: its tokens, and whether its Authorization header is unreadable. */
export interface PresentedTokens {
  readonly tokens: readonly PresentedToken[];
  /** A header no place reads (another scheme, bad base64, a Basic pair without `:`, a blank Bearer). */
  readonly malformed: boolean;
}

/**
 * Every token `req` presents, each with its place. The one reading of where tokens arrive:
 * credential() takes the first, and the gateway's refuseOutsideSeal (auth/claims-auth.ts) refuses
 * a seal in any, so a place added here is read and guarded alike. Every session cookie is listed,
 * repeats included, though credential() reads only the first: what nothing reads can still be
 * forwarded.
 */
export function presentedTokens(req: Request): PresentedTokens {
  const tokens: PresentedToken[] = [];
  let malformed = false;
  const h = req.headers.get("authorization") ?? "";
  const bearer = /^(Bearer|token) (.+)$/i.exec(h);
  const basic = /^Basic (.+)$/i.exec(h)?.[1];
  if (bearer !== null) {
    const token = (bearer[2] ?? "").trim();
    // A bearer of only spaces names nothing, and the header is then one no place reads.
    if (token === "") malformed = true;
    else
      tokens.push({
        place:
          (bearer[1] ?? "").toLowerCase() === "bearer" ? "bearer" : "token",
        token,
      });
  } else if (basic !== undefined) {
    let pair: string | undefined;
    try {
      pair = atob(basic.trim());
    } catch {
      pair = undefined;
    }
    const i = pair?.indexOf(":") ?? -1;
    if (pair === undefined || i < 0) malformed = true;
    else
      tokens.push({
        place: "basic",
        token: pair.slice(i + 1),
        login: pair.slice(0, i),
      });
  } else if (h !== "") malformed = true;
  for (const value of cookies(req, HOST_SESSION_COOKIE))
    tokens.push({ place: "host-cookie", token: value });
  for (const value of cookies(req, SESSION_COOKIE))
    tokens.push({ place: "cookie", token: value });
  return { tokens, malformed };
}

/**
 * The request's credential; undefined for none (anonymous), "invalid" for a malformed header. The
 * first presented token (presentedTokens): the Authorization header's when it has one, so a
 * cookie never stands in for a header.
 */
export function credential(
  req: Request,
  env: Env,
): Credential | undefined | "invalid" {
  const { tokens, malformed } = presentedTokens(req);
  if (malformed) return "invalid";
  const first = tokens[0];
  if (first === undefined) return undefined;
  switch (first.place) {
    case "bearer":
    case "token": {
      // Unset and empty both mean no acceptance token.
      const acceptance =
        env.ACCEPTANCE_TOKEN === "" ? undefined : env.ACCEPTANCE_TOKEN;
      if (acceptance !== undefined && timingSafeEqual(first.token, acceptance))
        return { kind: "admin" };
      return isJobToken(first.token)
        ? { kind: "job", token: first.token }
        : { kind: "bearer", token: first.token };
    }
    case "basic": {
      const password = first.token;
      // git sends `x-access-token:<ghs_…>`, as on GitHub: the username is ignored for job tokens.
      if (isJobToken(password)) return { kind: "job", token: password };
      // gh's git credential helper (`gh auth git-credential`, `gh auth setup-git`) sends the token
      // as `x-access-token:<token>`, as GitHub accepts: the token alone names the principal. No
      // principal can be called that (accounts/names.ts reserves it).
      if (first.login === "x-access-token")
        return { kind: "bearer", token: password };
      // An owned agent (`owner/name`) signs in by its token alone, whatever the username: a `/`
      // can't be a username in a clone URL. Its token names it (accounts/tokens.ts), so nothing is
      // lost. Instance agents and users keep name-and-token, as the acceptance interface fixes.
      if (scopedParts(parseToken(password)?.login ?? "") !== null)
        return { kind: "bearer", token: password };
      return { kind: "basic", login: first.login, token: password };
    }
    case "host-cookie":
    case "cookie":
      // The first session cookie decides; an empty one is none.
      return first.token === ""
        ? undefined
        : { kind: "cookie", token: first.token };
  }
}
