// The shed in front of the Durable Objects (program rate-limit-binding.md): each presented
// credential, keyed by its hash, on the CredentialLimiter binding, once per request, at the public
// Worker it arrives at. Its ceiling is far above any rate GitHub's limits allow, so only a runaway
// loop meets it; the exact limits are counted behind it. Keyed by the credential, a bad token burns
// only its own key, so nobody can shed someone else by naming them.
import type { RateLimit } from "@cloudflare/workers-types";

/** The limiter's period, seconds (config/resources.ts CREDENTIAL_LIMITER): a refusal's Retry-After. */
export const SHED_PERIOD_S = 10;

/**
 * The credential a request presents in its Authorization header: a Bearer or `token` value, or
 * Basic's password (git's credential is the token there). undefined when it presents none.
 */
export function credentialOf(authorization: string | null): string | undefined {
  if (authorization === null) return undefined;
  const m = /^(\S+)\s+(\S+)$/.exec(authorization.trim());
  if (m === null) return undefined;
  const [, scheme = "", value = ""] = m;
  const s = scheme.toLowerCase();
  if (s === "bearer" || s === "token") return value;
  if (s !== "basic") return undefined;
  let decoded: string;
  try {
    decoded = atob(value);
  } catch {
    return undefined;
  }
  const colon = decoded.indexOf(":");
  const secret = colon === -1 ? "" : decoded.slice(colon + 1);
  return secret === "" ? undefined : secret;
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Whether a request may go on: true without a credential, without the binding, or when the
 * limiter fails (it only protects the objects; the exact counts are still kept behind it).
 */
export async function underShed(
  limiter: RateLimit | undefined,
  authorization: string | null,
): Promise<boolean> {
  const cred = credentialOf(authorization);
  if (cred === undefined || limiter === undefined) return true;
  try {
    const r = await limiter.limit({ key: `cred:${await sha256Hex(cred)}` });
    return r.success;
  } catch {
    return true;
  }
}

/**
 * The refusal, as a secondary rate limit is GitHub's: 429 with Retry-After. git prints a plain
 * line; anything else gets GitHub's JSON error.
 */
export function shedResponse(git: boolean): Response {
  const message =
    "You have exceeded a secondary rate limit. Please wait a few seconds before you try again.";
  const headers = {
    "retry-after": String(SHED_PERIOD_S),
    "content-type": git
      ? "text/plain; charset=utf-8"
      : "application/json; charset=utf-8",
  };
  return new Response(
    git
      ? `${message}\n`
      : JSON.stringify({
          message,
          documentation_url:
            "https://docs.github.com/rest/using-the-rest-api/rate-limits-for-the-rest-api#about-secondary-rate-limits",
        }),
    { status: 429, headers },
  );
}
