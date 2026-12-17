// The git aspect's routes in RepoDomain, under `/git/` (ASPECT_ROUTES): what RepoService forwards
// for git, with git's service claim. A refusal is an answer (packs.ts's Refused), sent 200.
//
// - `POST /git/refs` (RefsRequest → RefsResult | Refused): S(git, fetch) for upload-pack, S(git,
//   push) for receive-pack, whose advertisement needs write. ≤ 1 subrequest (can()'s reach).
// - `POST /git/fetch` (FetchHead → FetchPlan, or NDJSON lines to a caller that accepts them, which
//   a full clone waiting for its cover is told it waits by: packs/cover-ops.ts): S(git, fetch) and
//   read; the plan and its pack grant (git-fetch.ts). The wait makes no call, however long. ≤ 1 subrequest (can()'s reach), and one
//   loan for each fork pull head it wants, ≤ MAX_LENT (git-fetch.ts); or for a fork pull's own run,
//   which needs no reach, ≤ 3 (ci-checkout.ts): whether this repository holds the wants no ref is
//   at, the head's loan of its packs, and when that's refused, whether this repository holds the
//   run's commit.
// - `POST /git/receive/start` (ReceiveStart → ReceiveStarted) and `POST /git/receive/commit`
//   (ReceiveCommit → {report}): S(git, push), a push's two halves (git-receive.ts). Start ≤ 2 (the
//   reach, the reservation); commit 0 (its settle goes by queue).
import { requireService } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { borrowedByRun, isJobs } from "../ci/ci-checkout.ts";
import type { Env } from "../cloudflare.ts";
import type {
  FetchHead,
  RefsRequest,
  RefsResult,
  Refused,
} from "../packs/packs.ts";
import { allows, subjectOf } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as CoverOps from "../packs/cover-ops.ts";
import { LINES } from "./git-lines.ts";
import {
  type FetchPlan,
  type FetchWait,
  type ReceiveStarted,
  type Report,
  GIT_FETCH,
  GIT_PUSH,
  RECEIVE_CAPABILITIES,
  anonymous,
  opened,
  refusalOf,
} from "./git.ts";
import { planFetch } from "./git-fetch.ts";
import { commitReceive, stageReceive, startReceive } from "./git-receive.ts";
import * as GitSql from "./git-sql.ts";
import {
  parseFetchHead,
  parseReceiveCommit,
  parseReceiveStage,
  parseReceiveStart,
  parseRefsRequest,
} from "./git-messages.ts";

const json = (
  body:
    | RefsResult
    | FetchPlan
    | ReceiveStarted
    | { report: Report }
    | { uploadId: string },
): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

