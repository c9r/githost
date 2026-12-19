// The machine aspect's typed client (backend-client): one function per route in routes.ts, each one
// subrequest. The caller passes the credential the route accepts as `access.token`.
import * as Client from "../client.ts";
import { segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Machine from "./machine.ts";

/** `POST /session/machine`: the agent itself, as a session starts on a machine (githost's plugin). */
async function beginOnMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Machine.BeginBody,
): Promise<Machine.Begun> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/machine",
    {
      json: body,
    },
  );
  return response.json<Machine.Begun>();
}

/** `POST /session/machine/end`: the agent itself, as its session on a machine ends or goes away. */
async function endOnMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Machine.EndBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/machine/end", {
    json: body,
  });
}

/** `POST /machines/ask`, at the person's object: one of their agents connected from a machine. */
async function askMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Machine.AskBody,
): Promise<Machine.Asked> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/machines/ask",
    {
      json: body,
    },
  );
  return response.json<Machine.Asked>();
}

/** `GET /machines`: the person's machines, those waiting for their answer first. */
async function listMachines(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Machine.List> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/machines",
    null,
  );
  return response.json<Machine.List>();
}

/** `PUT /machines/:id`: the person's answer for a machine's transcripts. */
async function answerMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  machineId: string,
  body: Machine.AnswerBody,
): Promise<Machine.Val> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/machines/" + segment(machineId),
    { json: body },
  );
  return response.json<Machine.Val>();
}

export {
  answerMachine,
  askMachine,
  beginOnMachine,
  endOnMachine,
  listMachines,
};
