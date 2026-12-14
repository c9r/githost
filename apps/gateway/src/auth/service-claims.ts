// Service claims: what one Domain says of itself when it calls another (auth/claims.ts). They name
// the calling Domain, its purpose and, where there is one, the principal acted for, never a bare
// "service". Only Domain sender code mints them, a Domain's actor receivers and ops: .oxlintrc.json
// lets only `*-actor.ts`, `*-ops.ts` and the Account Domain's files import this module, and
// test/claims.test.ts fails if a route or API module (api/**, index.ts, the v3 and web-facing
// entries, `*-routes.ts`, `*-domain.ts`) does. A route that could mint them could claim any
// Domain's say-so for an outside caller.
//
// Queued work never stores a seal: a message that acts for someone stores that principal's id as
// data, and its receiver mints service claims `for` that id when it calls another Domain, at the
// moment of the call. The target re-checks its own policy against `for`, so a principal revoked
// between enqueue and run loses the write.
import type { SecretEnv, ServiceMintParams } from "./claims";
import { mintClaims } from "./claims-mint";

/**
 * A seal of service claims `params.service` for the objects `params.aud` names (env.ts helpers),
 * as the bearer token of a DomainAccess (`{ ...env, token }`). `rid` names the alarm turn or
 * request, for logs. Service claims never carry siteAdmin: no Domain's say-so is a site admin's.
 */
async function mintServiceClaims(
  env: SecretEnv,
  params: ServiceMintParams,
): Promise<string> {
  const { service, aud, rid } = params;
  // Field by field, so nothing else a caller's object holds is signed into the seal.
  return await mintClaims(env, {
    sub: {
      kind: "service",
      from: service.from,
      purpose: service.purpose,
      for: service.for,
    },
    aud,
    rid,
  });
}

export { mintServiceClaims };
