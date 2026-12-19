// RepoService's upload stream (githost/githost#286): a file chosen on a repository's page goes up as
// its own request, before its commit, and is stored as a pack of its one blob as it arrives
// (blob-pack.ts). Its bytes go between the caller and the engine's put here, never through the
// Repo object, which reserves them, opens the receive and learns the blob's id (commits-stage.ts).
// The page's commit then names the file by that receive's id.
//
// Bounds: 3 subrequests, whatever the file's size: the object's stage, the engine's put, the
// object's stored. A refusal makes fewer. Its CPU is blob-pack's: two native SHA-1s and a CRC-32
// and an Adler-32 in JS over at most 25 MiB.
import {
  getAuthClaims,
  importIssuerKeys,
  type ServiceSub,
} from "@githost/lib/claims";
import { engineService } from "@githost/engine/client";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import * as Parse from "../issues/issues-parse.ts";
import {
  actingOf,
  bearerOf,
  objectAccess,
} from "../releases/releases-service.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { INDEX_BYTES, blobPack } from "./blob-pack.ts";
import { COMMITS_SERVICE_ROUTES } from "./commits-routes.ts";
import type * as CommitsStage from "./commits-stage.ts";

/** RepoService's claim to its own object for an upload: S(repo, "uploads"). */
const PURPOSE = "uploads";

/** What an upload answers: the id a commit's edit names it by, and the blob it holds. */
interface Uploaded {
  readonly id: string;
  readonly blob: string;
  readonly size: number;
}

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

/** `/repos/:repoId/uploads` in repo's service scope. */
async function routeUploadsService(routing: Routing<Env>): Promise<Response> {
  const { env, request, url } = routing;
  const { route, params } = matchRoute(
    COMMITS_SERVICE_ROUTES,
    request.method,
    url.pathname,
  );
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "repo" });
  requireAccepted(route, opened);
  const acting = actingOf(opened, bearerOf(request), PURPOSE);
  return await upload(
    env,
    request,
    url,
    acting,
    Parse.numberParam(params, "repoId"),
  );
}

/**
 * Stage at the object, stream the body through blobPack into the engine's put with its index after
 * it, then name the blob at the object. A body of another length than Content-Length is 400, and
 * its receive expires unnamed: nothing can commit it.
 */
async function upload(
  env: Env,
  request: Request,
  url: URL,
  acting: ServiceSub,
  repoId: number,
): Promise<Response> {
  const length = request.headers.get("Content-Length");
  if (length === null)
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "Content-Length is required",
    });
  const size = /^\d{1,9}$/.test(length) ? Number(length) : NaN;
  const branch =
    url.searchParams.get("branch") ?? invalid("branch is required");
  const body = request.body ?? new Response(new Uint8Array(0)).body!;
  const access: CollabAccess = await objectAccess(env, acting);
  const staged = await (
    await callRepo(access, repoId, "POST", "/commits/staged", { branch, size })
  ).json<CommitsStage.Staged>();

  const { stream, done } = blobPack(size);
  // The pack, then its index once blobPack has seen the last byte: the engine stores the index
  // beside the pack only when it names the pack's checksum.
  const withIndex = new TransformStream<Uint8Array, Uint8Array>({
    async flush(c) {
      c.enqueue((await done).index);
    },
  });
  const putting = engineService.putStream(
    { EngineService: env.EngineService },
    {
      ...staged.grant,
      key: staged.key,
      bytes: staged.bytes,
      index: INDEX_BYTES,
      indexAfter: true,
    },
    body.pipeThrough(stream).pipeThrough(withIndex),
  );
  const [put, made] = await Promise.allSettled([putting, done]);
  if (made.status === "rejected")
    throw new HttpError({
      status: 400,
      type: "contract",
      message:
        "the body isn't the " + String(size) + " bytes Content-Length says",
    });
  if (put.status === "rejected") throw put.reason;
  const { oid } = made.value;
  await callRepo(access, repoId, "POST", "/commits/staged/" + staged.id, {
    branch,
    blob: oid,
  });
  const answer: Uploaded = { id: staged.id, blob: oid, size };
  return new Response(JSON.stringify(answer), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}

export type { Uploaded };
export { routeUploadsService };
