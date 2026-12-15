// The pack aspect's typed client, for git over RepoService (packs.ts's PacksClient; backend-client).
// One function per route, each one subrequest. A refusal (packs.ts's Refused) is an answer, not an
// error, so repo sends it 200: refs' whole body, or the first NDJSON line of fetch's and receive's
// streams. Anything not 2xx throws HttpError. fetch and receive send a framed body: a 4-byte
// big-endian length, the JSON head, then the client's bytes, piped natively (no JS per chunk).

import { fetchDomainStream } from "@githost/lib/domain-fetch-stream";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type {
  FetchHead,
  GitAccess,
  PacksClient,
  ReceiveHead,
  Refused,
  RefsRequest,
  RefsResult,
} from "./packs.ts";

const ORIGIN = "https://repo.local";

/** `POST /git/refs`: the advertisement's refs, HEAD and repo's capabilities, or a refusal. */
async function refs(
  access: GitAccess,
  req: RefsRequest,
): Promise<RefsResult | Refused> {
  const response = await fetchDomainStream(
    access.RepoService,
    ORIGIN + "/git/refs",
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.claim),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response.json<RefsResult | Refused>();
}

/** `POST /git/fetch`: the whole fetch, its NDJSON head lines then the pack, as they come. */
function fetchPack(
  access: GitAccess,
  head: FetchHead,
  request: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array>> {
  return framed(access, "/git/fetch", head, request);
}

/** `POST /git/receive`: a push's commands and pack; NDJSON ReceiveLines, as they come. */
function receive(
  access: GitAccess,
  head: ReceiveHead,
  pack: ReadableStream<Uint8Array> | null,
): Promise<ReadableStream<Uint8Array>> {
  return framed(access, "/git/receive", head, pack);
}

/**
 * The call with a framed body. When the fetch fails because the client's own stream failed (a push
 * aborted mid-pack), that failure is what's thrown. Once repo answers, the pipe's fate is repo's: a
 * refusal leaves the rest unread, and the runtime cancels it with the subrequest.
 */
async function framed(
  access: GitAccess,
  path: string,
  head: FetchHead | ReceiveHead,
  rest: ReadableStream<Uint8Array> | null,
): Promise<ReadableStream<Uint8Array>> {
  const { body, piped } = frame(head, rest);
  const pipeFailure = piped.then(
    () => undefined,
    (e: unknown) => ({ e }),
  );
  let response;
  try {
    response = await fetchDomainStream(access.RepoService, ORIGIN + path, {
      method: "POST",
      headers: {
        ...formatAuthorization(access.claim),
        "Content-Type": "application/octet-stream",
      },
      body,
    });
  } catch (error) {
    const failed = await Promise.race([
      pipeFailure,
      Promise.resolve(undefined),
    ]);
    throw failed === undefined ? error : failed.e;
  }
  if (!response.ok) throw await fromHttpErrorResponse(response);
  if (response.body === null)
    throw new Error("RepoService answered " + path + " with no body");
  return response.body;
}

const encoder = new TextEncoder();

/**
 * The framed body: the head's length (4 bytes, big-endian), the head, then `rest` piped natively.
 * `piped` settles when `rest` has gone through, or rejects with why it couldn't.
 */
function frame(
  head: FetchHead | ReceiveHead,
  rest: ReadableStream<Uint8Array> | null,
): { body: ReadableStream<Uint8Array>; piped: Promise<void> } {
  const json = encoder.encode(JSON.stringify(head));
  const prefix = new Uint8Array(4 + json.byteLength);
  new DataView(prefix.buffer).setUint32(0, json.byteLength);
  prefix.set(json, 4);
  const { readable, writable } = new IdentityTransformStream();
  const piped = (async () => {
    const writer = writable.getWriter();
    await writer.write(prefix);
    writer.releaseLock();
    if (rest === null) await writable.close();
    else await rest.pipeTo(writable);
  })();
  return { body: readable, piped };
}

const packsClient: PacksClient = { refs, fetch: fetchPack, receive };

export { fetchPack as fetch, frame, packsClient, receive, refs };
