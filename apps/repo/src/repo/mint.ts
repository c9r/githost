// repo's sender code: its service claims (and later its job claims), signed with the repo Worker's
// own service ring (SERVICE_KEYS, secrets.md) through lib's claims-sign. Only Domain sender modules
// import this one (the lint boundary). A seal is never stored: it's signed per call and lives
// CLAIMS_MS.
import {
  CLAIMS_MS,
  MAX_DISPATCH_CLAIMS_MS,
  MAX_JOB_CLAIMS_MS,
  type IssuerName,
  type JobPerms,
  PACKS_AUD,
  type PacksPurpose,
  type PacksScope,
  packsDigest,
  type ServiceSub,
} from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";

interface MintParams {
  /** What it says: a service claim acting `for` a principal's id, or for a signed-out caller. */
  readonly sub: ServiceSub;
  /** The Workers it may be presented at, by role; repo's own Domains by default. */
  readonly aud?: readonly IssuerName[] | undefined;
  /** The request or message it serves, for the logs. */
  readonly rid: string;
}

/** A service claim signed as `repo` with the first key of `serviceKeys` (its SERVICE_KEYS ring). */
async function mintRepoSeal(
  serviceKeys: string,
  p: MintParams,
): Promise<string> {
  const key = await importSigningKey(serviceKeys, {
    iss: "repo",
    ring: "service",
  });
  return signClaims(key, {
    sub: p.sub,
    aud: p.aud ?? ["repo"],
    exp: Date.now() + CLAIMS_MS,
    rid: p.rid,
  });
}

/** A request's pack grant lives this long at most: the engine refuses a longer one (repo-packs.md). */
const REQUEST_GRANT_MS = 10 * 60_000;
/** A Container job's grant lives this long (repo-packs.md): the job reads and writes through it. */
const JOB_GRANT_MS = 6 * 3600_000;

interface GrantParams {
  readonly purpose: PacksPurpose;
  /** The principal the call serves; null for repo's own work or a signed-out reader. */
  readonly for: number | null;
  /** The repository's storage key (`r<id>`). */
  readonly repo: string;
  /** The one prefix it may write; null for none. */
  readonly write: string | null;
  readonly scope: PacksScope;
  readonly rid: string;
  /** How long it lives: REQUEST_GRANT_MS, or JOB_GRANT_MS for a Container job. */
  readonly ttlMs?: number | undefined;
}

/**
 * A pack grant for one engine call (lib's `packs` kind, for the engine alone): the scope's lists
 * travel in the body beside it, and the grant carries their digest. Issued only after the Repo DO
 * authorized the principal for the purpose, in the same request.
 */
async function mintPacksGrant(
  serviceKeys: string,
  p: GrantParams,
): Promise<string> {
  const key = await importSigningKey(serviceKeys, {
    iss: "repo",
    ring: "service",
  });
  return await signClaims(key, {
    sub: {
      kind: "packs",
      purpose: p.purpose,
      for: p.for,
      repo: p.repo,
      write: p.write,
      digest: await packsDigest(p.scope),
    },
    aud: PACKS_AUD,
    exp: Date.now() + (p.ttlMs ?? REQUEST_GRANT_MS),
    rid: p.rid,
  });
}

export type { GrantParams, MintParams };

/**
 * A CI dispatch's claims for its runner, until its jobs have their own: `{kind: "dispatch"}` for this
 * repository and dispatch only, presented at api (which passes it on) and repo, for the dispatch's
 * horizon. The routes that take it read what they need from the dispatch's row, never the request.
 */
async function mintDispatchClaims(
  serviceKeys: string,
  p: { readonly repoId: number; readonly dispatch: string },
): Promise<string> {
  const key = await importSigningKey(serviceKeys, {
    iss: "repo",
    ring: "service",
  });
  return signClaims(key, {
    sub: { kind: "dispatch", repoId: p.repoId, dispatch: p.dispatch },
    aud: ["api", "repo"],
    exp: Date.now() + MAX_DISPATCH_CLAIMS_MS,
    rid: crypto.randomUUID(),
  });
}

/**
 * A running job's own claims (`{kind: "job"}`): its GITHUB_TOKEN, for this repository, run, attempt
 * and job, with the permissions its workflow asked (capped). Presented at api and repo; the routes
 * that take it check the job is still its run's current attempt and not completed.
 */
async function mintJobClaims(
  serviceKeys: string,
  p: {
    readonly repoId: number;
    readonly run: number;
    readonly job: number;
    readonly attempt: number;
    readonly perms: JobPerms;
  },
): Promise<string> {
  const key = await importSigningKey(serviceKeys, {
    iss: "repo",
    ring: "service",
  });
  return signClaims(key, {
    sub: {
      kind: "job",
      repoId: p.repoId,
      run: p.run,
      job: p.job,
      attempt: p.attempt,
      perms: p.perms,
    },
    aud: ["api", "repo"],
    exp: Date.now() + MAX_JOB_CLAIMS_MS,
    rid: crypto.randomUUID(),
  });
}

export {
  JOB_GRANT_MS,
  REQUEST_GRANT_MS,
  mintPacksGrant,
  mintRepoSeal,
  mintDispatchClaims,
  mintJobClaims,
};
