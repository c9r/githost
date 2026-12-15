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

/** PUT /transcripts/:session. */
async function putTranscript(
  access: Account.ContextAccess,
  session: string,
  request: Request,
): Promise<Response> {
  const body = TranscriptOps.parseCheckBody(await AccountOps.readJson(request));
  return AccountOps.json(
    TranscriptOps.checkTranscript(access, session, body, Date.now()),
  );
}

/** POST /transcripts/:session?start=&final=: the part's bytes, at most MAX_PIECE. */
async function postTranscript(
  access: Account.ContextAccess,
  session: string,
  url: URL,
  request: Request,
): Promise<Response> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > Transcript.MAX_PIECE) throw tooBig();
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > Transcript.MAX_PIECE) throw tooBig();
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

export { getTranscript, postTranscript, putTranscript };
