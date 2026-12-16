// web's entry decision (src/entry/worker.ts runs it): pure, so the tests run it without Astro.
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { apexLocation, isGitPath } from "./paths.ts";
import { probeVersion, type VersionEnv } from "./version.ts";

/** What web's entry needs of its bindings: git's service, and the objects /healthz/version asks. */
export interface EntryEnv extends VersionEnv {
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
  if (url.pathname === "/healthz/version") return versionResponse(url, env);
  return pages();
}

/** The probe as JSON, never cached: a deploy polls it for a change. */
async function versionResponse(url: URL, env: EntryEnv): Promise<Response> {
  try {
    return new Response(JSON.stringify(await probeVersion(url, env)), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    // An object that failed otherwise than by not knowing the route is a 502: web itself answered.
    return toHttpErrorResponse(
      error instanceof HttpError && error.status === 400
        ? error
        : new HttpError({
            status: 502,
            type: "upstream",
            message:
              error instanceof HttpError
                ? `an object answered ${String(error.status)}: ${error.message}`
                : "an object didn't answer",
          }),
    );
  }
}
