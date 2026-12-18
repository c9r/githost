// The runner aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import * as Client from "../client.ts";
import { segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Runner from "./runner.ts";

/** `POST /runners`: register a runner; its credential is shown once. */
async function registerRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Runner.CreateBody,
): Promise<Runner.Created> {
  const response = await Client.callAccount(access, ref, "POST", "/runners", {
    json: body,
  });
  return response.json<Runner.Created>();
}

/** `GET /runners`: the account's runners. */
async function listRunners(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Runner.List> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/runners",
    null,
  );
  return response.json<Runner.List>();
}

/** `GET /runners/:id`: one runner. */
async function getRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<Runner.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/runners/" + segment(id),
    null,
  );
  return response.json<Runner.View>();
}

/** `PUT /runners/:id/capacity`: size a runner. */
async function setRunnerCapacity(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  body: Runner.Capacity,
): Promise<Runner.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/runners/" + segment(id) + "/capacity",
    { json: body },
  );
  return response.json<Runner.View>();
}

/** `DELETE /runners/:id`: remove a runner. */
async function removeRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/runners/" + segment(id),
    null,
  );
}

/** `GET /runners/:id/allowed`: who may start agents on a computer. */
async function listAllowed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<Runner.AllowedList> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/runners/" + segment(id) + "/allowed",
    null,
  );
  return response.json<Runner.AllowedList>();
}

/** `PUT` or `DELETE /runners/:id/allowed/:accountId`: add to a computer's list, or take off it. */
async function changeAllowed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  allowedId: number,
  change: "added" | "removed",
): Promise<Runner.AllowedList> {
  const response = await Client.callAccount(
    access,
    ref,
    change === "added" ? "PUT" : "DELETE",
    "/runners/" + segment(id) + "/allowed/" + String(allowedId),
    null,
  );
  return response.json<Runner.AllowedList>();
}

/** `POST /runner/verify`: a runner credential (`access.token`) to runner claims. */
async function verifyRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Runner.Verified> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/runner/verify",
    null,
  );
  return response.json<Runner.Verified>();
}

/** `POST /runner/container`: the engine's claim for a container (`access.token`) to runner claims. */
async function verifyContainer(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Runner.Verified> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/runner/container",
    null,
  );
  return response.json<Runner.Verified>();
}

/** `POST /runner/start-secrets`: what the engine's container (`access.token`) start gets codespace secrets by. */
async function startSecrets(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Runner.StartSecrets> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/runner/start-secrets",
    null,
  );
  return response.json<Runner.StartSecrets>();
}

/** `POST /runners/pick`: choose a runner for an agent's session (auth `session`). */
async function pickRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Runner.PickBody,
): Promise<Runner.Pick> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/runners/pick",
    { json: body },
  );
  return response.json<Runner.Pick>();
}

/** `PUT /runners/runs-on/:agentId`: choose where an owned agent runs (null: the default). */
async function setRunsOn(
  access: Client.AccountAccess,
  ref: Account.Ref,
  agentId: number,
  runsOn: Runner.RunsOn | null,
): Promise<Runner.RunsOn | { readonly runner: null }> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/runners/runs-on/" + segment(String(agentId)),
    { json: runsOn ?? { runner: null } },
  );
  return response.json<Runner.RunsOn | { readonly runner: null }>();
}

export {
  setRunsOn,
  changeAllowed,
  listAllowed,
  registerRunner,
  listRunners,
  getRunner,
  setRunnerCapacity,
  removeRunner,
  verifyRunner,
  verifyContainer,
  startSecrets,
  pickRunner,
};
