// The transcript aspect's routes (backend-routing): at an agent's own object, a session's
// transcript, read by those who may read its sessions and appended by the runner that holds it.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as Transcript from "./transcript.ts";
import * as TranscriptOps from "./transcript-ops.ts";

const tooBig = (): HttpError =>
  new HttpError({
    status: 413,
    type: "too-big",
    message: "An append is at most " + String(Transcript.MAX_PIECE) + " bytes",
  });

/** GET /transcripts/:session?from=. */
async function getTranscript(
  access: Account.ContextAccess,
  session: string,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    await TranscriptOps.readTranscript(access, session, url.searchParams),
  );
}

/**
 * GET /transcripts/:session/whole: the whole transcript, streamed from its one R2 object (1), with
 * where its bytes start and end and whether the session closed; 202 with how far it's assembled
 * while it isn't yet (program#390).
 */
async function getWhole(
  access: Account.ContextAccess,
  session: string,
  url: URL,
): Promise<Response> {
  const key = url.searchParams.get("key");
  const state = await TranscriptOps.askWhole(
    access,
    session,
    Date.now(),
    key === null || key === "" ? undefined : key,
  );
  if (!state.ready) return AccountOps.json(state, 202);
  const headers = new Headers({
    "content-type": "application/x-ndjson",
    "x-githost-transcript-from": String(state.from),
    "x-githost-transcript-to": String(state.to),
    "x-githost-transcript-complete": String(state.final),
  });
  if (state.objectKey === null) {
    headers.set("content-length", "0");
    return new Response(null, { headers });
  }
  const object = await access.context.env.transcripts.get(state.objectKey);
  if (object === null)
    throw new HttpError({
      status: 410,
      type: "gone",
      message: "The whole transcript was let go; ask again to assemble it",
    });
  headers.set("content-length", String(object.size));
  return new Response(object.body, { headers });
}

/** POST /transcripts/:session/whole/link. */
async function postWholeLink(
  access: Account.ContextAccess,
  session: string,
): Promise<Response> {
  return AccountOps.json(
    await TranscriptOps.linkWhole(access, session, Date.now()),
    201,
  );
}

/** PUT /transcripts/:session. */
async function putTranscript(
  access: Account.ContextAccess,
  session: string,
  request: Request,
): Promise<Response> {
  const body = TranscriptOps.parseCheckBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await TranscriptOps.checkTranscript(access, session, body, Date.now()),
  );
}

/**
 * A body of at most `max` bytes, read from its stream: a Content-Length past `max` is refused before
 * anything is read, and the stream is cancelled as soon as it passes `max`, whatever the header
 * said (or with none), so no more than `max` and one chunk is ever held.
 */
async function readCapped(request: Request, max: number): Promise<ArrayBuffer> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && Number(declared) > max) throw tooBig();
  if (request.body === null) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    const value: unknown = read.value;
    if (!(value instanceof Uint8Array))
      throw new HttpError({
        status: 422,
        type: "invalid",
        message: "An append's body is bytes",
      });
    length += value.byteLength;
    if (length > max) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes.buffer;
}

/** POST /transcripts/:session?start=&final=: the part's bytes, at most MAX_PIECE. */
async function postTranscript(
  access: Account.ContextAccess,
  session: string,
  url: URL,
  request: Request,
): Promise<Response> {
  const bytes = await readCapped(request, Transcript.MAX_PIECE);
  return AccountOps.json(
    await TranscriptOps.appendTranscript(
      access,
      session,
      url.searchParams,
      bytes,
      Date.now(),
    ),
  );
}

export {
  getTranscript,
  getWhole,
  postTranscript,
  postWholeLink,
  putTranscript,
  readCapped,
};
