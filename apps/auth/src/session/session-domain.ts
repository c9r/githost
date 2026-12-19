// The session aspect's routes (backend-routing): at an agent's own object its sessions, their goal,
// role and wake, its runner's token, and what the queue consumers tell it; at an owner's, an agent's
// compact state as told.
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as SessionOps from "./session-ops.ts";

/** GET /machine/:op, PUT /machine/file: a person in the agent's machine, its answer as it comes. */
async function machine(
  access: Account.ContextAccess,
  op: string,
  request: Request,
): Promise<Response> {
  return await SessionOps.openMachine(access, op, request, Date.now());
}

/** GET /codespace/relay: `gh codespace ssh`'s tunnel into its codespace, on a `connect` tunnel token. */
async function codespaceRelay(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  return await SessionOps.openTunnel(access, request, Date.now());
}

/** POST /machine/wake: its machine up for a visit, the agent left asleep. */
async function postMachineWake(
  access: Account.ContextAccess,
): Promise<Response> {
  await SessionOps.wakeMachine(access);
  return new Response(null, { status: 202 });
}

/** GET /codespace: the agent's machine as GitHub's codespace shows it, for one who may open it. */
async function getCodespace(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    await SessionOps.codespaceOf(
      access,
      url.searchParams.get("internal") === "1",
    ),
  );
}

/** POST /codespace/tunnel {token}: a `ports` tunnel token's tunnel, for api's management routes. */
async function postCodespaceTunnel(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body: unknown = await request.json().catch(() => null);
  const token: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "token")
      : undefined;
  if (typeof token !== "string" || token.length > 1024)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "token: a tunnel token",
    });
  return AccountOps.json(await SessionOps.tunnelOf(access, token));
}

/** POST /codespace/start: its machine woken, the agent left asleep; then its codespace. */
async function postCodespaceStart(
  access: Account.ContextAccess,
): Promise<Response> {
  return AccountOps.json(await SessionOps.startCodespace(access));
}

/** POST /codespace/stop: an asleep agent's machine asked down (409 while its agent works). */
async function postCodespaceStop(
  access: Account.ContextAccess,
): Promise<Response> {
  return AccountOps.json(await SessionOps.stopCodespace(access));
}

/** POST /session: start the agent's session (or renew it). */
async function postSession(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseStartBody(await AccountOps.readJson(request));
  const started = await SessionOps.startSession(access, body, Date.now());
  // Recorded and still being prepared from its queue: 202. The same start asked again: 200.
  return AccountOps.json(started, started.again ? 200 : 202);
}

/** DELETE /session: end the agent's session, and only that: the agent isn't suspended. */
async function deleteSession(access: Account.ContextAccess): Promise<Response> {
  await SessionOps.endSession(access, Date.now());
  return new Response(null, { status: 204 });
}

/** PUT /stop: suspend the agent, with a session or without one, saying why or not. */
async function putStop(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { why } = SessionOps.parseStopBody(
    request.body === null ? null : await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await SessionOps.stopAgent(access, {
      now: Date.now(),
      why,
    }),
  );
}

/** DELETE /stop: lift its suspension, starting no session. */
async function deleteStop(access: Account.ContextAccess): Promise<Response> {
  await SessionOps.liftStop(access, Date.now());
  return new Response(null, { status: 204 });
}

/** PUT /session/goal. */
async function putGoal(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseGoalBody(await AccountOps.readJson(request));
  return AccountOps.json(await SessionOps.setGoal(access, body, Date.now()));
}

/** PUT /session/model. */
async function putModel(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseModelBody(await AccountOps.readJson(request));
  return AccountOps.json(await SessionOps.setModel(access, body, Date.now()));
}

/** GET /session/model. */
async function getModel(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await SessionOps.chosen(access));
}

/** GET /session/runs-on. */
function getRunsOn(access: Account.ContextAccess): Response {
  return AccountOps.json(SessionOps.runsOn(access));
}

