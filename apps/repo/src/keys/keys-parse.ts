// The keys routes' bodies, checked: people's at Repo's edge, and again in the object they're passed to. A
// refusal never repeats a key's value.
import * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import * as KeyPlace from "@githost/lib/key-place";
import { refusedName } from "@githost/lib/key-names";
import { UNKNOWN_SHAPE } from "@githost/lib/known-keys";
import type * as KnownKeys from "@githost/lib/known-keys";
import { contract, isInt, isObject, isStr } from "../tenant/tenant-parse.ts";
import * as Keys from "./keys.ts";

type Body = Readonly<Record<string, unknown>>;

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/**
 * A key's name is a program's variable for it, with a secret's rules, and none a program reads for
 * something else (key-names.ts): it becomes a variable in the agent's container.
 */
function nameOf(value: unknown): string {
  const name = isStr(value) ? value.trim().toUpperCase() : "";
  if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(name) || name.startsWith("GITHUB_"))
    return invalid(
      "name: letters, digits and underscores, at most 128, starting with no digit and not with GITHUB_",
    );
  const refused = refusedName(name);
  return refused === null ? name : invalid("name: " + refused);
}

/** The key itself: what a header can carry, without the space a paste brings along. */
function valueOf(value: unknown): string {
  const key = isStr(value) ? value.trim() : "";
  return key.length <= Keys.MAX_VALUE && /^[\x21-\x7e]+$/.test(key)
    ? key
    : invalid(
        "value: the key, on one line with no spaces, at most " +
          String(Keys.MAX_VALUE) +
          " characters",
      );
}

function whereOf(value: unknown): KeyPlace.Place {
  const place = KeyPlace.readPlace(value);
  return typeof place === "string" ? invalid(place) : place;
}

const idOf = (value: unknown, field: string): number =>
  isInt(value) && value > 0 ? value : contract(field + " must be an id");

/** One line, for a list: "Puts the maps site live". */
function aboutOf(value: unknown): string {
  const about = isStr(value) ? value.trim() : "";
  return about.length <= Keys.MAX_ABOUT &&
    !/\p{C}/u.test(about) &&
    (value === undefined || isStr(value))
    ? about
    : invalid(
        "about: what the key is for, on one line of at most " +
          String(Keys.MAX_ABOUT) +
          " characters",
      );
}

/** PUT /asks/:id/told's body, from Repo: {told: [{id, login, chain}]}, at most Keys.MAX_TOLD. */
function parseTold(body: Body): readonly Keys.Told[] {
  const told: unknown = body.told;
  if (!Array.isArray(told) || told.length > Keys.MAX_TOLD)
    return contract("told: at most " + String(Keys.MAX_TOLD) + " people");
  return told.map((t: unknown): Keys.Told => {
    const id: unknown = Reflect.get(Object(t), "id");
    const login: unknown = Reflect.get(Object(t), "login");
    const chain: unknown = Reflect.get(Object(t), "chain");
    return typeof login === "string" &&
      login !== "" &&
      typeof chain === "boolean"
      ? { id: idOf(id, "told.id"), login, chain }
      : contract("told: [{id, login, chain}]");
  });
}

const parseOwner = (body: Body): Keys.Owner => ({
  tenantId: idOf(body.tenantId, "tenantId"),
  generation:
    isInt(body.generation) && body.generation >= 0
      ? body.generation
      : contract("generation must be a count"),
});

const parseMoved = (body: Body): Keys.MovedBody => ({
  ...parseOwner(body),
  cause: Audit.parseCause(body.cause),
});

const parsePurge = (body: Body): Keys.PurgeBody => ({
  cause: Audit.parseCause(body.cause),
});

/** What every write from Repo carries: only its claim reaches these routes, so who is as it said. */
function parseWrite(body: Body): Keys.Write {
  const actor = Audit.parseActor(body.actor);
  if (actor === null || actor.by === null)
    return contract("actor must say who is acting");
  return { ...parseOwner(body), actor };
}

type Saved = Omit<Keys.SaveBody, keyof Keys.Write>;
/** `admin` is Repo's to say, from its can(): never a caller's body. */
type Changed = Omit<Keys.ChangeBody, keyof Keys.Write | "admin">;
type Given = Omit<Keys.GiveBody, keyof Keys.Write | "admin">;

