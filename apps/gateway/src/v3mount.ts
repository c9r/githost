// The context code's v3 tables (releases/routes.ts, forks/routes.ts) are written against. The
// tables are mounted by platform's /api/v3 router (api/v3.ts, `codeRoutes`), which matches the
// path, calls authorize() once and checks the route's `action` with can() before the handler runs;
// it builds this context from its own. New tables should use api/v3.ts's `Route` and `V3Ctx`.
//
// Repositories are `owner/name`; handlers get the resolved `RepoRef` (its storage key `r<id>` for R2
// and the engine, its `handle` for events, its `full` name for the Repo DO and URLs).

import type { Authorized } from "./auth/authorize";
import type { RepoRef } from "./accounts/names";
import type { Env, repoStub } from "./env";
import type { Principal } from "./directory/directory";

export interface V3Ctx {
  env: Env;
  req: Request;
  url: URL;
  /** Pattern parameters, decoded; `*name` captures the rest of the path (may be empty). */
  params: Record<string, string>;
  /** The caller as today's code names it (attribution: `auth.actor`). */
  principal: Principal;
  /** platform's authorize() result: subject, policy and can() with reasons. */
  auth: Authorized;
  /** The repository: `full` (owner/name), `handle` (events, index), `key` (R2 and engine: r<id>). */
  repo: RepoRef;
  stub: ReturnType<typeof repoStub>;
  can(action: string, ref?: string): boolean;
}

export interface Route {
  method: string;
  /** e.g. `/repos/:owner/:repo/contents/*path` (relative to /api/v3). */
  pattern: string;
  /** Platform's permission action, checked before the handler runs. */
  action: string;
  handler(ctx: V3Ctx): Promise<Response>;
}

export function v3json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

const DOCS = "https://docs.github.com/rest";
/** A GitHub-shaped error response (for handlers that return rather than throw). */
export const ghError = (
  status: number,
  message: string,
  extra: Record<string, unknown> = {},
) => v3json({ message, documentation_url: DOCS, ...extra }, status);
