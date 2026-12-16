// JobEgress: the way to githost from a Container with one CI job in it (job-domain.ts; docs/using/ci.md,
// "One address for githost's own calls"). Its image calls http://gateway.internal, which JobDomain
// intercepts for this, with the job it serves in the props. What the runner itself calls
// (crates/runner gateway.rs and git.rs) goes on to RUNNER_GATEWAY, the instance's public origin, and
// nothing else does. The job reaches the rest of the world, githost's public address included, over
// the internet, with whatever its own token allows there:
//   /api/runner/ci/jobs/<its repository>/<its job>[/…]   its reports, logs, artifacts and caches
//   POST /<owner>/<name>/git-upload-pack                 its checkout, on the token it was given
// A call home is rebuilt here from its parts, and carries a credential made here for this one call (a
// report claim, good for a minute), in place of whatever the Container sent. So the job, root in
// there, never holds what its reports are trusted by, and can't report for another.
//
// At most two subrequests a request: the call itself, both ways streamed (a redirect is handed back,
// never followed), and, when it was one of the job's own and githost accepted it, telling JobDomain,
// which keeps the Container from being stopped as idle while the job runs (runner-start.ts
// RUNNER_IDLE_MS). Nothing else counts. A job's code can call this address too: were a refused call or
// a public repository's checkout enough, a process it left behind could keep its machine for ever.
// Once the job is over githost refuses its calls, so its Container is no longer heard and stops, were
// nothing else to stop it.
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

/** The methods a job's own calls have. api's routes say which there are. */
const CI_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT"]);
/** What may follow a job's own address: the same plain segments, and none at all for its report. */
const OWN = /^(?:\/[A-Za-z0-9-]+)*$/;
const FETCH = /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/git-upload-pack$/;

/** The answer to a call that isn't a job's own: which ones are. */
async function refuse(req: Request, message: string): Promise<Response> {
  await req.body?.cancel();
  return toHttpErrorResponse(
    new HttpError({ status: 403, type: "runner-egress", message }),
  );
}

/** `req` as it's sent on: to `path` at `gateway`, with the headers a runner sends and no others. */
function passedOn(
  req: Request,
  to: { gateway: string; path: string; authorization?: string | undefined },
): Request {
  const headers = new Headers();
  for (const name of HEADERS) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (to.authorization !== undefined)
    headers.set("authorization", to.authorization);
  return new Request(new URL(to.path, to.gateway), {
    method: req.method,
    headers,
    body: req.body,
    redirect: "manual",
  });
}

/** Tell a Container's object that it was heard. It never costs the runner its answer: the next call says it again. */
async function said(heard: Promise<void>): Promise<void> {
  try {
    await heard;
  } catch (e) {
    console.error(
      `runner egress: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** The job a Container has to itself. */
interface EgressJob {
  readonly repoId: number;
  readonly jobId: number;
}

/** What follows `job`'s own address in `path`, or undefined when it's another's or no job's. */
function ownCall(path: string, job: EgressJob): string | undefined {
  const own =
    "/api/runner/ci/jobs/" + String(job.repoId) + "/" + String(job.jobId);
  if (!path.startsWith(own)) return undefined;
  const rest = path.slice(own.length);
  return OWN.test(rest) ? rest : undefined;
}

/**
 * The call out of a Container that has `job` to itself: its own calls home under a credential `mint`
 * makes for this call, and its checkout, on the token the job itself was given.
 */
async function jobEgress(
  req: Request,
  to: {
    job: EgressJob | undefined;
    gateway: string;
    /** The job's report claims, for a minute. */
    mint: (job: EgressJob) => Promise<string>;
    /** The job made a call of its own, and githost accepted it. */
    heard: (job: EgressJob) => Promise<void>;
    send: (req: Request) => Promise<Response>;
  },
): Promise<Response> {
  const url = new URL(req.url);
  const { job } = to;
  // `OWN` and `FETCH` take no percent-encoding and no empty segment, and parsing has resolved any dots:
  // what's matched here is what the origin routes by.
  if (job !== undefined && url.hostname === RUNNER_EGRESS_HOST) {
    if (req.method === "POST" && url.search === "" && FETCH.test(url.pathname))
      return to.send(
        passedOn(req, { gateway: to.gateway, path: url.pathname }),
      );
    const rest = ownCall(url.pathname, job);
    // No call of a job's has a query, so one that has isn't a job's.
    if (rest !== undefined && url.search === "" && CI_METHODS.has(req.method)) {
      const answer = await to.send(
        passedOn(req, {
          gateway: to.gateway,
          path:
            "/api/runner/ci/jobs/" +
            String(job.repoId) +
            "/" +
            String(job.jobId) +
            rest,
          authorization: "Bearer " + (await to.mint(job)),
        }),
      );
      if (answer.ok) await said(to.heard(job));
      return answer;
    }
  }
  return refuse(
    req,
    "gateway.internal takes only this job's own reports and its checkout; call githost by its public address",
  );
}

export type { EgressJob };
export { RUNNER_EGRESS_HOST, jobEgress };
