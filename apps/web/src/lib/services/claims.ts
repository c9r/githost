// web's service claims: signed with web's own key (SERVICE_KEYS) and cached per isolate until 10 s
// before they expire, as git's are (apps/git/src/deps.ts). A claim acts on the viewer's seal, or
// for nobody on a stranger's page. Signing is local, so a claim costs no subrequest.

import {
  createCache,
  getCached,
  putCached,
  serviceCacheKey,
} from "@githost/lib/claims-cache";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { lifetimeOf } from "@githost/lib/claims";

/** web's claims by callee, purpose and seal: this isolate's. */
const claims = createCache(10_000);

/** web's signing key, imported once per isolate for the ring it was imported from. */
let signing:
  | { readonly ring: string; readonly key: ReturnType<typeof importSigningKey> }
  | undefined;

function signingKey(ring: string): ReturnType<typeof importSigningKey> {
  if (signing?.ring !== ring)
    signing = {
      ring,
      key: importSigningKey(ring, { iss: "web", ring: "service" }),
    };
  return signing.key;
}

/** Who a claim acts for: the viewer's seal, or null for a stranger. */
export interface ClaimRequest {
  readonly aud: "repo" | "auth";
  readonly purpose: string;
  readonly seal: string | null;
  readonly rid: string;
}

/** web's service claim for `r`, from SERVICE_KEYS, cached until 10 s before it expires. */
export async function serviceClaim(
  ring: string,
  r: ClaimRequest,
): Promise<string> {
  const key = await serviceCacheKey({
    callee: r.aud,
    purpose: r.purpose,
    acting:
      r.seal === null ? { kind: "anonymous" } : { kind: "on", seal: r.seal },
  });
  const now = Date.now();
  const hit = getCached(claims, key, now);
  if (hit !== undefined) return hit;
  const exp = now + lifetimeOf("service");
  const token = await signClaims(await signingKey(ring), {
    sub:
      r.seal === null
        ? { kind: "service", purpose: r.purpose, anonymous: true }
        : { kind: "service", purpose: r.purpose, on: r.seal },
    aud: [r.aud],
    exp,
    rid: r.rid,
  });
  putCached(claims, key, { token, exp }, now);
  return token;
}
