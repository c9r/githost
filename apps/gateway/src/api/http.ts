// Shared request and error helpers for the JSON API (src/api.ts and src/api/*).
import { type Role, isRole } from "../auth/actions";
import type { Authenticated } from "../auth/authorize";
import { normalizePattern, validPattern } from "../patterns";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
export const fail = (
  status: number,
  message: string,
  extra?: Record<string, unknown>,
): never => {
  throw new HttpError(status, message, extra);
};

/** A request header, where it's read: missing and empty are both unset, undefined. */
export const header = (req: Request, name: string): string | undefined => {
  const v = req.headers.get(name);
  return v === null || v === "" ? undefined : v;
};

/** Cookie-authenticated writes must be JSON and same-origin (CSRF). */
export function csrf(req: Request, url: URL, a: Authenticated): void {
  if (!a.viaCookie || req.method === "GET" || req.method === "HEAD") return;
  const origin = header(req, "origin");
  if (
    !(req.headers.get("content-type") ?? "").startsWith("application/json") ||
    (origin !== undefined && origin !== url.origin)
  )
    fail(403, "cross-site request refused");
}

/** Old role names (`reader`, `writer`) and the five roles. */
export function parseRole(v: unknown): Role {
  if (v === "reader") return "read";
  if (v === "writer") return "write";
  return isRole(v)
    ? v
    : fail(
        400,
        "role must be one of read, triage, write, maintain, admin (or reader, writer)",
      );
}

export async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const v: unknown = await req.json();
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  return fail(400, "body must be a JSON object");
}

export const str = (v: unknown, field: string, max = 100_000): string =>
  typeof v === "string" && v.length <= max
    ? v
    : fail(400, `${field} must be a string`);
export const optStr = (
  v: unknown,
  field: string,
  max = 100_000,
): string | null => (v === undefined || v === null ? null : str(v, field, max));
export const intParam = (
  v: string | null,
  def: number,
  max: number,
): number => {
  const n = v === null ? def : Number(v);
  return Number.isInteger(n) && n >= 0
    ? Math.min(n, max)
    : fail(400, "bad integer parameter");
};
export const patterns = (v: unknown, field: string): string[] =>
  Array.isArray(v) && v.every(validPattern)
    ? v.map(normalizePattern)
    : fail(400, `${field} must be a list of ref patterns`);
