// The pack aspect's typed client, for git over RepoService (packs.ts's PacksClient; backend-client).
// One function per route, each one subrequest. A refusal (packs.ts's Refused) is an answer, not an
// error: refs returns it, and fetch and receive answer it as their stream's one line, whatever
// status repo sent it with, so git renders every refusal one way. Anything else not ok throws
// HttpError. fetch and receive send a framed body: a 4-byte big-endian length, the JSON head, then
// the client's bytes, streamed through untouched.

import type { Response } from "@cloudflare/workers-types";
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
const REFUSALS = ["auth", "not-found", "forbidden", "grant-stale"] as const;

function isRefused(value: unknown): value is Refused {
  return (
    typeof value === "object" &&
    value !== null &&
    "refused" in value &&
    REFUSALS.some((r) => r === value.refused) &&
    "message" in value &&
    typeof value.message === "string"
  );
}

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
  const refusal = await refusalOf(response);
  if (refusal !== null) return refusal;
  if (response.ok) return response.json<RefsResult>();
  throw await fromHttpErrorResponse(response);
}

/** `POST /git/fetch`: the whole fetch, its NDJSON head lines then the pack, as they come. */
function fetch(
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

async function framed(
  access: GitAccess,
  path: string,
  head: FetchHead | ReceiveHead,
  rest: ReadableStream<Uint8Array> | null,
): Promise<ReadableStream<Uint8Array>> {
  const response = await fetchDomainStream(access.RepoService, ORIGIN + path, {
    method: "POST",
    headers: {
      ...formatAuthorization(access.claim),
      "Content-Type": "application/octet-stream",
    },
    body: frame(head, rest),
  });
  if (response.ok && response.body !== null) return response.body;
  if (!response.ok) {
    const refusal = await refusalOf(response);
    if (refusal !== null) return lines(refusal);
  }
  throw await fromHttpErrorResponse(response);
}

/** The refusal a not-ok answer carries, or null when it's an error. */
async function refusalOf(response: Response): Promise<Refused | null> {
  try {
    const body: unknown = await response.clone().json();
    return isRefused(body) ? body : null;
  } catch {
    return null;
  }
}

const encoder = new TextEncoder();

/** The framed body: the head's length (4 bytes, big-endian), the head, then `rest` as it comes. */
function frame(
  head: FetchHead | ReceiveHead,
  rest: ReadableStream<Uint8Array> | null,
): ReadableStream<Uint8Array> {
  const json = encoder.encode(JSON.stringify(head));
  const prefix = new Uint8Array(4 + json.byteLength);
  new DataView(prefix.buffer).setUint32(0, json.byteLength);
  prefix.set(json, 4);
  const reader = rest?.getReader();
  let sentHead = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentHead) {
        sentHead = true;
        controller.enqueue(prefix);
        return;
      }
      if (reader === undefined) return controller.close();
      const next = await reader.read();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel(reason) {
      await reader?.cancel(reason);
    },
  });
}

/** A stream of one NDJSON line. */
function lines(value: Refused): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(JSON.stringify(value) + "\n"));
      controller.close();
    },
  });
}

const packsClient: PacksClient = { refs, fetch, receive };

export { fetch, frame, packsClient, receive, refs };
