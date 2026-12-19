// The session aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import type { ModelChoice } from "@githost/lib/agent-model";
import type * as Inbound from "@githost/lib/inbound";
import * as Client from "../client.ts";
import { query, segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import { objectName as accountObjectName } from "../account/account.ts";
import type * as Session from "./session.ts";

/** `POST /session`: start the agent's session. */
async function startSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.StartBody,
): Promise<Session.Started> {
  const response = await Client.callAccount(access, ref, "POST", "/session", {
    json: body,
  });
  return response.json<Session.Started>();
}

/** `DELETE /session`: stop it; answers once its home Tenant has the new grant version. */
async function stopSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "DELETE", "/session", null);
}

/** `PUT /stop`: stop the agent, with a session or without; answers once its home Tenant has it. */
async function stopAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly why: string | null },
): Promise<Session.Stopped> {
  const response = await Client.callAccount(access, ref, "PUT", "/stop", {
    json: body,
  });
  return response.json<Session.Stopped>();
}

/** `DELETE /stop`: lift its stop, starting no session; answers once its home Tenant has it. */
async function liftStop(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "DELETE", "/stop", null);
}

/** `PUT /session/goal`: set or clear its goal. */
async function setSessionGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.GoalBody,
): Promise<Session.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/session/goal",
    { json: body },
  );
  return response.json<Session.View>();
}

/** `PUT /session/role`: set or clear its guide. */
async function setSessionRole(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.RoleBody,
): Promise<Session.Started> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/session/role",
    { json: body },
  );
  return response.json<Session.Started>();
}

/** `POST /session/wake`: wake its asleep session now. */
async function wakeSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/wake", null);
}

/** `POST /session/undo`: undo a start whose enqueue failed (auth `session`). */
async function undoSessionStart(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.UndoBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/undo", {
    json: body,
  });
}

/** `GET /session`: the agent's current session. */
async function getSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Session.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session",
    null,
  );
  return response.json<Session.View>();
}

/** `GET /session/reach`: the agent as a comment box sees it (a front, `reach`, on the viewer's seal). */
async function getReach(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Session.Reach> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/reach",
    null,
  );
  return response.json<Session.Reach>();
}

/** `GET /session/list`: a page of the agent's sessions, newest first. */
async function listSessions(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly before: number | null; readonly limit: number | null },
): Promise<Session.List> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/list" + query(q),
    null,
  );
  return response.json<Session.List>();
}

/** `GET /session/:id`: one of the agent's sessions, with its usage and what renewed it. */
async function getSessionById(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<Session.Detail> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/" + encodeURIComponent(id),
    null,
  );
  return response.json<Session.Detail>();
}

/** `GET /session/token`: the live session's token, for its runner. */
async function getSessionToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly session: string },
): Promise<Session.Token> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/token" + query(q),
    null,
  );
  return response.json<Session.Token>();
}

/** `GET /session/ends`: since when the agent shouldn't be running, for its owner's runner. */
async function getEnds(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Session.Ends> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/ends",
    null,
  );
  return response.json<Session.Ends>();
}

/** `PUT /session/model`: choose the model and effort its next session starts on. */
async function setSessionModel(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.ModelBody,
): Promise<ModelChoice> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/session/model",
    { json: body },
  );
  return response.json<ModelChoice>();
}

/** `GET /session/model`: what's chosen for the agent's next session, null where nobody chose. */
async function getSessionModel(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<ModelChoice> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/model",
    null,
  );
  return response.json<ModelChoice>();
}

/** `GET /session/runs-on`: what the agent runs on, null where githost doesn't know, for one it made (auth `session`). */
async function getRunsOn(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<ModelChoice> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/runs-on",
    null,
  );
  return response.json<ModelChoice>();
}

/** `GET /session/start-of`: what an agent's container start's codespace secrets are chosen by (auth `start-secrets`). */
async function getStartOf(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Session.StartOf> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/start-of",
    null,
  );
  return response.json<Session.StartOf>();
}

/** `POST /session/moved`: a runner moved the session (auth `runner-queue/moved`). */
async function sessionMoved(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.MovedBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/moved", {
    json: body,
  });
}

/** `POST /session/disk`: the agent's container's disk dropped past a mark (auth `runner-queue/moved`). */
async function runnerDisk(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerDiskMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/disk", {
    json: body,
  });
}

/** `POST /session/codespace`: the agent's machine changed state (auth `runner-queue/moved`). */
async function runnerMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerMachineMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/codespace", {
    json: body,
  });
}

/** `POST /session/removed`: a remove job's answer (auth `runner-queue/moved`). */
async function runnerRemoved(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerRemovedMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/removed", {
    json: body,
  });
}

/** `POST /remove`: remove a folder from the agent's home; answered {job}. */
async function removeFolder(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly path: string },
): Promise<{ readonly job: string }> {
  const response = await Client.callAccount(access, ref, "POST", "/remove", {
    json: body,
  });
  return response.json<{ readonly job: string }>();
}

