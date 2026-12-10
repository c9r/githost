// The ways in (MODEL.md §3): Bearer, `token`, HTTP Basic, and the session cookie.
import { type Env, timingSafeEqual } from "../env";

export const SESSION_COOKIE = "githost_session";

export type Credential =
  /** `$ACCEPTANCE_TOKEN`: the built-in site admin. */
  | { kind: "admin" }
  /** HTTP Basic `login:token` (git); the login must match the token's. */
  | { kind: "basic"; login: string; token: string }
  /** `Authorization: Bearer <t>` or `Authorization: token <t>`. */
  | { kind: "bearer"; token: string }
  /** The session cookie (subject to CSRF checks on writes). */
  | { kind: "cookie"; token: string };

export function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** The request's credential; null for none (anonymous), "invalid" for a malformed header. */
export function credential(req: Request, env: Env): Credential | null | "invalid" {
  const h = req.headers.get("authorization") ?? "";
  const bearer = /^(?:Bearer|token) (.+)$/i.exec(h)?.[1]?.trim();
  if (bearer) {
    if (env.ACCEPTANCE_TOKEN && timingSafeEqual(bearer, env.ACCEPTANCE_TOKEN)) return { kind: "admin" };
    return { kind: "bearer", token: bearer };
  }
  const basic = /^Basic (.+)$/i.exec(h)?.[1];
  if (basic) {
    let d: string;
    try {
      d = atob(basic.trim());
    } catch {
      return "invalid";
    }
    const i = d.indexOf(":");
    if (i < 0) return "invalid";
    return { kind: "basic", login: d.slice(0, i), token: d.slice(i + 1) };
  }
  if (h) return "invalid";
  const c = cookie(req, SESSION_COOKIE);
  return c ? { kind: "cookie", token: c } : null;
}
