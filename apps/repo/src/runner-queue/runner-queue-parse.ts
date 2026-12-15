// Request bodies into the RunnerQueue contract's types, checked without casts: a body that doesn't
// fit is a 400 `contract`, and a report past its caps a 413. The runner's own wire (specs, results,
// reports) is checked field by field, since crates/runner and githost's callers both send it.
import { HttpError } from "@githost/lib/http-error";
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
  REPORT_MAX_FOLDERS,
  REPORT_MAX_SESSIONS,
  RUNNER_KINDS,
  type Def,
  type EnqueueBody,
  type Goal,
  type JobKind,
  type JobResult,
  type JobSpec,
  type KeptWork,
  type Report,
  type RunnerKind,
} from "./runner-queue.ts";

const isJobKind = (v: unknown): v is JobKind =>
  typeof v === "string" && (JOB_KINDS as readonly string[]).includes(v);
const isRunnerKind = (v: unknown): v is RunnerKind =>
  typeof v === "string" && (RUNNER_KINDS as readonly string[]).includes(v);

function optStr(body: Json, field: string): string | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  return isStr(v) ? v : contract(field + " must be a string");
}

function capacityOf(v: unknown): number {
  return isInt(v) && v >= 1 && v <= MAX_CAPACITY
    ? v
    : contract("capacity must be 1 to " + String(MAX_CAPACITY));
}

/** `POST /`: the runner as its owner registers it. */
function parseDef(body: Json): Def {
  if (!isStr(body.runnerId) || body.runnerId === "")
    return contract("runnerId must be a string");
  if (!isInt(body.ownerId)) return contract("ownerId must be an id");
  if (body.ownerType !== "User" && body.ownerType !== "Organization")
    return contract("ownerType must be User or Organization");
  if (!isStr(body.name) || body.name.trim() === "" || body.name.length > 100)
    return contract("name must be 1 to 100 characters");
  if (!isRunnerKind(body.kind))
    return contract("kind must be one of " + RUNNER_KINDS.join(", "));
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
  if (!isObject(v) || !isStr(v.repo)) return contract("goal must name a repo");
  if (isInt(v.number)) return { repo: v.repo, number: v.number };
  if (isStr(v.path)) return { repo: v.repo, path: v.path };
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
    if (!isObject(r) || !isStr(r.url))
      return contract("each repo must have a url");
    return { url: r.url, dir: optStr(r, "dir") };
  });
}

function specOf(v: unknown): JobSpec {
  if (!isObject(v)) return contract("spec must be an object");
  if (!isJobKind(v.kind))
    return contract("spec.kind must be one of " + JOB_KINDS.join(", "));
  const a = v.agent;
  if (!isObject(a) || !isStr(a.login) || !isStr(a.name) || !isStr(a.email))
    return contract("spec.agent must be {login, name, email}");
  if (!isStr(v.session) || v.session === "")
    return contract("spec.session must be a string");
  if (v.transcripts !== undefined && v.transcripts !== false)
    return contract("spec.transcripts may only be false");
  return {
    kind: v.kind,
    agent: { login: a.login, name: a.name, email: a.email },
    session: v.session,
    ends: optStr(v, "ends"),
    resumes: optStr(v, "resumes"),
    native_id: optStr(v, "native_id"),
    goal: goalOf(v.goal),
    message: optStr(v, "message"),
    repos: reposOf(v.repos),
    by: optStr(v, "by"),
    transcripts: v.transcripts === false ? false : undefined,
  };
}

/** `POST /jobs`. */
function parseEnqueue(body: Json): EnqueueBody {
  if (!isInt(body.agentId)) return contract("agentId must be an id");
  if (!isInt(body.ownerId)) return contract("ownerId must be an id");
  return {
    spec: specOf(body.spec),
    agentId: body.agentId,
    ownerId: body.ownerId,
  };
}

function keptOf(v: unknown): readonly KeptWork[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 100)
    return contract("kept must be at most 100");
  return v.map((k: unknown) => {
    if (!isObject(k) || !isStr(k.repo))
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
    if (notes !== undefined && (!Array.isArray(notes) || !notes.every(isStr)))
      return contract("kept.notes must be strings");
    return {
      repo: k.repo,
      ref: optStr(k, "ref"),
      sha: optStr(k, "sha"),
      result,
      notes: notes === undefined ? undefined : notes.filter(isStr),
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
      swept.length > 100 ||
      !swept.every(
        (s: unknown) => isObject(s) && isInt(s.pid) && isStr(s.command),
      ))
  )
    return contract("swept must be at most 100 {pid, command}");
  const reclaimed = body.reclaimed;
  if (
    reclaimed !== undefined &&
    !(isObject(reclaimed) && isInt(reclaimed.bytes) && isStr(reclaimed.path))
  )
    return contract("reclaimed must be {bytes, path}");
  return {
    ok: body.ok,
    native_id: optStr(body, "native_id"),
    workdir: optStr(body, "workdir"),
    error: optStr(body, "error"),
    resumed: body.resumed === undefined ? undefined : body.resumed === true,
    why: optStr(body, "why"),
    kept: keptOf(body.kept),
    swept:
      swept === undefined
        ? undefined
        : swept.flatMap((s: unknown) =>
            isObject(s) && isInt(s.pid) && isStr(s.command)
              ? [{ pid: s.pid, command: s.command }]
              : [],
          ),
    reclaimed:
      reclaimed !== undefined &&
      isObject(reclaimed) &&
      isInt(reclaimed.bytes) &&
      isStr(reclaimed.path)
        ? { bytes: reclaimed.bytes, path: reclaimed.path }
        : undefined,
  };
}

function parseState(body: Json): "running" | "asleep" {
  return body.state === "running" || body.state === "asleep"
    ? body.state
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
  if (body.disk_free !== undefined && !isInt(body.disk_free))
    return contract("disk_free must be an integer");
  return {
    sessions: sessions.map((s: unknown) => {
      if (!isObject(s) || !isStr(s.session) || !isStr(s.agent))
        return contract("each session must carry session and agent");
      if (s.state !== "running" && s.state !== "asleep" && s.state !== "ended")
        return contract("a session's state must be running, asleep or ended");
      return {
        session: s.session,
        agent: s.agent,
        native_id: optStr(s, "native_id"),
        state: s.state,
        why: optStr(s, "why"),
      };
    }),
    folders: folders.map((f: unknown) => {
      if (!isObject(f) || !isStr(f.agent) || !isInt(f.bytes))
        return contract("each folder must carry agent and bytes");
      return { agent: f.agent, bytes: f.bytes };
    }),
    disk_free: isInt(body.disk_free) ? body.disk_free : undefined,
  };
}

export {
  keptOf,
  parseCapacity,
  parseDef,
  parseEnqueue,
  parseReport,
  parseResult,
  parseState,
  specOf,
};