/** `sure`: as an answer's (readAnswer), for an agent's value that looks like another service's key. */
const sureOf = (value: unknown): boolean => {
  const sure = value ?? false;
  return typeof sure === "boolean" ? sure : invalid("sure: true or false");
};

const readSave = (body: Body): Saved => {
  const workflows = body.workflows ?? false;
  return {
    sure: sureOf(body.sure),
    name: nameOf(body.name),
    about: aboutOf(body.about),
    value: valueOf(body.value),
    where: whereOf(body.where),
    workflows:
      typeof workflows === "boolean"
        ? workflows
        : invalid("workflows: true to give it to this repository's workflows"),
  };
};

type Workflows = Omit<Keys.WorkflowsBody, keyof Keys.Write>;

function readWorkflows(body: Body): Workflows {
  const until = body.until ?? null;
  return {
    until:
      until === null || isInt(until)
        ? until
        : invalid("until: a time in ms, or null"),
  };
}

const parseWorkflows = (body: Body): Keys.WorkflowsBody => ({
  ...readWorkflows(body),
  ...parseWrite(body),
});

function readChange(body: Body): Changed {
  const value = body.value ?? null;
  const where = body.where ?? null;
  const about = body.about ?? null;
  if (value === null && where === null && about === null)
    return invalid("value, where or about: what to change");
  return {
    version:
      isInt(body.version) && body.version > 0
        ? body.version
        : invalid("version: the key's, as you last saw it"),
    about: about === null ? null : aboutOf(about),
    value: value === null ? null : valueOf(value),
    where: where === null ? null : whereOf(where),
    sure: sureOf(body.sure),
  };
}

function readGive(body: Body): Given {
  const until = body.until ?? null;
  return {
    ownerId: idOf(body.ownerId, "ownerId"),
    until:
      until === null || isInt(until)
        ? until
        : invalid("until: a time in ms, or null"),
  };
}

const adminOf = (body: Body): boolean =>
  typeof body.admin === "boolean"
    ? body.admin
    : contract("admin must be true or false");

const parseSave = (body: Body): Keys.SaveBody => ({
  ...readSave(body),
  ...parseWrite(body),
});
const parseChange = (body: Body): Keys.ChangeBody => ({
  ...readChange(body),
  ...parseWrite(body),
  admin: adminOf(body),
});
/** What an agent sends to ask for a key: {name, where, why}. */
const readAsk = (body: Body): Omit<Keys.AskBody, "ownerId"> => ({
  name: nameOf(body.name),
  where: whereOf(body.where),
  why: aboutOf(body.why ?? ""),
});

const parseAsk = (body: Body): Keys.AskBody & Keys.Owner => ({
  ...readAsk(body),
  ownerId: idOf(body.ownerId, "ownerId"),
  ...parseOwner(body),
});

/** What a person sends to answer an ask: {value?, where?, until?}. */
function readAnswer(
  body: Body,
): Omit<Keys.AnswerBody, keyof Keys.Write | "admin"> {
  const value = body.value ?? null;
  const where = body.where ?? null;
  const until = body.until ?? null;
  return {
    sure: sureOf(body.sure),
    value: value === null ? null : valueOf(value),
    where: where === null ? null : whereOf(where),
    until:
      until === null || isInt(until)
        ? until
        : invalid("until: a time in ms, or null"),
  };
}

const parseAnswer = (body: Body): Keys.AnswerBody => ({
  ...readAnswer(body),
  ...parseWrite(body),
  admin: adminOf(body),
});

const parseGive = (body: Body): Keys.GiveBody => ({
  ...readGive(body),
  ...parseWrite(body),
  admin: adminOf(body),
});

/** One use: every header the engine found the key's stand-in in, as it found it. */
function useOf(body: unknown): Keys.Use {
  if (!isObject(body)) return contract("uses must each be a use");
  const { key, host, method, path, headers } = body;
  if (!isStr(key) || !isStr(host) || !isStr(method) || !isStr(path))
    return contract("a use is {key, host, method, path, headers}");
  if (!Array.isArray(headers)) return contract("headers must be a list");
  return {
    key,
    host,
    method,
    path,
    headers: headers.map((h: unknown) => {
      const how = isObject(h) ? h.how : undefined;
      return isObject(h) && isStr(h.header) && KeyPlace.isForm(how)
        ? { header: h.header, how }
        : contract("headers must each be {header, how}");
    }),
  };
}

