// The code aspect's typed client, for web, api and mcp over RepoService (packs.ts's CodeClient;
// backend-client). One subrequest per call. A refusal (Refused) and an action's failure
// (CodeFailed) are answers, sent 200; anything not 2xx throws HttpError. A streamed action's bytes
// are told from its refusal by `x-githost-oid`, which only bytes carry.
import type { CodeActions, CodeStreams } from "@githost/engine/contract";
import { fetchDomainStream } from "@githost/lib/domain-fetch-stream";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type {
  CodeAnswered,
  CodeClient,
  CodeFailed,
  CodeReadRequest,
  CodeStreamRequest,
  CodeStreamed,
  Refused,
  SurfaceAccess,
} from "../packs/packs.ts";

const ORIGIN = "https://repo.local";

function post(access: SurfaceAccess, req: CodeReadRequest | CodeStreamRequest) {
  return fetchDomainStream(
    access.RepoService,
    ORIGIN + "/code/" + encodeURIComponent(req.action),
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.claim),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        repo: req.repo,
        params: req.params,
        ...(req.pull === undefined ? {} : { pull: req.pull }),
        ...("headRepo" in req && req.headRepo !== undefined
          ? { headRepo: req.headRepo }
          : {}),
      }),
    },
  );
}

/** `POST /code/:action` for a JSON action. */
async function read<A extends keyof CodeActions>(
  access: SurfaceAccess,
  req: CodeReadRequest<A>,
): Promise<CodeAnswered<CodeActions[A]["answer"]> | CodeFailed | Refused> {
  const res = await post(access, req);
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return res.json<
    CodeAnswered<CodeActions[A]["answer"]> | CodeFailed | Refused
  >();
}

/** `POST /code/:action` for a streamed action (blob, archive): its bytes as they come. */
async function stream<A extends keyof CodeStreams>(
  access: SurfaceAccess,
  req: CodeStreamRequest<A>,
): Promise<CodeStreamed | CodeFailed | Refused> {
  const res = await post(access, req);
  if (!res.ok) throw await fromHttpErrorResponse(res);
  const oid = res.headers.get("x-githost-oid");
  if (oid === null) return res.json<CodeFailed | Refused>();
  const size = res.headers.get("x-githost-size");
  return {
    ok: true,
    status: res.status,
    type: res.headers.get("Content-Type") ?? "application/octet-stream",
    // An archive asked with `head` has its size and no body.
    body: "head" in req.params && req.params.head === true ? null : res.body,
    oid,
    size: size === null ? null : Number(size),
    ref: res.headers.get("x-githost-ref"),
  };
}

const codeClient: CodeClient = { read, stream };

export { codeClient, read, stream };
