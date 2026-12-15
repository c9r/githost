// web's entry decision (src/entry/worker.ts runs it): pure, so the tests run it without Astro.
import { apexLocation, isGitPath } from "./paths.ts";

/** What web's entry needs of its bindings: git's service. */
export interface EntryEnv {
  readonly GitService: { fetch(request: Request): Promise<Response> };
  /** The instance's origin (`https://host`): www redirects to its host only. */
  readonly PUBLIC_ORIGIN: string;
}

/** The request, decided: a redirect, git's, a health answer, or Astro's (`pages`). */
export async function receive(
  req: Request,
  env: EntryEnv,
  pages: () => Promise<Response>,
): Promise<Response> {
  const url = new URL(req.url);
  const apex = apexLocation(url, new URL(env.PUBLIC_ORIGIN).hostname);
  if (apex !== undefined)
    return new Response(null, { status: 301, headers: { location: apex } });
  if (isGitPath(url.pathname)) return env.GitService.fetch(req);
  if (url.pathname === "/healthz") return new Response("ok\n");
  return pages();
}
