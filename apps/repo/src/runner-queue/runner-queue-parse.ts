// Request bodies into the RunnerQueue contract's types, checked without casts: a body that doesn't
// fit is a 400 `contract`, and a report past its caps a 413. The runner's own wire (specs, results,
// reports) is checked field by field, since crates/runner and githost's callers both send it.
import { agentImagesSaid, isAgentImage } from "@githost/lib/agent-image";
import { isEffortName, isModelName, ranOnOf } from "@githost/lib/agent-model";
import { agentSizesSaid, isAgentSize } from "@githost/lib/agent-size";
import {
  jobDevcontainerOf,
  type JobDevcontainer,
} from "@githost/lib/devcontainer";
import { HttpError } from "@githost/lib/http-error";
import { isIdleMinutes } from "@githost/lib/machine-state";
import {
  contract,
  isInt,
  isObject,
  isStr,
  type Json,
} from "../tenant/tenant-parse.ts";
import {
  JOB_KINDS,
  MAX_CAPACITY,
  MAX_KIT,
  REPORT_MAX_FOLDERS,
  REPORT_MAX_SESSIONS,
  isRemoteControlUrl,
  type ContainerDef,
  type Def,
  type EnqueueBody,
  type Goal,
  type JobKind,
  type JobKit,
  type JobResult,
  type JobSpec,
  type KeptWork,
  type EndedBody,
  type RenewedOld,
  type Ran,
  type Report,
  type StateBody,
} from "./runner-queue.ts";

const isJobKind = (v: unknown): v is JobKind =>
  typeof v === "string" && (JOB_KINDS as readonly string[]).includes(v);

/**
 * Every string on the runner's wire has a cap, so no one field takes a body into a row. The fields
 * main's runner API bounded keep main's numbers (runner-api.ts's str): an identifier past its cap
 * is refused; free text the runner reports (an error, a why, a note, a command) is cut to its cap,
 * as main kept a result whose text ran long, so a long error never costs the job its answer. Fields
 * main didn't bound are at most MAX_TEXT. An id, a size or a pid is a non-negative integer.
 */
const MAX_TEXT = 4096;
/** main's default cap (str's max = 200): a native id. */
const MAX_ID = 200;
const MAX_SESSION = 64;
const MAX_AGENT = 100;
const MAX_SHA = 64;
const MAX_REPO = 300;
const MAX_PATH = 1000;
const MAX_ERROR = 2000;
const MAX_WHY = 500;
const MAX_COMMAND = 500;
const MAX_NOTE = 300;
const MAX_NOTES = 3;
const MAX_KEPT = 50;
const MAX_SWEPT = 50;
const isText = (v: unknown): v is string => isStr(v) && v.length <= MAX_TEXT;
const upTo =
  (max: number) =>
  (v: unknown): v is string =>
    isStr(v) && v.length <= max;
const isCount = (v: unknown): v is number => isInt(v) && v >= 0;

/** A runner's Remote Control link, or undefined for none or for anything that isn't one. */
const linkOf = (value: unknown): string | undefined =>
  isRemoteControlUrl(value) ? value : undefined;

function optStr(body: Json, field: string, max = MAX_TEXT): string | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  return isStr(v) && v.length <= max
    ? v
    : contract(
        field + " must be a string of at most " + String(max) + " characters",
      );
}

/** Free text the runner reports: a string cut to `max`, else absent. */
function cutStr(body: Json, field: string, max: number): string | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (!isStr(v)) return contract(field + " must be a string");
  return v.slice(0, max);
}

function capacityOf(v: unknown): number {
  return isInt(v) && v >= 1 && v <= MAX_CAPACITY
    ? v
    : contract("capacity must be 1 to " + String(MAX_CAPACITY));
}

/** `POST /`: the runner as its owner registers it. */
function parseDef(body: Json): Def {
  if (!isText(body.runnerId) || body.runnerId === "")
    return contract("runnerId must be a string");
  if (!isInt(body.ownerId)) return contract("ownerId must be an id");
  if (body.ownerType !== "User" && body.ownerType !== "Organization")
    return contract("ownerType must be User or Organization");
  if (!isText(body.name) || body.name.trim() === "" || body.name.length > 100)
    return contract("name must be 1 to 100 characters");
  // A `container` runner is nobody's to register: githost makes one with its first job.
  if (body.kind !== "local") return contract("kind must be local");
  return {
    runnerId: body.runnerId,
    ownerId: body.ownerId,
    ownerType: body.ownerType,
    name: body.name,
    kind: body.kind,
    capacity: capacityOf(body.capacity),
  };
}