/** The engine's question. */
function parseUse(body: Body): Keys.UseBody {
  const { uses } = body;
  if (!Array.isArray(uses) || uses.length < 1 || uses.length > Keys.MAX_USES)
    return contract("uses must be 1 to " + String(Keys.MAX_USES) + " uses");
  return { uses: uses.map(useOf) };
}

/** POST /use from a job's container: the job's id beside the uses. */
function parseJobUse(body: Body): Keys.JobUseBody {
  const { job } = body;
  if (!isInt(job) || job < 1) return contract("job must be a job's id");
  return { job, ...parseUse(body) };
}

/** POST /use on the engine's mirror claim: the mirror's repository's id beside the uses, as the engine sends it. */
function parseMirrorUse(body: Body): Keys.MirrorUseBody {
  const { mirror } = body;
  if (!isInt(mirror) || mirror < 1)
    return contract("mirror must be the mirror's repository's id");
  return { mirror, ...parseUse(body) };
}

const namesOf = (v: unknown, field: string): readonly string[] =>
  Array.isArray(v) && v.length <= 1000 && v.every(isStr)
    ? v
    : contract(field + " must be a list of names");

/** PUT /jobs/:jobId, from Repo. */
function parseJob(body: Body): Keys.JobBody {
  const { names, secrets, endsAt } = body;
  if (!isInt(endsAt) || endsAt < 0) return contract("endsAt must be a time");
  return {
    names: names === null ? null : namesOf(names, "names"),
    secrets: namesOf(secrets, "secrets"),
    endsAt,
  };
}

