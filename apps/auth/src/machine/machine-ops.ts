// The machine aspect's ops, at a person's own object: the machines their agents have connected from
// through githost's plugin, and their answer for each machine's transcripts (requirements §7).
// Nothing uploads from a machine until its answer is `githost`; the first time one of their
// agents connects from it, it's ready for them ("Transcripts from <machine>").
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { signService } from "../sign.ts";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import * as EndingOps from "../credential/ending-ops.ts";
import * as Machine from "./machine.ts";
import * as MachineClient from "./machine-client.ts";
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

/**
 * Whose machine an agent's session is on, so who is asked about its transcripts (requirements §7).
 * A person's agent: that person. An organization's: the member who made the token it's connected
 * with, since they're who connected it; where an agent made that token, or it's gone, the person at
 * the top of the agent's chain. Never the organization: what goes up comes off a person's computer.
 */
function askedOf(access: Account.ContextAccess, agent: Account.BotDef): number {
  const { context } = access;
  const top = EndingOps.personOf(context, agent);
  if (top === agent.ownerId) return top;
  const credential = AccountOps.principalOf(access)?.credential;
  if (credential?.kind !== "token") return top;
  const by = CredentialSql.select(context.sql, {
    accountId: agent.accountId,
    tokenId: credential.id,
  })?.madeBy;
  return by == null || isAgentId(by) ? top : by;
}

/**
 * That person's answer for the machine's transcripts: their choice for this agent alone where they
 * gave one, else asked of their own object now (1 call, which keeps the machine as unasked the
 * first time); kept beside the agent's sessions there. For an organization's agent they're asked
 * only while they're a member of it (its Tenant says, 1): someone who left answers for nothing
 * there, their choice included, and nothing more goes up from their machine.
 */
async function askPerson(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  askedId: number,
  machine: Machine.Ref,
): Promise<Machine.Answer> {
  const { context } = access;
  const answers =
    askedId === agent.ownerId ||
    (await AccountOps.orgStandingOf(access, agent.ownerId, askedId)).member;
  const answer = !answers
    ? "unasked"
    : (MachineSql.selectChoice(
        context.sql,
        agent.accountId,
        machine.id,
        askedId,
      ) ?? (await askAt(access, agent, askedId, machine)));
  MachineSql.setMachineAnswer(
    context.sql,
    agent.accountId,
    machine.id,
    askedId,
    answer,
  );
  return answer;
}

async function askAt(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  askedId: number,
  machine: Machine.Ref,
): Promise<Machine.Answer> {
  const { env } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "machine",
    aud: ["auth"],
    acting: { for: agent.accountId },
    rid: access.rid,
  });
  const { answer } = await MachineClient.askMachine(
    { AccountDomain: env.AccountDomain, token },
    { accountId: askedId },
    { machine },
  );
  return answer;
}

/** GET /machines: the person's machines, those waiting for their answer first. */
function listMachines(access: Account.ContextAccess): Machine.List {
  const accountId = requirePerson(access);
  return { machines: MachineSql.listMachines(access.context.sql, accountId) };
}

/**
 * PUT /machines/:id: the person's answer for a machine (1 W when it changed). Later agents on it
 * follow it, and so do the sessions already there: each append asks (askPerson).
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

/**
 * The person asked about this agent's machines (askedOf), signed in with a full credential, and for
 * an organization's agent still a member of it (1): their id. 404 to anyone else.
 */
async function requireAsked(access: Account.ContextAccess): Promise<number> {
  const { entity } = access.context;
  const principal = AccountOps.principalOf(access);
  if (
    entity.type !== "Bot" ||
    principal === undefined ||
    principal.kind !== "user" ||
    principal.token !== null
  )
    throw notFound();
  if (
    principal.id !== entity.ownerId &&
    !(await AccountOps.orgStandingOf(access, entity.ownerId, principal.id))
      .member
  )
    throw notFound();
  return principal.id;
}

/**
 * GET /machine-choices, at an agent's object: the machines its kept sessions ran on that the caller
 * answers for, with their choice for this agent alone (1, for an organization's agent).
 */
async function listChoices(
  access: Account.ContextAccess,
): Promise<Machine.Choices> {
  const askedId = await requireAsked(access);
  return {
    machines: MachineSql.selectChoices(
      access.context.sql,
      access.context.entity.accountId,
      askedId,
    ),
  };
}

/**
 * PUT /machine-choices/:id, at an agent's object: the caller's answer for this agent alone on a
 * machine they answer for here, in place of their answer for the machine; null takes it back. Its
 * sessions there follow at once, and every append asks again (askPerson). 404 where none of its
 * kept sessions ran there with the caller asked. 1 call for an organization's agent, and 1 more to
 * read their answer for the machine when the choice is taken back.
 */
async function setChoice(
  access: Account.ContextAccess,
  machineId: string,
  body: Machine.ChoiceBody,
  now: number,
): Promise<Machine.Choice> {
  const askedId = await requireAsked(access);
  const { context } = access;
  const agent = context.entity;
  if (agent.type !== "Bot") throw notFound();
  const shown = (): Machine.Choice => {
    const kept = MachineSql.selectChoices(
      context.sql,
      agent.accountId,
      askedId,
    ).find((m) => m.machineId === machineId);
    if (kept === undefined) throw notFound();
    return kept;
  };
  const before = shown();
  const answer =
    body.answer ??
    (await askAt(access, agent, askedId, {
      id: machineId,
      name: before.name,
    }));
  context.storage.transactionSync(() => {
    MachineSql.setChoice(
      context.sql,
      agent.accountId,
      machineId,
      askedId,
      body.answer,
      now,
    );
    MachineSql.setMachineAnswer(
      context.sql,
      agent.accountId,
      machineId,
      askedId,
      answer,
    );
  });
  return shown();
}

function parseChoiceBody(body: unknown): Machine.ChoiceBody {
  if (!isObj(body) || !("answer" in body))
    throw invalid("The body is {answer}");
  const { answer } = body;
  if (answer !== "githost" && answer !== "machine" && answer !== null)
    throw invalid("`answer` is `githost`, `machine`, or null");
  return { answer };
}

export {
  answerMachine,
  askMachine,
  askPerson,
  askedOf,
  listChoices,
  listMachines,
  parseAnswerBody,
  parseChoiceBody,
  setChoice,
  parseAskBody,
  parseBeginBody,
  parseEndBody,
};