function parseCapacity(body: Json): number {
  return capacityOf(body.capacity);
}

function goalOf(v: unknown): Goal | undefined {
  if (v === undefined) return undefined;
  if (!isObject(v)) return contract("goal must be an object");
  if (v.text !== undefined && !isText(v.text))
    return contract("goal's text must be text");
  const words = isText(v.text) ? { text: v.text } : {};
  if (v.repo === undefined && isText(v.text)) return { text: v.text };
  if (!isText(v.repo)) return contract("goal must name a repo, or say words");
  if (isInt(v.number)) return { repo: v.repo, number: v.number, ...words };
  if (isText(v.path)) return { repo: v.repo, path: v.path, ...words };
  return contract("goal must carry a number or a path");
}

function reposOf(
  v: unknown,
):
  | readonly { readonly url: string; readonly dir?: string | undefined }[]
  | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 50)
    return contract("repos must be at most 50");
  return v.map((r: unknown) => {
    if (!isObject(r) || !isText(r.url))
      return contract("each repo must have a url");
    return { url: r.url, dir: optStr(r, "dir") };
  });
}

/** A start's devcontainer, as lib's devcontainer.ts made it. */
function devcontainerOf(v: unknown): JobDevcontainer | undefined {
  if (v === undefined) return undefined;
  const d = jobDevcontainerOf(v);
  return typeof d === "string" ? contract("spec." + d) : d;
}

function kitOf(v: unknown): JobKit | undefined {
  if (v === undefined) return undefined;
  if (
    !isObject(v) ||
    (v.settings !== undefined && !isObject(v.settings)) ||
    (v.mcpServers !== undefined && !isObject(v.mcpServers))
  )
    return contract(
      "spec.kit must be {settings?, mcpServers?}, each an object",
    );
  if (new TextEncoder().encode(JSON.stringify(v)).length > MAX_KIT)
    return contract("spec.kit must be at most " + String(MAX_KIT) + " bytes");
  return { settings: v.settings, mcpServers: v.mcpServers };
}

/** The most characters of a remove's path. */
const MAX_REMOVE_PATH = 1024;

/**
 * A remove's path: relative to the agent's folder and strictly inside it. Refused here so whoever
 * asked hears it now; githostd checks again with links resolved (disk::remove).
 */
function removePathOf(v: unknown): string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_REMOVE_PATH)
    return contract(
      "spec.path must be a path inside the agent's folder, at most " +
        String(MAX_REMOVE_PATH) +
        " characters",
    );
  const parts = v.split("/").filter((p) => p !== "" && p !== ".");
  if (
    v.startsWith("/") ||
    v.includes("\0") ||
    parts.length === 0 ||
    parts.includes("..")
  )
    return contract(
      "spec.path must be relative and inside the agent's folder: not absolute, no .., and not the folder itself",
    );
  return parts.join("/");
}

