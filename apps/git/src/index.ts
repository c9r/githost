// The git Worker (program system-design.md): smart HTTP, as unmodified git clients speak it. It
// owns the protocol (pkt-lines, v0 and v2, negotiation, side-band, report-status) and asks repo
// for structured data and pack bytes. A credential becomes a seal at auth; whom each call serves
// rides to repo in git's own service claim. git holds no storage, and one secret: SERVICE_KEYS.
//
// Subrequests per request, by construction: at most one to auth (verify, when the seal isn't
// cached), one rate-limit call, and one to RepoService (the refs, the fetch or the push); then at
// most two more calls (grant-pending's waits) and one more verify (grant-stale): 6 (routes.ts).
import type { ExportedHandler } from "@cloudflare/workers-types";
import { packsClient } from "@githost/repo/packs-client";
import type { PacksClient } from "@githost/repo/packs";
import { gitDeps } from "./deps.ts";
import type { GitEnv } from "./env.ts";
import { serveGit } from "./serve.ts";
import { sliced } from "./sliced.ts";

/** repo's client, its fetch answer (the lines, then the pack) read in slices (sliced.ts). */
const packs: PacksClient = {
  ...packsClient,
  async fetch(access, head, request) {
    return sliced(await packsClient.fetch(access, head, request));
  },
};

export default {
  async fetch(req, env) {
    const rid = req.headers.get("cf-ray") ?? crypto.randomUUID();
    const where = `${req.method} ${new URL(req.url).pathname} (${rid})`;
    try {
      // A push's body in slices too, before anything counts or reads it (sliced.ts).
      const sent =
        req.body === null ? req : new Request(req, { body: sliced(req.body) });
      const res = await serveGit(sent, gitDeps(env, packs), rid);
      // Every 5xx leaves a line: the cause, if one was answered, is in the body.
      if (res.status >= 500)
        console.error(`git: ${String(res.status)} for ${where}`);
      return res;
    } catch (e) {
      console.error(`git: 500 for ${where}:`, e);
      return new Response("internal error\n", { status: 500 });
    }
  },
} satisfies ExportedHandler<GitEnv>;
