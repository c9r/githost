// The git Worker (program system-design.md): smart HTTP, as unmodified git clients speak it. It
// owns the protocol (pkt-lines, v0 and v2, negotiation, side-band, report-status) and asks repo
// for structured data and pack bytes. A credential becomes a seal at auth; whom each call serves
// rides to repo in git's own service claim. git holds no storage, and one secret: SERVICE_KEYS.
//
// Subrequests per request, by construction: one rate-limit call; at most two to auth (a charge on a
// cached seal; verify, when none is cached or its agent's grant changed since); and one to
// RepoService (the refs, the fetch or the push); then at most two more calls (grant-pending's
// waits) and one more verify (grant-stale): 7 (routes.ts).
import type { ExportedHandler } from "@cloudflare/workers-types";
import { packsClient } from "@githost/repo/packs-client";
import { gitDeps } from "./deps.ts";
import type { GitEnv } from "./env.ts";
import { failedResponse, serveGit } from "./serve.ts";

export default {
  async fetch(req, env) {
    const rid = req.headers.get("cf-ray") ?? crypto.randomUUID();
    const where = `${req.method} ${new URL(req.url).pathname} (${rid})`;
    try {
      const res = await serveGit(req, gitDeps(env, packsClient), rid);
      // Every 5xx leaves a line: the cause, if one was answered, is in the body.
      if (res.status >= 500)
        console.error(`git: ${String(res.status)} for ${where}`);
      return res;
    } catch (e) {
      const res = failedResponse(e);
      console.error(`git: ${String(res.status)} for ${where}:`, e);
      return res;
    }
  },
} satisfies ExportedHandler<GitEnv>;
