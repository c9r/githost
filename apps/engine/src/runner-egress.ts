// RunnerEgress: a runner Container's only way out (the gateway's RunnerEgress, ported; docs/using/ci.md,
// "No way out but the gateway"). A runner runs anyone's jobs, and where its image can't start
// bubblewrap the Container is their only boundary, so it has no internet: its image calls
// http://gateway.internal, which RunnerDomain intercepts for this, with the dispatch it serves in the
// props. What the runner itself calls (crates/runner gateway.rs and git.rs) goes on to RUNNER_GATEWAY,
// the instance's public origin, and nothing else does:
//   /api/runner/ci/dispatches/<this dispatch>/…   its reports, logs, artifacts and caches
//   POST /<owner>/<name>/git-upload-pack          its checkout
// Another dispatch's path is refused whatever token comes with it: a job can hold a token its author
// put there, and writing to that author's own dispatch would carry a secret out. For the same reason
// nothing here pushes.
//
// One subrequest a request, both ways streamed; a redirect is handed back, never followed.
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";

/** The host a runner calls: its image's `--gateway` (crates/runner/Dockerfile). */
const RUNNER_EGRESS_HOST = "gateway.internal";

/**
 * The request headers passed on, all a runner sends. What a job adds (a cookie, another credential,
 * a forwarding header) stays here.
 */
const HEADERS = [
  "accept",
  "authorization",
  "content-length",
  "content-type",
  "user-agent",
  "x-githost-upload-id",
] as const;

/** A dispatch's calls under `/api/runner/ci/dispatches/<id>/`. api's routes say which there are. */
const CI_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT"]);
const CI =
  /^\/api\/runner\/ci\/dispatches\/([A-Za-z0-9-]+)(?:\/[A-Za-z0-9-]+)+$/;
const FETCH = /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/git-upload-pack$/;

/** Whether a runner serving `dispatch` may make this call. The path is the parsed URL's. */
function allowed(method: string, url: URL, dispatch: string): boolean {
  // The patterns take no percent-encoding and no empty segment, and parsing has resolved any dots:
  // what's matched here is what the origin routes by.
  if (url.hostname !== RUNNER_EGRESS_HOST) return false;
  if (method === "POST" && url.search === "" && FETCH.test(url.pathname))
    return true;
  return CI_METHODS.has(method) && CI.exec(url.pathname)?.[1] === dispatch;
}

/** A runner Container's call out, for the dispatch it serves, sent to `gateway` by `send`. */
async function runnerEgress(
  req: Request,
  to: {
    dispatch: string | undefined;
    gateway: string;
    send: (req: Request) => Promise<Response>;
  },
): Promise<Response> {
  const url = new URL(req.url);
  if (to.dispatch === undefined || !allowed(req.method, url, to.dispatch)) {
    await req.body?.cancel();
    return toHttpErrorResponse(
      new HttpError({
        status: 403,
        type: "runner-egress",
        message:
          "A CI job has no internet access: its runner reaches only githost, for its own run's reports and checkouts",
      }),
    );
  }
  const headers = new Headers();
  for (const name of HEADERS) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return to.send(
    new Request(new URL(url.pathname + url.search, to.gateway), {
      method: req.method,
      headers,
      body: req.body,
      redirect: "manual",
    }),
  );
}

export { RUNNER_EGRESS_HOST, runnerEgress };
