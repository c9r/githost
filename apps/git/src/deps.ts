// GitDeps from the Worker's env: auth's verify through its service client, git's service claims
// signed with git's own key and cached per isolate, the per-IP limiter, and the seal cache. Each
// cache is this isolate's: a seal until 10 s before it expires (lib's CACHE_MARGIN_MS).
import type { PacksClient } from "@githost/repo/packs";
import { endedAgentMessage } from "@githost/auth/credential";
import * as ServiceClient from "@githost/auth/service-client";
import { HttpError } from "@githost/lib/http-error";
import {
  chargeGit,
  chargeGitStart,
  chargeVerify,
  chargeCredential,
} from "@githost/lib/shed";
import {
  createCache,
  credentialHash,
  forget,
  getCached,
  putCached,
  sealCacheKey,
  serviceCacheKey,
} from "@githost/lib/claims-cache";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { lifetimeOf, sealExpiry } from "@githost/lib/claims";
import type * as Rate from "@githost/lib/ratelimit";
import type { GitEnv } from "./env.ts";
import type { GitDeps, Verified } from "./serve.ts";
import { sliced } from "./sliced.ts";

/** Seals by credential, and git's service claims by callee, purpose and seal: this isolate's. */
const seals = createCache(10_000);
const claims = createCache(10_000);

/** What verifying costs at auth's meter: one core request. */
const METER = {
  resource: "core",
  cost: 1,
  write: false,
  conditional: false,
} as const;

/** git's signing key, imported once per isolate for the ring it was imported from. */
let signing:
  | { readonly ring: string; readonly key: ReturnType<typeof importSigningKey> }
  | undefined;

function signingKey(ring: string): ReturnType<typeof importSigningKey> {
  if (signing?.ring !== ring)
    signing = {
      ring,
      key: importSigningKey(ring, { iss: "git", ring: "service" }),
    };
  return signing.key;
}

export function gitDeps(env: GitEnv, packs: PacksClient): GitDeps {
  /** git's service claim to `aud` for `purpose`, cached until 10 s before it expires. */
  async function serviceClaim(
    aud: "repo" | "auth",
    purpose: string,
    seal: string | null,
    rid: string,
  ): Promise<string> {
    const key = await serviceCacheKey({
      callee: aud,
      purpose,
      acting: seal === null ? { kind: "anonymous" } : { kind: "on", seal },
    });
    const now = Date.now();
    const hit = getCached(claims, key, now);
    if (hit !== undefined) return hit;
    const signer = await signingKey(env.SERVICE_KEYS);
    const exp = now + lifetimeOf("service");
    const token = await signClaims(signer, {
      sub:
        seal === null
          ? { kind: "service", purpose, anonymous: true }
          : { kind: "service", purpose, on: seal },
      aud: [aud],
      exp,
      rid,
    });
    putCached(claims, key, { token, exp }, now);
    return token;
  }

  return {
    repo: env.RepoService,
    packs,
    slices: sliced,
    async verify(credential, rid): Promise<Verified> {
      const token = await serviceClaim("auth", "verify", null, rid);
      try {
        const v = await ServiceClient.verifyCredential(
          { AuthService: env.AuthService, token },
          // Addressed to auth as well as repo: a request on the cached seal is charged through
          // auth's POST /service/rate/charge, which opens it (A-615), as api's VERIFY_AUD does.
          { credential, aud: ["repo", "auth"], rid, meter: METER },
        );
        if (v.seal === null)
          return v.rate !== null && v.rate.refused !== null
            ? { refused: "rate", retryAfter: retryAfter(v.rate) }
            : { refused: "credential" };
        const exp = sealExpiry(v.seal);
        return exp === undefined
          ? { refused: "credential" }
          : { seal: v.seal, exp };
      } catch (e) {
        const ended = endedAgentMessage(e);
        if (ended !== undefined) return { refused: "ended", message: ended };
        // A credential auth can't read (422: past its length, say) is as refused as a wrong one:
        // git's challenge, never a 500.
        if (
          e instanceof HttpError &&
          (e.status === 400 || e.status === 401 || e.status === 422)
        )
          return { refused: "credential" };
        if (e instanceof HttpError && e.status === 429)
          return { refused: "rate", retryAfter: 60 };
        throw e;
      }
    },
    claim: (purpose, seal, rid) => serviceClaim("repo", purpose, seal, rid),
    async admitAnonymous(ip, start) {
      return start
        ? await chargeGitStart(env.GitStartLimiter, ip)
        : await chargeGit(env.GitLimiter, ip);
    },
    async admitVerify(ip) {
      return await chargeVerify(env.VerifyLimiter, ip);
    },
    async admitCredential(credential) {
      return await chargeCredential(
        env.CredentialLimiter,
        await sealCacheKey(credential),
      );
    },
    async chargeSeal(credential, seal, rid) {
      const token = await serviceClaim("auth", "rate", seal, rid);
      try {
        const rate = await ServiceClient.chargeSeal(
          { AuthService: env.AuthService, token },
          { meter: METER, credential: await credentialHash(credential) },
        );
        return rate.refused === null
          ? { charged: true }
          : { refused: "rate", retryAfter: retryAfter(rate) };
      } catch (e) {
        if (e instanceof HttpError && e.status === 401)
          return {
            refused: e.type === "grant-stale" ? "grant-stale" : "credential",
          };
        if (e instanceof HttpError && e.status === 429)
          return { refused: "rate", retryAfter: 60 };
        throw e;
      }
    },
    async cachedSeal(credential) {
      return getCached(seals, await sealCacheKey(credential), Date.now());
    },
    async cacheSeal(credential, seal, exp) {
      putCached(
        seals,
        await sealCacheKey(credential),
        { token: seal, exp },
        Date.now(),
      );
    },
    async dropSeal(credential) {
      await forget(seals, credential);
    },
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** Seconds to wait: a secondary refusal's own, else until the charged bucket resets; at least 1. */
function retryAfter(rate: Rate.State): number {
  if (rate.retryAfter > 0) return rate.retryAfter;
  return Math.max(1, Math.ceil(rate[rate.resource].reset - Date.now() / 1000));
}
