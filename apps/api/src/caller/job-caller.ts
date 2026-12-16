// A request whose bearer is a CI job's token (GITHUB_TOKEN): a seal repo signed (repo's mint.ts),
// not a credential auth knows. api opens it, then its repository says whether the job still runs and
// charges the request, in one call: the one subrequest an account's credential costs at auth. The
// seal goes on to that repository as any caller's does, whose can() holds it to its `permissions`.
import { chargeJob } from "@githost/repo/ci-client";
import { sealCacheKey } from "@githost/lib/claims-cache";
import {
  importIssuerKeys,
  openClaims,
  type Job as JobClaims,
} from "@githost/lib/claims";
import { statusOf } from "@githost/lib/domain-fetch";
import type { Meter, State as RateState } from "@githost/lib/ratelimit";
import {
  VERIFY_PERIOD_S,
  CREDENTIAL_PERIOD_S,
  chargeCredential,
  chargeVerify,
} from "@githost/lib/shed";
import type { Bindings } from "../cloudflare.ts";

/** What a job's token came to: as CallerOutcome, with the job in place of a principal. */
type JobOutcome =
  | { readonly kind: "job"; readonly job: JobClaims; readonly rate: RateState }
  | { readonly kind: "refused" }
  | { readonly kind: "limited"; readonly retryAfter: number }
  | { readonly kind: "over"; readonly rate: RateState };

/** The job `seal` names; undefined for a seal that doesn't open, or isn't a job's. No subrequest. */
async function jobOf(
  env: Bindings,
  seal: string,
  now: number,
): Promise<JobClaims | undefined> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  try {
    const { iss, claims } = await openClaims(seal, { keys, self: "api", now });
    return iss === "repo" && claims.kind === "job" ? claims : undefined;
  } catch (error) {
    if (statusOf(error) === 401) return undefined;
    throw error;
  }
}

/**
 * Who presents `seal`, if it's a running job. Any other seal is refused: none but a job's is handed
 * to a client of the API. One that doesn't open is charged to its address, as a wrong token is.
 */
async function authenticateJob(
  env: Bindings,
  seal: string,
  req: {
    readonly ip: string | null;
    readonly meter: Meter;
    readonly now: number;
  },
): Promise<JobOutcome> {
  const job = await jobOf(env, seal, req.now);
  if (job === undefined)
    return (await chargeVerify(env.VerifyLimiter, req.ip))
      ? { kind: "refused" }
      : { kind: "limited", retryAfter: VERIFY_PERIOD_S };
  if (
    !(await chargeCredential(env.CredentialLimiter, await sealCacheKey(seal)))
  )
    return { kind: "limited", retryAfter: CREDENTIAL_PERIOD_S };
  try {
    const rate = await chargeJob(
      { RepoDomain: env.RepoDomain, token: seal },
      job.repoId,
      req.meter,
    );
    return rate.refused === null
      ? { kind: "job", job, rate }
      : { kind: "over", rate };
  } catch (error) {
    // Its job ended, or its repository is gone: the token is no credential any more.
    const status = statusOf(error);
    if (status === 401 || status === 404) return { kind: "refused" };
    throw error;
  }
}

/** Charge the job a conditional request that didn't answer 304 (chargeAfter's, for a job). */
async function chargeJobAfter(
  env: Bindings,
  seal: string,
  job: JobClaims,
): Promise<void> {
  await chargeJob(
    { RepoDomain: env.RepoDomain, token: seal },
    job.repoId,
    { resource: "core", cost: 1, write: false, conditional: true },
    true,
  );
}

/**
 * What a job's token reaches by path: its own repository's routes, GraphQL, search and its rate
 * limit, on its seal ("seal"); elsewhere it reads what a signed-out caller does ("stranger"), and
 * has no account to read or change ("refused").
 */
function jobReach(
  method: string,
  path: string,
): "seal" | "stranger" | "refused" {
  if (
    /^\/api\/v3\/(repos|repositories|search)\//.test(path) ||
    /^\/api\/v3\/rate_limit\/?$/.test(path) ||
    path === "/api/graphql"
  )
    return "seal";
  if (method !== "GET" && method !== "HEAD") return "refused";
  return /^\/api\/v3\/(users|orgs)\//.test(path) ? "stranger" : "refused";
}

export type { JobClaims };
export { authenticateJob, chargeJobAfter, jobReach };
