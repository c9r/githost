// repo's sender code: its service claims (and later its job claims), signed with the repo Worker's
// own service ring (SERVICE_KEYS, secrets.md) through lib's claims-sign. Only Domain sender modules
// import this one (the lint boundary). A seal is never stored: it's signed per call and lives
// CLAIMS_MS.
import {
  CLAIMS_MS,
  type IssuerName,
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

export type { MintParams };
export { mintRepoSeal };
