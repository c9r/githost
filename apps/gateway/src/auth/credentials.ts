// The ways in (MODEL.md §3): Bearer, `token`, HTTP Basic, and the session cookie.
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

export function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name)
      return part.slice(i + 1).trim();
  }
  return null;
}

/** The request's credential; undefined for none (anonymous), "invalid" for a malformed header. */
export function credential(
  req: Request,
  env: Env,
): Credential | undefined | "invalid" {
  const h = req.headers.get("authorization") ?? "";
  const bearerRaw = /^(?:Bearer|token) (.+)$/i.exec(h)?.[1]?.trim();
  // A bearer of only spaces names nothing, as none does.
  const bearer = bearerRaw === "" ? undefined : bearerRaw;
  // Unset and empty both mean no acceptance token.
  const acceptance =
    env.ACCEPTANCE_TOKEN === "" ? undefined : env.ACCEPTANCE_TOKEN;
  if (bearer !== undefined) {
    if (acceptance !== undefined && timingSafeEqual(bearer, acceptance))
      return { kind: "admin" };
    return isJobToken(bearer)
      ? { kind: "job", token: bearer }
      : { kind: "bearer", token: bearer };
  }
  const basic = /^Basic (.+)$/i.exec(h)?.[1];
  if (basic !== undefined) {
    let d: string;
    try {
      d = atob(basic.trim());
    } catch {
      return "invalid";
    }
    const i = d.indexOf(":");
    if (i < 0) return "invalid";
    const password = d.slice(i + 1);
    // git sends `x-access-token:<ghs_…>`, as on GitHub: the username is ignored for job tokens.
    if (isJobToken(password)) return { kind: "job", token: password };
    // gh's git credential helper (`gh auth git-credential`, `gh auth setup-git`) sends the token
    // as `x-access-token:<token>`, as GitHub accepts: the token alone names the principal. No
    // principal can be called that (accounts/names.ts reserves it).
    if (d.slice(0, i) === "x-access-token")
      return { kind: "bearer", token: password };
    // An owned agent (`owner/name`) signs in by its token alone, whatever the username: a `/`
    // can't be a username in a clone URL. Its token names it (accounts/tokens.ts), so nothing is
    // lost. Instance agents and users keep name-and-token, as the acceptance interface fixes.
    if (scopedParts(parseToken(password)?.login ?? "") !== null)
      return { kind: "bearer", token: password };
    return { kind: "basic", login: d.slice(0, i), token: password };
  }
  if (h !== "") return "invalid";
  const c = cookie(req, HOST_SESSION_COOKIE) ?? cookie(req, SESSION_COOKIE);
  return c !== null && c !== "" ? { kind: "cookie", token: c } : undefined;
}