function specOf(v: unknown): JobSpec {
  if (!isObject(v)) return contract("spec must be an object");
  if (!isJobKind(v.kind))
    return contract("spec.kind must be one of " + JOB_KINDS.join(", "));
  const a = v.agent;
  if (!isObject(a) || !isText(a.login) || !isText(a.name) || !isText(a.email))
    return contract("spec.agent must be {login, name, email}");
  if (!isText(v.session) || v.session === "")
    return contract("spec.session must be a string");
  if (v.transcripts !== undefined && v.transcripts !== false)
    return contract("spec.transcripts may only be false");
  return {
    kind: v.kind,
    agent: {
      login: a.login,
      name: a.name,
      email: a.email,
      // A job kept without it is taken as an agent with one, rather than not read at all: a job
      // that can't be read would hold up those behind it.
      budget: a.budget !== false,
      // Only true turns it on: anything else is a job that runs as any other.
      ...(a.remote_control === true ? { remote_control: true as const } : {}),
      // Arguments to the harness, so only what can't be read as a flag.
      ...(isModelName(a.model) ? { model: a.model } : {}),
      ...(isEffortName(a.effort) ? { effort: a.effort } : {}),
    },
    session: v.session,
    ends: optStr(v, "ends"),
    ends_asleep: v.ends_asleep === true ? true : undefined,
    resumes: optStr(v, "resumes"),
    native_id: optStr(v, "native_id"),
    goal: goalOf(v.goal),
    message: optStr(v, "message"),
    repos: reposOf(v.repos),
    by: optStr(v, "by"),
    transcripts: v.transcripts === false ? false : undefined,
    cut: optStr(v, "cut"),
    kit: kitOf(v.kit),
    devcontainer: devcontainerOf(v.devcontainer),
    path: v.kind === "remove" ? removePathOf(v.path) : undefined,
    by_id:
      v.kind === "remove" && typeof v.by_id === "number" && isCount(v.by_id)
        ? v.by_id
        : undefined,
  };
}

/** `POST /jobs`. */
/** What a `container` runner's queue is made from, with its first job. */
function containerOf(v: unknown): ContainerDef | undefined {
  if (v === undefined) return undefined;
  if (!isObject(v) || !isText(v.runnerId) || v.runnerId === "")
    return contract("container must name its runnerId");
  if (v.ownerType !== "User" && v.ownerType !== "Organization")
    return contract("container.ownerType must be User or Organization");
  if (!isText(v.name) || v.name.trim() === "")
    return contract("container.name must be a string");
  if (v.size !== undefined && !isAgentSize(v.size))
    return contract("container.size must be one of " + agentSizesSaid());
  if (v.image !== undefined && !isAgentImage(v.image))
    return contract("container.image must be one of " + agentImagesSaid());
  if (v.sizeAtLeast !== undefined && !isAgentSize(v.sizeAtLeast))
    return contract("container.sizeAtLeast must be one of " + agentSizesSaid());
  return {
    runnerId: v.runnerId,
    ownerType: v.ownerType,
    name: v.name,
    ...(v.size === undefined ? {} : { size: v.size }),
    ...(v.image === undefined ? {} : { image: v.image }),
    ...(v.sizeAtLeast === undefined ? {} : { sizeAtLeast: v.sizeAtLeast }),
  };
}

function parseEnqueue(body: Json): EnqueueBody {
  if (!isInt(body.agentId)) return contract("agentId must be an id");
  if (!isInt(body.ownerId)) return contract("ownerId must be an id");
  const spec = specOf(body.spec);
  const agent = isObject(body.spec) ? body.spec.agent : undefined;
  if (!isObject(agent) || typeof agent.budget !== "boolean")
    return contract("spec.agent.budget must say whether it has one");
  return {
    spec,
    agentId: body.agentId,
    ownerId: body.ownerId,
    container: containerOf(body.container),
  };
}

/**
 * A repository's name as a kept entry carries it, `owner/name` (an agent's owner has a slash of its
 * own): only a link on the session's record, so a shape check is enough.
 */
function isRepositoryName(v: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+){1,2}$/.test(v) &&
    !v.split("/").some((p) => p === "." || p === "..")
  );
}

function keptOf(v: unknown): readonly KeptWork[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > MAX_KEPT)
    return contract("kept must be at most " + String(MAX_KEPT));
  return v.map((k: unknown) => {
    if (!isObject(k) || !upTo(MAX_REPO)(k.repo))
      return contract("each kept entry must name its repo");
    const result = k.result;
    if (
      result !== undefined &&
      result !== "nothing" &&
      result !== "skipped" &&
      result !== "failed"
    )
      return contract("kept.result must be nothing, skipped or failed");
    const notes = k.notes;
    if (
      notes !== undefined &&
      (!Array.isArray(notes) || notes.length > 20 || !notes.every(isStr))
    )
      return contract("kept.notes must be at most 20 strings");
    const repository = optStr(k, "repository", MAX_REPO);
    return {
      repo: k.repo,
      ...(repository !== undefined && isRepositoryName(repository)
        ? { repository }
        : {}),
      ref: optStr(k, "ref", MAX_REPO),
      sha: optStr(k, "sha", MAX_SHA),
      result,
      // main kept the first MAX_NOTES, each cut to MAX_NOTE.
      notes:
        notes === undefined
          ? undefined
          : notes.slice(0, MAX_NOTES).map((n: string) => n.slice(0, MAX_NOTE)),
    };
  });
}

