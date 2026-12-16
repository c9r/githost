// A CI job's report claims (@githost/lib claims.ts ClaimsReport), which the engine alone signs: it
// started the job's machine, so it's the one that can say which job is calling.
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";

/** How long one is good for when it's made for a single call. */
const ONE_CALL_MS = 60_000;

/** `job`'s report claims, for the routes under its own path at api and repo, until `ttlMs` from now. */
async function mintReportClaims(
  serviceKeys: string,
  job: { readonly repoId: number; readonly jobId: number },
  ttlMs: number = ONE_CALL_MS,
): Promise<string> {
  const key = await importSigningKey(serviceKeys, {
    iss: "engine",
    ring: "service",
  });
  return signClaims(key, {
    sub: { kind: "report", repoId: job.repoId, job: job.jobId },
    aud: ["api", "repo"],
    exp: Date.now() + ttlMs,
    rid: crypto.randomUUID(),
  });
}

export { mintReportClaims };
