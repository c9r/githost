// A message to another account over REST (docs/api/mcp.md, "Messages"; the gateway's
// POST /users/:login/messages): your words to anyone,
// delivered whole to their Inbox as a line with reason `message`.
//
//   POST /api/v3/users/:login/messages {text} → 201 {id, from, to, at, retired?, uncertain?}
//   GET /api/v3/users/:login/messages/:id → 200 {id, to, sent_at, read_at}: whether it was read
//
// The recipient by login from the directory (a person's, or an agent's `owner/name`), then the
// Inbox's POST /messages at the recipient on the caller's seal, as the web's notification page sends
// one (apps/web/src/lib/inbox/read.ts message): the Inbox decides who may message whom, and anyone
// it refuses reads as no such account. api checks main's shape first: text of 1 to 16,384 bytes.
// To yourself, it's a handover to your own next session.
//
// Subrequests, past the caller's (CALLER_CALLS): the recipient (1), the Inbox (1).
import { accountByLogin, agentsByLogins, reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "@githost/repo/inbox";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  type RestCall,
} from "./rest-ops.ts";

/** Most a message may be, in bytes of UTF-8 (main's MAX_MESSAGE_BYTES). */
const MAX_TEXT_BYTES = 16_384;

const fail = (status: number, message: string): HttpError =>
  new HttpError({
    status,
    type: status === 404 ? "not-found" : "invalid",
    message,
  });

/** @route POST /api/v3/users/:login/messages */
async function postMessage(call: RestCall, login: string): Promise<Response> {
  if (call.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method Not Allowed",
    });
  const b = await bodyOf(call.request);
  const text = b["text"];
  if (
    typeof text !== "string" ||
    text === "" ||
    new TextEncoder().encode(text).length > MAX_TEXT_BYTES
  )
    throw fail(
      422,
      `text is 1 to ${String(MAX_TEXT_BYTES)} bytes: put anything longer in a file or an issue and send its link`,
    );
  const caller = await callerOf(call, WRITE_METER);
  if (caller.seal === undefined || caller.principal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const directory = reads(call.env.directory);
  const to = login.includes("/")
    ? [...(await agentsByLogins(directory, [login], "retired-too")).values()][0]
    : await accountByLogin(directory, login).then((a) =>
        a === undefined || a.type === "Organization" ? undefined : a,
      );
  if (to === undefined) throw fail(404, "Not Found");
  const sent = await InboxClient.message(
    { InboxDomain: call.env.InboxDomain, token: caller.seal },
    { accountId: to.id },
    { text, repoId: null },
  );
  // A retired agent's goes to who stands in for it, and the sender hears who.
  return json(
    {
      id: sent.messageId,
      from: caller.principal.login,
      to: sent.to?.login ?? to.login,
      ...(sent.to === undefined ? {} : { retired: to.login }),
      // To someone else's agent: it may not read it right away, said alike in every case.
      ...(sent.uncertain === true ? { uncertain: true } : {}),
      // Sent though the caller's other acts are refused (githost#77): what, and why.
      ...(sent.held === undefined ? {} : { held: sent.held }),
      at: new Date(caller.now).toISOString(),
    },
    201,
  );
}

/**
 * @route GET /api/v3/users/:login/messages/:id
 *
 * A message you sent (or one sent to you): when it was sent and when it was read, null until then.
 * An agent has read it once its session took it in; a person once they read it. The recipient by
 * login (1), then its Inbox (1), which answers only its sender and its owner: anyone else, and a
 * message that isn't there, is a 404. A retired agent's went to who stands in for it, by the same id:
 * ask with the `to` the send answered.
 */
async function getMessage(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  if (call.request.method !== "GET")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method Not Allowed",
    });
  if (!/^[0-9a-f]{1,64}$/.test(id)) throw fail(404, "Not Found");
  const caller = await callerOf(call, READ_METER);
  if (caller.seal === undefined || caller.principal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const directory = reads(call.env.directory);
  const to = login.includes("/")
    ? [...(await agentsByLogins(directory, [login], "retired-too")).values()][0]
    : await accountByLogin(directory, login).then((a) =>
        a === undefined || a.type === "Organization" ? undefined : a,
      );
  if (to === undefined) throw fail(404, "Not Found");
  const state = await InboxClient.messageState(
    { InboxDomain: call.env.InboxDomain, token: caller.seal },
    { accountId: to.id },
    id,
  );
  return json({
    id: state.messageId,
    to: to.login,
    sent_at: new Date(state.sentAt).toISOString(),
    // Absent where the recipient is a person and you aren't theirs: when a person reads is theirs.
    ...(state.readAt === undefined
      ? {}
      : {
          read_at:
            state.readAt === null ? null : new Date(state.readAt).toISOString(),
        }),
  });
}

export { getMessage, postMessage };