/** `POST /jobs/:id/ack`: the runner's answer. */
function parseResult(body: Json): JobResult {
  if (typeof body.ok !== "boolean") return contract("ok must be a boolean");
  if (body.resumed !== undefined && typeof body.resumed !== "boolean")
    return contract("resumed must be a boolean");
  const swept = body.swept;
  if (
    swept !== undefined &&
    (!Array.isArray(swept) ||
      swept.length > MAX_SWEPT ||
      !swept.every(
        (s: unknown) => isObject(s) && isCount(s.pid) && isStr(s.command),
      ))
  )
    return contract(
      "swept must be at most " + String(MAX_SWEPT) + " {pid, command}",
    );
  const reclaimed = body.reclaimed;
  if (
    reclaimed !== undefined &&
    !(
      isObject(reclaimed) &&
      isCount(reclaimed.bytes) &&
      upTo(MAX_PATH)(reclaimed.path)
    )
  )
    return contract("reclaimed must be {bytes, path}");
  return {
    ok: body.ok,
    native_id: optStr(body, "native_id", MAX_ID),
    workdir: optStr(body, "workdir", MAX_PATH),
    remote_control_url: linkOf(body.remote_control_url),
    error: cutStr(body, "error", MAX_ERROR),
    resumed: body.resumed === undefined ? undefined : body.resumed === true,
    why: cutStr(body, "why", MAX_WHY),
    kept: keptOf(body.kept),
    swept:
      swept === undefined
        ? undefined
        : swept.flatMap((s: unknown) =>
            isObject(s) && isCount(s.pid) && isStr(s.command)
              ? [{ pid: s.pid, command: s.command.slice(0, MAX_COMMAND) }]
              : [],
          ),
    reclaimed:
      reclaimed !== undefined &&
      isObject(reclaimed) &&
      isCount(reclaimed.bytes) &&
      upTo(MAX_PATH)(reclaimed.path)
        ? { bytes: reclaimed.bytes, path: reclaimed.path }
        : undefined,
    saved: typeof body.saved === "boolean" ? body.saved : undefined,
    ended: renewedOf(body.ended),
  };
}

/**
 * A renewal's `ended`, as githostd's `fresh` sends it: its `end`'s answer when the old session was
 * there (ok true: ended), null when it wasn't on this runner. Anything else says nothing was ended.
 */
function renewedOf(v: unknown): RenewedOld | undefined {
  if (v === null) return { kind: "not-here" };
  if (isObject(v) && v.ok === true)
    return { kind: "ended", kept: keptOf(v.kept) };
  return undefined;
}

function parseState(body: Json): StateBody {
  return body.state === "running" || body.state === "asleep"
    ? {
        state: body.state,
        why: cutStr(body, "why", MAX_WHY),
        // Lenient: a runner's until that isn't a time is no wait, never a refused report.
        until:
          typeof body.until === "number" &&
          Number.isSafeInteger(body.until) &&
          body.until > 0
            ? body.until
            : undefined,
        machineStopped:
          body.state === "asleep" && body.machineStopped === true
            ? true
            : undefined,
      }
    : contract("state must be running or asleep");
}