/** `POST /session/mod`: a repository's mod asked to start the agent (auth `mod-start`). */
async function startByMod(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.ModStartMessage,
): Promise<Session.ModStart> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/mod",
    {
      json: body,
    },
  );
  return response.json<Session.ModStart>();
}

/** `POST /session/wake-check`: whether what waits for the agent wakes it (auth `inbox/wake`). */
async function wakeCheck(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.WakeCheckBody,
): Promise<Session.WakeCheck> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/wake-check",
    { json: body },
  );
  return response.json<Session.WakeCheck>();
}

/** `POST /session/covered`: whether a budget covers the agent (auth `inbox/wake`). */
async function covered(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Session.Covered> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/covered",
    { json: {} },
  );
  return response.json<Session.Covered>();
}

/** `POST /session/heard`: the agent took its inbox (auth `inbox/wake`). */
async function sessionHeard(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.HeardBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/heard", {
    json: body,
  });
}

/** `PUT /session/listed`: at the owner, an agent's compact state (auth `session`, for the agent). */
async function putSessionListed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.ListedBody,
): Promise<void> {
  await Client.callAccount(access, ref, "PUT", "/session/listed", {
    json: body,
  });
}

/** `POST /session/retell`: at the agent, its owner asks it to tell its listing row again (auth `retell`). */
async function retell(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/retell", null);
}

/** `POST /session/usage`: the agent reports its turns' usage. */
async function reportUsage(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.UsageBody,
): Promise<Session.UsageRecorded> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/usage",
    { json: body },
  );
  return response.json<Session.UsageRecorded>();
}

/**
 * `POST /usage/claude`: what one call to Claude used, counted at the engine's door, on the engine's
 * claim for the agent's container (`access.token`). `body` goes as it came; the agent's object reads it.
 */
async function claudeUsed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Readonly<Record<string, unknown>>,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/usage/claude", {
    json: body,
  });
}

/** `GET /usage/goals`: the agent's spend by goal, the top `limit` and the rest summed. */
async function getUsageGoals(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly limit: number | null },
): Promise<Session.Goals> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/usage/goals" + query(q),
    null,
  );
  return response.json<Session.Goals>();
}

/** `GET /usage/days`: what the agent used and spent by day. */
async function getUsageDays(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly days: number | null },
): Promise<Session.Days> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/usage/days" + query(q),
    null,
  );
  return response.json<Session.Days>();
}

/** `GET /transcripts/:session`: a page of a session's transcript. */
async function getTranscript(
  access: Client.AccountAccess,
  ref: Account.Ref,
  session: string,
  q: { readonly from: number; readonly limit?: number | undefined },
): Promise<Session.TranscriptPage> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/transcripts/" +
      segment(session) +
      query(
        q.limit === undefined
          ? { from: q.from }
          : { from: q.from, limit: q.limit },
      ),
    null,
  );
  return response.json<Session.TranscriptPage>();
}

/**
 * `DELETE /transcripts/:session`: the session's transcript deleted for good, by a person who
 * answers for it (204; 404 to anyone else).
 */
async function deleteTranscript(
  access: Client.AccountAccess,
  ref: Account.Ref,
  session: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/transcripts/" + segment(session),
    null,
  );
}

/** `PUT /transcripts/:session`: where a transcript part starts (its runner). */
async function checkTranscript(
  access: Client.AccountAccess,
  ref: Account.Ref,
  session: string,
  body: Session.TranscriptCheckBody,
): Promise<Session.TranscriptCheck> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/transcripts/" + segment(session),
    { json: body },
  );
  return response.json<Session.TranscriptCheck>();
}

/**
 * `GET /transcripts/:session/whole`: the session's whole transcript, its body a stream of the one R2
 * object (program#390), or how far it's assembled while it isn't yet.
 */
async function getWholeTranscript(
  access: Client.AccountStreamAccess,
  ref: Account.Ref,
  session: string,
): Promise<
  | {
      readonly ready: true;
      readonly response: WorkersResponse;
    }
  | Extract<Session.TranscriptWholeState, { readonly ready: false }>
> {
  const response = await Client.callAccountStream(
    access,
    ref,
    "/transcripts/" + segment(session) + "/whole",
  );
  if (response.status === 202)
    return await response.json<
      Extract<Session.TranscriptWholeState, { readonly ready: false }>
    >();
  return { ready: true, response };
}

/** `POST /transcripts/:session`: append a transcript part, its bytes the body (its runner). */
async function appendTranscript(
  access: Client.AccountStreamAccess,
  ref: Account.Ref,
  session: string,
  bytes: Uint8Array,
  q: { readonly start: number; readonly final: boolean },
): Promise<Session.TranscriptAppended> {
  const response = await Client.callAccountBytes(
    access,
    ref,
    "POST",
    "/transcripts/" + segment(session) + query(q),
    bytes,
  );
  return response.json<Session.TranscriptAppended>();
}

