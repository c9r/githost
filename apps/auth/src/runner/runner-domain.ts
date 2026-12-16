// The runner aspect's routes (backend-routing), at an owner's object: its runners, a runner's
// credential to its seal, and the pick for an agent's session.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as Credential from "../credential/credential.ts";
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

/** POST /runner/verify: the bearer, a runner's credential, to its seal. */
async function postVerify(access: Account.ContextAccess): Promise<Response> {
  if (access.caller.kind !== "raw")
    throw new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });
  return AccountOps.json(
    await RunnerOps.verifyRunner(access, access.caller.credential, Date.now()),
  );
}

/** POST /runner/container: the engine's claim for an agent's container, to its runner's seal. */
async function postContainer(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await RunnerOps.verifyContainer(access, Date.now()));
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
  deleteRunner,
  getRunner,
  getRunners,
  postContainer,
  postPick,
  postRunners,
  postVerify,
  putCapacity,
};