/** `POST /report`: 413 past REPORT_MAX_SESSIONS or REPORT_MAX_FOLDERS. */
function parseReport(body: Json): Report {
  const { sessions, folders } = body;
  if (!Array.isArray(sessions) || !Array.isArray(folders))
    return contract("a report carries sessions and folders");
  if (
    sessions.length > REPORT_MAX_SESSIONS ||
    folders.length > REPORT_MAX_FOLDERS
  )
    throw new HttpError({
      status: 413,
      type: "too-large",
      message:
        "A report carries at most " +
        String(REPORT_MAX_SESSIONS) +
        " sessions and " +
        String(REPORT_MAX_FOLDERS) +
        " folders",
    });
  if (body.disk_free !== undefined && !isCount(body.disk_free))
    return contract("disk_free must be a non-negative integer");
  if (body.disk_total !== undefined && !isCount(body.disk_total))
    return contract("disk_total must be a non-negative integer");
  return {
    sessions: sessions.map((s: unknown) => {
      if (
        !isObject(s) ||
        !upTo(MAX_SESSION)(s.session) ||
        !upTo(MAX_AGENT)(s.agent)
      )
        return contract("each session must carry session and agent");
      if (s.state !== "running" && s.state !== "asleep" && s.state !== "ended")
        return contract("a session's state must be running, asleep or ended");
      return {
        session: s.session,
        agent: s.agent,
        native_id: optStr(s, "native_id", MAX_ID),
        remote_control_url: linkOf(s.remote_control_url),
        ran: ranOnOf(s.ran),
        state: s.state,
        why: cutStr(s, "why", MAX_WHY),
      };
    }),
    folders: folders.map((f: unknown) => {
      if (!isObject(f) || !upTo(MAX_AGENT)(f.agent) || !isCount(f.bytes))
        return contract("each folder must carry agent and non-negative bytes");
      return { agent: f.agent, bytes: f.bytes };
    }),
    disk_free: isCount(body.disk_free) ? body.disk_free : undefined,
    // 0 is githostd's "couldn't read it": the size's nominal disk stands in.
    disk_total:
      isCount(body.disk_total) && body.disk_total > 0
        ? body.disk_total
        : undefined,
    // Not said is no: a budget nothing keeps is worse than a refusal.
    budgets: body.budgets === true,
    conditions: conditionsOf(body.conditions),
    machine: machineSaid(body.machine),
  };
}

/** At most this many conditions are kept, each cut to MAX_CONDITION characters. */
const MAX_CONDITIONS = 8;
const MAX_CONDITION = 400;

/** A report's `conditions`: strings, the first MAX_CONDITIONS, each cut; anything else is none. */
function conditionsOf(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c): c is string => typeof c === "string" && c.trim() !== "")
    .slice(0, MAX_CONDITIONS)
    .map((c) => c.slice(0, MAX_CONDITION));
}

/** A report's `machine`: what githostd can say from inside it. Its `since` isn't read: githost's clock is. */
function machineSaid(machine: unknown): Report["machine"] {
  if (machine === undefined) return undefined;
  if (
    !isObject(machine) ||
    (machine.state !== "Starting" &&
      machine.state !== "Available" &&
      machine.state !== "ShuttingDown")
  )
    return contract(
      "a machine's state must be Starting, Available or ShuttingDown",
    );
  const idle = machine.idle_timeout_minutes ?? null;
  if (idle !== null && !isIdleMinutes(idle))
    return contract("idle_timeout_minutes must be whole minutes, 0 for never");
  return { state: machine.state, idle_timeout_minutes: idle };
}

/** `POST /ended`. */
/** The longest a container runs between its start and its end, with time to spare: a day and an hour. */
const MAX_RUN_MS = 25 * 60 * 60 * 1000;

function parseEnded(body: Json): EndedBody {
  const cut = cutStr(body, "cut", MAX_WHY);
  return body.ran === undefined ? { cut } : { cut, ran: parseRan(body.ran) };
}

/** A stretch of a container's run: `start` ≤ `from` ≤ `to`, all within a day and an hour. */
function parseRan(ran: unknown): Ran {
  const from: unknown = Reflect.get(Object(ran), "from");
  const to: unknown = Reflect.get(Object(ran), "to");
  const start: unknown = Reflect.get(Object(ran), "start") ?? from;
  if (
    !isCount(start) ||
    !isCount(from) ||
    !isCount(to) ||
    from < start ||
    to < from ||
    to - start > MAX_RUN_MS
  )
    return contract(
      "ran must be {start?, from, to}: times in ms, in that order, at most a day and an hour apart",
    );
  return { start, from, to };
}

export {
  parseRan,
  keptOf,
  parseCapacity,
  parseDef,
  parseEnded,
  parseEnqueue,
  parseReport,
  parseResult,
  parseState,
  specOf,
};