/**
 * `POST /transcripts/:session` with the part as text (the plugin's, whole JSON lines): the agent
 * itself, for its own session on a machine. `start` counts bytes, as the text's UTF-8 does.
 */
async function appendTranscriptText(
  access: Client.AccountAccess,
  ref: Account.Ref,
  session: string,
  text: string,
  q: { readonly start: number; readonly final: boolean },
): Promise<Session.TranscriptAppended> {
  const response = await Client.callAccountText(
    access,
    ref,
    "POST",
    "/transcripts/" + segment(session) + query(q),
    text,
  );
  return response.json<Session.TranscriptAppended>();
}

/** What a machine call reaches: the Account namespace, with a fetch that takes and gives a WebSocket. */
interface MachineAccess {
  readonly AccountDomain: {
    getByName(name: string): {
      fetch(input: string, init?: RequestInit): Promise<Response>;
    };
  };
  readonly token: string;
}

/**
 * `GET /machine/:op` or `PUT /machine/file` (program#394): a person's call into the agent's machine, its
 * query carried, and the answer returned as it is, a refusal included: a shell's WebSocket (101) and a file's
 * body pass through untouched, and the caller reads a refusal's status. One subrequest.
 */
async function machine(
  access: MachineAccess,
  ref: Account.Ref,
  op: string,
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const headers = new Headers({ authorization: "Bearer " + access.token });
  for (const name of [
    "upgrade",
    "content-type",
    "content-length",
    "content-digest",
    "if-none-match",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const put = request.method === "PUT";
  return await access.AccountDomain.getByName(accountObjectName(ref)).fetch(
    "https://account.local/machine/" + segment(op) + url.search,
    {
      method: put ? "PUT" : "GET",
      headers,
      ...(put ? { body: request.body } : {}),
    },
  );
}

/**
 * `GET /codespace/relay` (program#394): `gh codespace ssh`'s tunnel into the agent's codespace, a WebSocket
 * passed through as it comes. `access.token` is web's claim for no one; `tunnel`, the `connect` tunnel token
 * gh presented, the only credential. One subrequest.
 */
async function codespaceRelay(
  access: MachineAccess,
  ref: Account.Ref,
  tunnel: string,
): Promise<Response> {
  return await access.AccountDomain.getByName(accountObjectName(ref)).fetch(
    "https://account.local/codespace/relay",
    {
      method: "GET",
      headers: {
        authorization: "Bearer " + access.token,
        upgrade: "websocket",
        "x-githost-tunnel": tunnel,
      },
    },
  );
}

/** `POST /machine/wake`: the agent's machine up for a visit, the agent left asleep. One subrequest. */
async function wakeMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/machine/wake", null);
}

/** `GET /codespace`: the agent's machine as GitHub's codespace shows it (program#394). One subrequest. */
async function getCodespace(
  access: Client.AccountAccess,
  ref: Account.Ref,
  internal = false,
): Promise<Session.Codespace> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/codespace" + (internal ? "?internal=1" : ""),
    null,
  );
  return response.json<Session.Codespace>();
}

/** `POST /codespace/tunnel`: whose tunnel a `ports` tunnel token opens, now. One subrequest. */
async function codespaceTunnel(
  access: Client.AccountAccess,
  ref: Account.Ref,
  token: string,
): Promise<{ readonly agentId: number; readonly by: number }> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/codespace/tunnel",
    { json: { token } },
  );
  return response.json<{ readonly agentId: number; readonly by: number }>();
}

/** `POST /codespace/start` or `/stop`: GitHub's start or stop, and the codespace after. One subrequest. */
async function codespaceAct(
  access: Client.AccountAccess,
  ref: Account.Ref,
  act: "start" | "stop",
): Promise<Session.Codespace> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/codespace/" + act,
    null,
  );
  return response.json<Session.Codespace>();
}

export {
  appendTranscriptText,
  getCodespace,
  codespaceTunnel,
  codespaceAct,
  codespaceRelay,
  machine,
  wakeMachine,
  getWholeTranscript,
  getSessionById,
  startSession,
  liftStop,
  stopAgent,
  stopSession,
  setSessionGoal,
  setSessionRole,
  wakeSession,
  undoSessionStart,
  getSession,
  getReach,
  listSessions,
  getSessionToken,
  getEnds,
  getRunsOn,
  getSessionModel,
  getStartOf,
  setSessionModel,
  removeFolder,
  runnerDisk,
  runnerMachine,
  runnerRemoved,
  sessionMoved,
  startByMod,
  wakeCheck,
  covered,
  sessionHeard,
  putSessionListed,
  retell,
  reportUsage,
  claudeUsed,
  getUsageGoals,
  getUsageDays,
  getTranscript,
  checkTranscript,
  deleteTranscript,
  appendTranscript,
};
