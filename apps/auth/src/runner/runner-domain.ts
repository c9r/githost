// The runner aspect's routes (backend-routing), at an owner's object: its runners, a runner's
// credential to its seal, and the pick for an agent's session.
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as Credential from "../credential/credential.ts";
import * as StartSecretsOps from "./start-secrets-ops.ts";
import * as RunnerOps from "./runner-ops.ts";

/** POST /runners: register a runner; its credential is answered once. */
async function postRunners(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = RunnerOps.parseCreateBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await RunnerOps.registerRunner(access, body, Date.now()),
    201,
  );
}

/** GET /runners: the account's runners. */
async function getRunners(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await RunnerOps.listRunners(access));
}

/** GET /runners/:id: one runner. */
async function getRunner(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  return AccountOps.json(await RunnerOps.getRunner(access, id));
}

/** PUT /runners/:id/capacity: size a runner. */
async function putCapacity(
  access: Account.ContextAccess,
  id: string,
  request: Request,
): Promise<Response> {
  const body = RunnerOps.parseCapacityBody(await AccountOps.readJson(request));
  return AccountOps.json(await RunnerOps.setRunnerCapacity(access, id, body));
}

/** DELETE /runners/:id: remove a runner. */
async function deleteRunner(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  await RunnerOps.removeRunner(access, id, Date.now());
  return new Response(null, { status: 204 });
}

/** GET /runners/:id/allowed: who may start agents on a computer. */
async function getAllowed(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  return AccountOps.json(await RunnerOps.listAllowed(access, id));
}

/** PUT or DELETE /runners/:id/allowed/:accountId: add to a computer's list, or take off it. */
async function changeAllowed(
  access: Account.ContextAccess,
  id: string,
  accountId: string,
  change: "added" | "removed",
): Promise<Response> {
  const allowedId = Number(accountId);
  if (!/^[1-9]\d{0,15}$/.test(accountId) || !AccountOps.isId(allowedId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return AccountOps.json(
    await RunnerOps.changeAllowed(access, id, allowedId, change, Date.now()),
  );
}

/** POST /runner/verify: the bearer, a runner's credential, to its seal. */
async function postVerify(access: Account.ContextAccess): Promise<Response> {
  if (access.caller.kind !== "raw")
    throw new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });
  return AccountOps.json(
    await RunnerOps.verifyRunner(access, access.caller.credential, Date.now()),
  );
}

/** POST /runner/link: a runner/link message, as the githost-session-moved consumer passes it on. */
async function postLink(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (
    !Inbound.isRunnerLinkMessage(body) ||
    body.ownerId !== access.context.entity.accountId
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/link message for this account",
    });
  RunnerOps.linkRunner(access, body);
  return new Response(null, { status: 204 });
}

/** POST /runner/container: the engine's claim for an agent's container, to its runner's seal. */
async function postContainer(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await RunnerOps.verifyContainer(access, Date.now()));
}

/** POST /runner/start-secrets: what the engine's container's start gets codespace secrets by. */
async function postStartSecrets(
  access: Account.ContextAccess,
): Promise<Response> {
  return AccountOps.json(await StartSecretsOps.startSecrets(access));
}

/** POST /runners/pick: the runner an owned agent's session goes to. */
async function postPick(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = RunnerOps.parsePickBody(await AccountOps.readJson(request));
  return AccountOps.json(RunnerOps.pickRunner(access, body, Date.now()));
}

export {
  changeAllowed,
  getAllowed,
  deleteRunner,
  getRunner,
  getRunners,
  postContainer,
  postLink,
  postStartSecrets,
  postPick,
  postRunners,
  postVerify,
  putCapacity,
};
