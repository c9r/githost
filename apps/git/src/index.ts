// The git Worker (program system-design.md): smart HTTP, as unmodified git clients speak it. It
// owns the protocol (pkt-lines, v0 and v2, negotiation, side-band, report-status) and asks repo
// for structured data and pack bytes. A credential becomes a seal at auth; whom each call serves
// rides to repo in git's own service claim. git holds no storage, and one secret: SERVICE_KEYS.
//
// Subrequests per request, by construction: at most one to auth (verify, when the seal isn't
// cached), one rate-limit call, and one or two to RepoService (the advertisement's refs, then the
// fetch or the push), doubled once at most when repo answers grant-stale: 8 at the very most.
import type { ExportedHandler } from "@cloudflare/workers-types";
import { packsClient } from "@githost/repo/packs-client";
import { gitDeps } from "./deps.ts";
import type { GitEnv } from "./env.ts";
import { serveGit } from "./serve.ts";

export default {
  fetch: (req, env) =>
    serveGit(
      req,
      gitDeps(env, packsClient),
      req.headers.get("cf-ray") ?? crypto.randomUUID(),
    ),
} satisfies ExportedHandler<GitEnv>;