async function routeGit(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const [segment, rest] = nextPathSegment(routing.path);
  const [part, end] = nextPathSegment(rest);
  const path = isPathEnd(rest) ? segment : `${segment}/${part}`;
  if (!isPathEnd(rest) && !isPathEnd(end)) return notFound();
  if (routing.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  switch (path) {
    case "refs":
      return json(
        await refs(access, parseRefsRequest(await readJson(routing.request))),
      );
    case "fetch": {
      const head = parseFetchHead(await readJson(routing.request));
      const lines = takesLines(routing.request);
      const planned = await fetchPlan(access, head, lines);
      if ("wait" in planned) return waitLines(access, head, planned);
      return lines ? linesOf(planned) : json(planned);
    }
    case "receive/start":
      return json(
        await startReceive(
          access,
          parseReceiveStart(await readJson(routing.request)),
        ),
      );
    case "receive/stage":
      return json(
        await stageReceive(
          access,
          parseReceiveStage(await readJson(routing.request)),
        ),
      );
    case "receive/commit":
      return json({
        report: await commitReceive(
          access,
          parseReceiveCommit(await readJson(routing.request)),
        ),
      });
    default:
      return notFound();
  }
}

/** A fetch's plan: read is required, and the grant names whom it serves. */
async function fetchPlan(
  access: Repo.ContextAccess,
  head: FetchHead,
  canWait: boolean,
): Promise<FetchPlan | FetchWait> {
  try {
    requireService(opened(access), GIT_FETCH);
    await allows(access, "contents:read");
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
  let borrowed: readonly string[];
  try {
    borrowed = await borrowedByRun(access, head.wants);
  } catch (error) {
    // The head lends nothing now (its author can't read it any longer): git says why.
    if (error instanceof HttpError && error.status === 422)
      return { error: error.message };
    throw error;
  }
  return await planFetch(
    access.context,
    head,
    subjectOf(access).accountId,
    borrowed,
    canWait,
    // A job's fork commits are its run's alone (ci-checkout.ts): a pull_request_target job's never.
    !isJobs(access),
  );
}

/**
 * The fetch answer as NDJSON lines (`accept: application/x-githost-lines`): RepoService's, which
 * relays them. Without a wait, one line, the plan. With one (a full clone waiting for its cover):
 * `{wait: {stream}}` at once, whose negotiation and packfile section git can send now; then a
 * `{progress}` line at once and every PROGRESS_MS after; then the plan, whose stream is the wait's, or `{error}`.
 */

/** How often a waiting clone is told it still waits. */
const PROGRESS_MS = 5_000;

/** Covers one clone waits for at most: past it the repository moves faster than one is built. */
const MAX_BUILDS = 2;

const takesLines = (request: Request): boolean =>
  request.headers.get("accept")?.includes(LINES) === true;

const encoder = new TextEncoder();

function linesOf(plan: FetchPlan): Response {
  return new Response(JSON.stringify(plan) + "\n", {
    headers: { "Content-Type": LINES },
  });
}

/**
 * A full clone that waits for its cover: the negotiation at once, progress while the cover job
 * runs, then the plan that streams it. The wait makes no call: the cover's swap wakes it
 * (CoverOps.wait), and its plan is the cover's, read here. A client that goes stops it.
 */
function waitLines(
  access: Repo.ContextAccess,
  head: FetchHead,
  first: FetchWait,
): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const gone = new AbortController();
  const put = async (line: unknown): Promise<void> => {
    try {
      await writer.write(encoder.encode(JSON.stringify(line) + "\n"));
    } catch {
      gone.abort();
    }
  };
  const { sql } = access.context;
  const forId = subjectOf(access).accountId;
  const started = Date.now();
  // Read through a call: the loop's own test would narrow it for the TypeScript checker.
  const isGone = (): boolean => gone.signal.aborted;
  const run = async (): Promise<void> => {
    // With its follow, when the cover is built as a flight: RepoService then follows it and reads
    // no more of these lines (cover-flight.md).
    await put({
      wait: {
        stream: first.wait.stream,
        ...(first.wait.follow === undefined
          ? {}
          : { follow: first.wait.follow }),
      },
    });
    await put({
      progress: "githost: building one pack for this repository's clones\n",
    });
    let jobId = first.wait.jobId;
    for (let builds = 1; !isGone(); builds++) {
      if (!CoverOps.ended(sql, jobId)) {
        const tick = setInterval(() => {
          const s = Math.round((Date.now() - started) / 1000);
          void put({
            progress: `githost: building one pack for this repository's clones, ${String(s)} s so far\r`,
          });
        }, PROGRESS_MS);
        try {
          await CoverOps.wait(jobId, gone.signal);
        } finally {
          clearInterval(tick);
        }
      }
      if (isGone()) return;
      // The cover couldn't be built, or refs moved past the builds one clone waits for (a
      // repository pushed to all the time): the engine builds this clone's pack, as it does for a
      // clone no cover serves. Its negotiation is the one already sent (a full clone's), so only
      // its pack follows (git-service.ts builtPack).
      const failed = CoverOps.failure(sql, jobId);
      const plan = await planFetch(
        access.context,
        head,
        forId,
        [],
        failed === undefined && builds < MAX_BUILDS,
      );
      if ("wait" in plan) {
        jobId = plan.wait.jobId;
        continue;
      }
      if ("engine" in plan)
        await put({
          progress:
            failed === undefined
              ? "githost: this repository moved on while its clone pack was built; building this clone's pack instead\n"
              : `githost: the clone pack couldn't be built (${failed}); building this clone's pack instead\n`,
        });
      await put(
        ("stream" in plan && plan.concat !== null) ||
          "engine" in plan ||
          "refused" in plan ||
          "error" in plan
          ? plan
          : {
              error:
                "githost: no pack could be planned for this clone; try again",
            },
      );
      return;
    }
  };
  void run()
    .catch((error: unknown) =>
      put({
        error: `githost: ${error instanceof Error ? error.message : String(error)}`,
      }),
    )
    .finally(() => {
      void writer.close().catch(() => undefined);
    });
  return new Response(readable, { headers: { "Content-Type": LINES } });
}

/** The advertisement: the refs a client sees, HEAD, and what repo adds to git's capabilities. */
async function refs(
  access: Repo.ContextAccess,
  req: RefsRequest,
): Promise<RefsResult | Refused> {
  const push = req.service === "receive-pack";
  try {
    requireService(opened(access), push ? GIT_PUSH : GIT_FETCH);
    await allows(access, push ? "contents:write" : "contents:read");
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
  const { sql, entity } = access.context;
  const target = "refs/heads/" + entity.defaultBranch;
  return {
    head: { target, oid: RefsSql.select(sql, target)?.oid ?? null },
    refs: GitSql.selectAdvertised(
      sql,
      entity.repoId,
      req.refPrefixes,
      req.peel,
      !push,
    ),
    capabilities: push ? [...RECEIVE_CAPABILITIES] : [],
  };
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

export { routeGit };
