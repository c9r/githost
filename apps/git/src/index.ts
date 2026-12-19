// The git Worker (program system-design.md): smart HTTP, as unmodified git clients speak it. It
// owns the protocol (pkt-lines, v0 and v2, negotiation, side-band, report-status) and asks repo
// for structured data and pack bytes. A credential becomes a seal at auth; whom each call serves
// rides to repo in git's own service claim. git holds no storage, and one secret: SERVICE_KEYS.
//
// Subrequests per request, by construction: one rate-limit call; at most two to auth (a charge on a
// cached seal; verify, when none is cached or its agent's grant changed since); and one to
// RepoService (the refs, the fetch or the push); then at most two more calls (grant-pending's
// waits) and one more verify (grant-stale, or repo refusing a cached seal): 7 (routes.ts).
import type { ExportedHandler } from "@cloudflare/workers-types";
import { packsClient } from "@githost/repo/packs-client";
import { gitDeps } from "./deps.ts";
import type { GitEnv } from "./env.ts";
import { failedResponse, loggedCaller, serveGit } from "./serve.ts";

/**
 * The request's log line: who made it (never a credential), what it asked and how it was answered.
 * One per request, so an hour's requests can be summed by caller or by owner. The path goes without
 * its query.
 */
function logRequest(req: Request, status: number): void {
  const url = new URL(req.url);
  console.log(
    JSON.stringify({
      front: "git",
      method: req.method,
      path: url.pathname,
      service: url.searchParams.get("service"),
      status,
      ...loggedCaller(req),
    }),
  );
}

export default {
  async fetch(req, env) {
    const rid = req.headers.get("cf-ray") ?? crypto.randomUUID();
    const where = `${req.method} ${new URL(req.url).pathname} (${rid})`;
    try {
      const res = await serveGit(req, gitDeps(env, packsClient), rid);
      // Every 5xx leaves a line: the cause, if one was answered, is in the body.
      if (res.status >= 500)
        console.error(`git: ${String(res.status)} for ${where}`);
      logRequest(req, res.status);
      return res;
    } catch (e) {
      const res = failedResponse(e);
      console.error(`git: ${String(res.status)} for ${where}:`, e);
      logRequest(req, res.status);
      return res;
    }
  },
} satisfies ExportedHandler<GitEnv>;
