// The code aspect's route in RepoDomain, `POST /code/:action` (ASPECT_ROUTES): what RepoService
// forwards for a surface's code read, with the surface's service claim. The claim's principal must
// read the repository; a refusal is an answer (packs.ts's Refused), sent 200, as is an action's
// failure (CodeFailed).
//
// - A JSON action (code.ts's READ_ACTIONS): its answer. ≤ 2 subrequests: can()'s reach, the engine;
//   a compare with another repository's branch, 2 more: whom it's read for, and that repository's loan.
// - A streamed action (blob, archive, a pull's rawdiff): the engine's call for RepoService to make (StreamPlanned).
//   ≤ 1 subrequest: can()'s reach.
import { requireService } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { anonymous, opened, refusalOf } from "../git/git.ts";
import type { Refused } from "../packs/packs.ts";
import { allows, subjectOf } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import {
  CODE_READ,
  type CodeRead,
  type StreamPlanned,
  isReadAction,
  isStreamAction,
} from "./code.ts";
import { parseCodeBody } from "./code-messages.ts";
import { planStream, readAction } from "./code-ops.ts";

const json = (body: CodeRead | StreamPlanned): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

async function routeCode(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const [action = "", rest] = nextPathSegment(routing.path);
  if (!isPathEnd(rest)) return notFound();
  if (!isReadAction(action) && !isStreamAction(action)) return notFound();
  if (routing.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  const body = parseCodeBody(await readJson(routing.request));
  const refusal = await authorize(access);
  if (refusal !== undefined) return json(refusal);
  const call = {
    context: access.context,
    forId: subjectOf(access).accountId,
    repo: body.repo,
    pull: body.pull ?? null,
    access,
    ...(body.headRepoId === undefined ? {} : { headRepoId: body.headRepoId }),
  };
  return json(
    isStreamAction(action)
      ? await planStream(call, action, body.params)
      : await readAction(call, action, body.params),
  );
}

/** The surface's claim, and read for its principal: a refusal, or undefined when it may. */
async function authorize(
  access: Repo.ContextAccess,
): Promise<Refused | undefined> {
  try {
    requireService(opened(access), CODE_READ);
    await allows(access, "contents:read");
    return undefined;
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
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

export { routeCode };
