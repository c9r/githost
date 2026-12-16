// The git aspect's routes in RepoDomain, under `/git/` (ASPECT_ROUTES): what RepoService forwards
// for git, with git's service claim. A refusal is an answer (packs.ts's Refused), sent 200.
//
// - `POST /git/refs` (RefsRequest → RefsResult | Refused): S(git, fetch) for upload-pack, S(git,
//   push) for receive-pack, whose advertisement needs write. ≤ 1 subrequest (can()'s reach).
// - `POST /git/fetch` (FetchHead → FetchPlan): S(git, fetch) and read; the plan and its pack grant
//   (git-fetch.ts). ≤ 1 subrequest (can()'s reach), or for a fork pull's own run, which needs none,
//   ≤ 3 (ci-checkout.ts): whether this repository holds the wants no ref is at, the head's loan of
//   its packs, and when that's refused, whether this repository holds the run's commit.
// - `POST /git/receive/start` (ReceiveStart → ReceiveStarted) and `POST /git/receive/commit`
//   (ReceiveCommit → {report}): S(git, push), a push's two halves (git-receive.ts). Start ≤ 2 (the
//   reach, the reservation); commit 0 (its settle goes by queue).
import { requireService } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { borrowedByRun } from "../ci/ci-checkout.ts";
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
import {
  type FetchPlan,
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
import { commitReceive, startReceive } from "./git-receive.ts";
import * as GitSql from "./git-sql.ts";
import {
  parseFetchHead,
  parseReceiveCommit,
  parseReceiveStart,
  parseRefsRequest,
} from "./git-messages.ts";

const json = (
  body: RefsResult | FetchPlan | ReceiveStarted | { report: Report },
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
    case "fetch":
      return json(
        await fetchPlan(
          access,
          parseFetchHead(await readJson(routing.request)),
        ),
      );
    case "receive/start":
      return json(
        await startReceive(
          access,
          parseReceiveStart(await readJson(routing.request)),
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
): Promise<FetchPlan> {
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
  );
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