/** A box as sealed-box.ts makes one: `b1.<kid>.<epk>.<iv>.<ciphertext>`. Never repeated in a refusal. */
const BOX =
  /^b1\.[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_BOX = 4096;
const MAX_CALL = 256;
const MAX_WHY = 1000;
const MAX_DESPITE = 128;

const timeOf = (v: unknown, field: string): number =>
  isInt(v) && v >= 0 ? v : invalid(field + ": a time in ms");
const untilOf = (v: unknown, field: string): number | null =>
  v === null ? null : timeOf(v, field);
/** An account as a restore names it here: its id, or 0 for someone the target doesn't have. */
const whoOf = (v: unknown, field: string): number =>
  isInt(v) && v >= 0 ? v : invalid(field + ": an account's id, or 0");
const countOf = (v: unknown, field: string): number =>
  isInt(v) && v >= 0 ? v : invalid(field + ": a count");
const textOrNull = (v: unknown, most: number, field: string): string | null =>
  v === null || (isStr(v) && v.length <= most)
    ? v
    : invalid(field + ": text of at most " + String(most) + ", or null");

/** What a stand-in is made from, when it reads as one: otherwise a key githost knows nothing of. */
function shapeOf(v: unknown): KnownKeys.Shape {
  if (!isObject(v)) return UNKNOWN_SHAPE;
  const { prefix, length, alphabet } = v;
  return isStr(prefix) &&
    /^[\x21-\x7e]{0,64}$/.test(prefix) &&
    isInt(length) &&
    length > prefix.length &&
    length <= 512 &&
    (alphabet === "base64url" || alphabet === "base62" || alphabet === "hex")
    ? { prefix, length, alphabet }
    : UNKNOWN_SHAPE;
}

/** Rows of a restore page: at most a page, each read by `read` with its place in the page named. */
function rowsOf<T>(
  v: unknown,
  field: string,
  read: (row: Body, at: string) => T,
): readonly T[] {
  if (!Array.isArray(v) || v.length > Keys.EXPORT_PAGE)
    return contract(
      field + " must be a list of at most " + String(Keys.EXPORT_PAGE),
    );
  return v.map((row: unknown, i) =>
    isObject(row)
      ? read(row, field + "[" + String(i) + "]")
      : contract(field + "[" + String(i) + "] must be an object"),
  );
}

function readExportedKey(row: Body, at: string): Keys.ExportedKey<number> {
  const { box, workflows } = row;
  if (!isStr(box) || box.length > MAX_BOX || !BOX.test(box))
    return invalid(at + ".box: a sealed box");
  if (workflows !== null && !isObject(workflows))
    return invalid(at + ".workflows: {givenBy, givenAt, until}, or null");
  return {
    number:
      isInt(row.number) && row.number > 0
        ? row.number
        : invalid(at + ".number: a key's number"),
    name: nameOf(row.name),
    about: aboutOf(row.about),
    box,
    place: whereOf(row.place),
    shape: shapeOf(row.shape),
    version:
      isInt(row.version) && row.version > 0
        ? row.version
        : invalid(at + ".version: a count from 1"),
    savedBy: whoOf(row.savedBy, at + ".savedBy"),
    savedAt: timeOf(row.savedAt, at + ".savedAt"),
    changedBy: whoOf(row.changedBy, at + ".changedBy"),
    changedAt: timeOf(row.changedAt, at + ".changedAt"),
    sentDespite: textOrNull(row.sentDespite, MAX_DESPITE, at + ".sentDespite"),
    restored: row.restored === true,
    byAgent: row.byAgent === true,
    workflows:
      workflows === null
        ? null
        : {
            givenBy: whoOf(workflows.givenBy, at + ".workflows.givenBy"),
            givenAt: timeOf(workflows.givenAt, at + ".workflows.givenAt"),
            until: untilOf(workflows.until ?? null, at + ".workflows.until"),
          },
  };
}

function readExportedUser(row: Body, at: string): Keys.ExportedUser<number> {
  const agent = idOf(row.agent, at + ".agent");
  const from = row.from ?? null;
  return {
    number: idOf(row.number, at + ".number"),
    agent,
    from: from === null ? null : idOf(from, at + ".from"),
    owner: idOf(row.owner, at + ".owner"),
    givenBy: whoOf(row.givenBy, at + ".givenBy"),
    givenAt: timeOf(row.givenAt, at + ".givenAt"),
    until: untilOf(row.until ?? null, at + ".until"),
    mayPassOn:
      typeof row.mayPassOn === "boolean"
        ? row.mayPassOn
        : invalid(at + ".mayPassOn: true or false"),
  };
}

function readExportedUse(row: Body, at: string): Keys.ExportedUse<number> {
  const { by, host, call } = row;
  if (
    !isObject(by) ||
    (by.kind !== "agent" && by.kind !== "job") ||
    !isInt(by.id) ||
    by.id <= 0
  )
    return invalid(at + ".by: {kind: agent or job, id}");
  if (!isStr(host) || KeyPlace.readHost(host) !== host)
    return invalid(at + ".host: a host's whole name");
  if (!isStr(call) || call.length === 0 || call.length > MAX_CALL)
    return invalid(at + ".call: the call's name, or its method");
  return {
    number: idOf(row.number, at + ".number"),
    by: { kind: by.kind, id: by.id },
    hour: timeOf(row.hour, at + ".hour"),
    host,
    call,
    sent: countOf(row.sent, at + ".sent"),
    refused: countOf(row.refused, at + ".refused"),
    lastAt: timeOf(row.lastAt, at + ".lastAt"),
    lastSentAt: untilOf(row.lastSentAt ?? null, at + ".lastSentAt"),
    why: textOrNull(row.why ?? null, MAX_WHY, at + ".why"),
  };
}

/** POST /restore/keys, from Repo's restore. */
function parseRestoreKeys(body: Body): Keys.RestoreKeysBody {
  return {
    ...parseWrite(body),
    source: idOf(body.source, "source"),
    keys: rowsOf(body.keys, "keys", readExportedKey),
  };
}

/** POST /restore/users, from Repo's restore. */
const parseRestoreUsers = (body: Body): Keys.RestoreUsersBody => ({
  ...parseWrite(body),
  users: rowsOf(body.users, "users", readExportedUser),
});

/** POST /restore/used, from Repo's restore. */
const parseRestoreUsed = (body: Body): Keys.RestoreUsedBody => ({
  used: rowsOf(body.used, "used", readExportedUse),
});

export type { Changed, Given, Saved, Workflows };
export {
  parseRestoreKeys,
  parseRestoreUsed,
  parseRestoreUsers,
  parseChange,
  parseGive,
  parseJob,
  parseJobUse,
  parseMirrorUse,
  parseAnswer,
  parseAsk,
  parseTold,
  readAnswer,
  readAsk,
  parseMoved,
  parseOwner,
  parsePurge,
  parseSave,
  parseUse,
  parseWrite,
  readChange,
  readGive,
  readSave,
  readWorkflows,
  parseWorkflows,
};
