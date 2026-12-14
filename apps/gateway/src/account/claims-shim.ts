// TEMPORARY, never lands: the names plat-record's auth/claims.ts will export (agreed 2026-12-14),
// so the Account Domain compiles and its tests run before that module is on this branch. Deleted on
// rebase onto proposal/plat-record/edge-auth; every import of it then points at ../auth/claims.

import type { Env } from "../env";
import { HttpError } from "../util/http-error";

interface TokenClaims {
  readonly id: string;
  readonly scopes: Readonly<Record<string, "read" | "write">>;
  readonly repos: "all" | readonly number[];
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

interface PrincipalClaims {
  readonly kind: "user" | "agent" | "connector";
  readonly id: number;
  readonly login: string;
  readonly siteAdmin: boolean;
  readonly owner: number | null;
  readonly chain: readonly number[];
  readonly token: TokenClaims | null;
}

interface ServiceClaims {
  readonly kind: "service";
  /** The calling Domain's object name, or "gateway". */
  readonly from: string;
  readonly purpose: string;
  /** The principal acted for, by id; null when none. */
  readonly for: number | null;
}

interface JobClaims {
  readonly kind: "job";
  readonly repo: number;
  readonly run: number;
  readonly job: number;
}

interface RunnerClaims {
  readonly kind: "runner";
  readonly runner: string;
  readonly owner: number;
  readonly queues: readonly string[];
}

type Claims = PrincipalClaims | ServiceClaims | JobClaims | RunnerClaims;

interface MintParams {
  readonly sub: Claims;
  readonly aud: readonly string[];
  readonly rid: string;
}

const SEAL_PREFIX = "v1.";

/** The shim's seal: the JSON, unsigned. Tests only. */
function mintClaims(_env: Env, params: MintParams): Promise<string> {
  if (
    params.aud.length < 1 ||
    params.aud.length > 5 ||
    !params.aud.every((a) => /^(?:[airt][1-9][0-9]*|[0-9a-f]{16})$/.test(a))
  )
    throw new HttpError({
      status: 400,
      type: "bad-aud",
      message: "aud: 1 to 5 names",
    });
  return Promise.resolve(
    SEAL_PREFIX +
      btoa(
        JSON.stringify({
          sub: params.sub,
          aud: params.aud,
          rid: params.rid,
          exp: Date.now() + 60_000,
        }),
      ),
  );
}

interface ShimPayload {
  readonly sub: Claims;
  readonly aud: readonly string[];
  readonly exp: number;
}

function openClaims(_env: Env, bearer: string, self: string): Promise<Claims> {
  let payload: ShimPayload;
  try {
    payload = JSON.parse(atob(bearer.slice(SEAL_PREFIX.length))) as ShimPayload;
  } catch {
    throw new HttpError({
      status: 401,
      type: "bad-seal",
      message: "Bad credentials",
    });
  }
  if (!payload.aud.includes(self) || payload.exp < Date.now())
    throw new HttpError({
      status: 401,
      type: "bad-seal",
      message: "Bad credentials",
    });
  return Promise.resolve(payload.sub);
}

function isSeal(bearer: string): boolean {
  return bearer.startsWith(SEAL_PREFIX);
}

export type {
  Claims,
  PrincipalClaims,
  ServiceClaims,
  JobClaims,
  RunnerClaims,
  TokenClaims,
  MintParams,
};
export { mintClaims, openClaims, isSeal };
