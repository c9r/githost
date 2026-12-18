// The machine aspect's ops, at a person's own object: the machines their agents have connected from
// through githost's plugin, and their answer for each machine's transcripts (requirements §7).
// Nothing uploads from a machine until its answer is `githost`; the first time one of their
// agents connects from it, it's ready for them ("Transcripts from <machine>").
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as Machine from "./machine.ts";
import * as MachineSql from "./machine-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "No such machine" });

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parseRef(value: unknown): Machine.Ref {
  if (!isObj(value)) throw invalid("`machine` is {id, name}");
  const { id, name } = value;
  if (typeof id !== "string" || !Machine.MACHINE_ID.test(id))
    throw invalid("`machine.id` is 8 to 64 letters, digits or dashes");
  if (typeof name !== "string" || name.trim() === "")
    throw invalid("`machine.name` is the machine's name");
  return { id, name: name.trim().slice(0, Machine.MAX_NAME) };
}

function parseBeginBody(body: unknown): Machine.BeginBody {
  if (!isObj(body)) throw invalid("The body is {nativeId, machine}");
  const { nativeId } = body;
  if (typeof nativeId !== "string" || !Machine.NATIVE_ID.test(nativeId))
    throw invalid("`nativeId` is Claude Code's session id");
  return { nativeId, machine: parseRef(body["machine"]) };
}

function parseEndBody(body: unknown): Machine.EndBody {
  if (!isObj(body)) throw invalid("The body is {session, how}");
  const { session, how } = body;
  if (typeof session !== "string" || session === "")
    throw invalid("`session` is the session's id");
  if (how !== "ended" && how !== "away")
    throw invalid("`how` is `ended` or `away`");
  return { session, how };
}

function parseAskBody(body: unknown): Machine.AskBody {
  if (!isObj(body)) throw invalid("The body is {machine}");
  return { machine: parseRef(body["machine"]) };
}

function parseAnswerBody(body: unknown): Machine.AnswerBody {
  if (!isObj(body)) throw invalid("The body is {answer}");
  const { answer } = body;
  if (answer !== "githost" && answer !== "machine")
    throw invalid("`answer` is `githost` or `machine`");
  return { answer };
}

/** Only the person themselves reads or answers for their machines; to anyone else there are none. */
function requirePerson(access: Account.ContextAccess): number {
  const { entity } = access.context;
  if (entity.type !== "User" || !AccountOps.isSelf(access)) throw notFound();
  return entity.accountId;
}

/**
 * POST /machines/ask, at the person's object, from one of their agents' objects (auth `machine`,
 * acting for the agent): the machine's answer, the machine kept as unasked the first time (1 W).
 */
function askMachine(
  access: Account.ContextAccess,
  body: Machine.AskBody,
  now: number,
): Machine.Asked {
  const { context } = access;
  if (context.entity.type !== "User") return { answer: "unasked" };
  const accountId = context.entity.accountId;
  const kept = context.storage.transactionSync(() =>
    MachineSql.ensureMachine(context.sql, accountId, body.machine, now),
  );
  return { answer: kept.answer };
}

/** GET /machines: the person's machines, those waiting for their answer first. */
function listMachines(access: Account.ContextAccess): Machine.List {
  const accountId = requirePerson(access);
  return { machines: MachineSql.listMachines(access.context.sql, accountId) };
}

/**
 * PUT /machines/:id: the person's answer for a machine (1 W when it changed). Later agents on it
 * follow it; a session already running there hears it the next time its plugin asks.
 */
function answerMachine(
  access: Account.ContextAccess,
  machineId: string,
  body: Machine.AnswerBody,
  now: number,
): Machine.Val {
  const accountId = requirePerson(access);
  const { context } = access;
  return context.storage.transactionSync(() => {
    if (
      MachineSql.selectMachine(context.sql, accountId, machineId) === undefined
    )
      throw notFound();
    MachineSql.setAnswer(context.sql, accountId, machineId, body.answer, now);
    const kept = MachineSql.selectMachine(context.sql, accountId, machineId);
    if (kept === undefined) throw notFound();
    return kept;
  });
}

export {
  answerMachine,
  askMachine,
  listMachines,
  parseAnswerBody,
  parseAskBody,
  parseBeginBody,
  parseEndBody,
};
