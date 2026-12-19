// The machine aspect's routes (backend-routing): an agent's session on a person's own machine, begun
// and ended by the agent itself from githost's plugin, and at the person's object their machines and
// answers for what leaves them.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as MachineOps from "./machine-ops.ts";

/** POST /session/machine. */
async function postBegin(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseBeginBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await SessionOps.beginOnMachine(access, body, Date.now()),
  );
}

/** POST /session/machine/end. */
async function postEnd(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseEndBody(await AccountOps.readJson(request));
  SessionOps.endOnMachine(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /machines/ask. */
async function postAsk(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseAskBody(await AccountOps.readJson(request));
  return AccountOps.json(MachineOps.askMachine(access, body, Date.now()));
}

/** GET /machines. */
function getMachines(access: Account.ContextAccess): Response {
  return AccountOps.json(MachineOps.listMachines(access));
}

/** PUT /machines/:id. */
async function putAnswer(
  access: Account.ContextAccess,
  machineId: string,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseAnswerBody(await AccountOps.readJson(request));
  return AccountOps.json(
    MachineOps.answerMachine(access, machineId, body, Date.now()),
  );
}

/** GET /machine-choices. */
async function getChoices(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await MachineOps.listChoices(access));
}

/** PUT /machine-choices/:id. */
async function putChoice(
  access: Account.ContextAccess,
  machineId: string,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseChoiceBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await MachineOps.setChoice(access, machineId, body, Date.now()),
  );
}

export {
  getChoices,
  getMachines,
  postAsk,
  postBegin,
  postEnd,
  putAnswer,
  putChoice,
};