/** PUT /session/role. */
async function putRole(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseRoleBody(await AccountOps.readJson(request));
  const set = await SessionOps.setRole(access, body, Date.now());
  // Its guide still to be read from the queue: 202.
  return AccountOps.json(set, set.pending.length > 0 ? 202 : 200);
}

/** POST /session/wake. */
async function postWake(access: Account.ContextAccess): Promise<Response> {
  await SessionOps.wakeSession(access, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/undo. */
async function postUndo(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseUndoBody(await AccountOps.readJson(request));
  SessionOps.undoStart(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** GET /session. */
async function getSession(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await SessionOps.getSession(access));
}

/** GET /session/reach. */
async function getReach(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await SessionOps.reachOf(access));
}

/** GET /session/list?before=&limit=. */
async function getList(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    await SessionOps.listSessions(access, url.searchParams),
  );
}

/** GET /session/:id. */
async function getById(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  return AccountOps.json(await SessionOps.sessionById(access, id));
}

/** GET /session/token?session=. */
async function getToken(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  const session = url.searchParams.get("session");
  if (session === null || session === "" || session.length > 128)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "session: a session's id",
    });
  return AccountOps.json(
    await SessionOps.sessionToken(access, session, Date.now()),
  );
}

/** GET /session/ends. */
async function getEnds(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await SessionOps.endsOf(access));
}

/** GET /session/start-of. */
function getStartOf(access: Account.ContextAccess): Response {
  return AccountOps.json(SessionOps.startOf(access));
}

/** POST /session/moved: the githost-session-moved message, as its consumer passes it on. */
async function postMoved(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isSessionMovedMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A session/moved message",
    });
  await SessionOps.sessionMoved(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/disk: a runner/disk message, as the githost-session-moved consumer passes it on. */
async function postDisk(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isRunnerDiskMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/disk message",
    });
  await SessionOps.runnerDisk(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/codespace: a runner/machine message, as the githost-session-moved consumer passes it on. */
async function postMachineState(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isRunnerMachineMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/machine message",
    });
  SessionOps.runnerMachine(access, body);
  return new Response(null, { status: 204 });
}

/** POST /remove: remove a folder from the agent's home, answered as {job}; how it went comes later. */
async function postRemove(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { path } = SessionOps.parseRemoveBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await SessionOps.removeFolder(access, path, Date.now()),
    202,
  );
}

/** POST /session/removed: a runner/removed message, as the githost-session-moved consumer passes it on. */
async function postRemoved(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isRunnerRemovedMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/removed message",
    });
  await SessionOps.runnerRemoved(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/mod: a mod's start, answered as {key, session, why}. */
async function postMod(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isModStartMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A mod-start message",
    });
  return Response.json(await SessionOps.startByMod(access, body, Date.now()));
}

/** POST /session/wake-check. */
async function postWakeCheck(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseWakeCheckBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(await SessionOps.wakeCheck(access, body, Date.now()));
}

/** POST /session/covered. */
async function postCovered(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await SessionOps.covered(access));
}

/** POST /session/heard. */
async function postHeard(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseHeardBody(await AccountOps.readJson(request));
  SessionOps.sessionHeard(access, body);
  return new Response(null, { status: 204 });
}

/** PUT /session/listed, at the owner. */
async function putListed(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseListedBody(await AccountOps.readJson(request));
  SessionOps.putListed(access, body, Date.now());
  return new Response(null, { status: 204 });
}

export {
  codespaceRelay,
  getById,
  deleteSession,
  deleteStop,
  machine,
  postMachineWake,
  getCodespace,
  postCodespaceTunnel,
  postCodespaceStart,
  postCodespaceStop,
  getList,
  getReach,
  getSession,
  getEnds,
  getModel,
  getRunsOn,
  getStartOf,
  putModel,
  getToken,
  postCovered,
  postHeard,
  postMod,
  postDisk,
  postMachineState,
  postRemove,
  postRemoved,
  postMoved,
  postSession,
  postUndo,
  postWake,
  postWakeCheck,
  putGoal,
  putListed,
  putRole,
  putStop,
};
