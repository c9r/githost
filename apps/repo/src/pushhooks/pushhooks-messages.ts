// A push's hooks verdict as commit reads it from RepoService's body: one that isn't one is 400
// `contract`. RepoService built it from the leaf's answers, already checked (pushhooks-check.ts);
// this holds the shape, so a stored registration is always one judge() can read.
import { HttpError } from "@githost/lib/http-error";
import {
  permissionsProblem,
  isHookEvent,
  scheduleProblem,
} from "@githost/hooks/types";
import type {
  Builtins,
  HookEvent,
  Outcome,
  RegisteredHook,
  Registration,
  Run,
  Schedule,
  StartPick,
} from "@githost/hooks/types";
import { BUILTIN, type RegistrationWrite, type Verdict } from "./pushhooks.ts";

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown, at: string): string =>
  typeof v === "string" ? v : contract(at + " must be a string");

const nullableStr = (v: unknown, at: string): string | null =>
  v === null ? null : str(v, at);

const bool = (v: unknown, at: string): boolean =>
  typeof v === "boolean" ? v : contract(at + " must be a boolean");

const list = <T>(
  v: unknown,
  at: string,
  f: (x: unknown, at: string) => T,
): T[] =>
  Array.isArray(v)
    ? v.map((x, i) => f(x, `${at}[${String(i)}]`))
    : contract(at + " must be a list");

const strings = (v: unknown, at: string): string[] => list(v, at, str);

const nullableStrings = (v: unknown, at: string): string[] | null =>
  v === null ? null : strings(v, at);

const OUTCOMES: readonly Outcome[] = [
  "pass",
  "refuse",
  "threw",
  "cut",
  "timeout",
  "skipped",
  "not-reached",
];

function event(v: unknown, at: string): HookEvent {
  return isHookEvent(v)
    ? v
    : contract(at + " must be an event a hook can have");
}

function start(v: unknown, at: string): string | StartPick {
  if (typeof v === "string") return v;
  if (!isRecord(v)) return contract(at + " must be a login or a pick");
  if ("assignee" in v)
    return { assignee: strings(v.assignee, at + ".assignee") };
  if ("reviewer" in v)
    return { reviewer: strings(v.reviewer, at + ".reviewer") };
  return contract(at + " must be {assignee} or {reviewer}");
}

function schedule(v: unknown, at: string): Schedule {
  if (!isRecord(v) || scheduleProblem(v.every, v.at) !== null)
    return contract(at + " must be {every, at}");
  return { every: v.every as Schedule["every"], at: str(v.at, at + ".at") };
}

function hook(v: unknown, at: string): RegisteredHook {
  if (!isRecord(v)) return contract(at + " must be an object");
  return {
    module: str(v.module, at + ".module"),
    name: str(v.name, at + ".name"),
    event: event(v.event, at + ".event"),
    ref: nullableStrings(v.ref, at + ".ref"),
    paths: nullableStrings(v.paths, at + ".paths"),
    content: bool(v.content, at + ".content"),
    partial: bool(v.partial, at + ".partial"),
    // Absent from one registered before push hooks could hear other work.
    work: v.work === true,
    catches: bool(v.catches, at + ".catches"),
    from: v.from === "anyone" ? "anyone" : null,
    // Lost here, a hook landed by a push starts no agent: its run says its matcher names none.
    ...(v.start === undefined ? {} : { start: start(v.start, at + ".start") }),
    ...(v.schedule === undefined
      ? {}
      : { schedule: schedule(v.schedule, at + ".schedule") }),
  };
}

function builtins(v: unknown, at: string): Builtins {
  if (!isRecord(v)) return contract(at + " must be an object");
  return { [BUILTIN]: nullableStrings(v[BUILTIN], `${at}.${BUILTIN}`) };
}

function permissions(v: unknown, at: string): Registration["permissions"] {
  if (v === null) return null;
  const problem = permissionsProblem(v);
  if (problem !== null) return contract(`${at}: ${problem}`);
  return v as Registration["permissions"];
}

function registration(v: unknown, at: string): Registration {
  if (!isRecord(v)) return contract(at + " must be an object");
  return {
    tree: str(v.tree, at + ".tree"),
    bundle: nullableStr(v.bundle, at + ".bundle"),
    hooks: list(v.hooks, at + ".hooks", hook),
    builtins: builtins(v.builtins, at + ".builtins"),
    permissions: permissions(v.permissions, at + ".permissions"),
  };
}

function registrationWrite(v: unknown, at: string): RegistrationWrite {
  if (!isRecord(v)) return contract(at + " must be an object");
  return {
    ref: str(v.ref, at + ".ref"),
    registration:
      v.registration === null
        ? null
        : registration(v.registration, at + ".registration"),
    code: nullableStr(v.code, at + ".code"),
  };
}

function run(v: unknown, at: string): Run {
  if (!isRecord(v)) return contract(at + " must be an object");
  const ms = v.ms;
  return {
    ref: str(v.ref, at + ".ref"),
    old: str(v.old, at + ".old"),
    new: str(v.new, at + ".new"),
    hook: str(v.hook, at + ".hook"),
    event: event(v.event, at + ".event"),
    outcome:
      OUTCOMES.find((o) => o === v.outcome) ??
      contract(at + ".outcome is not an outcome"),
    message: nullableStr(v.message, at + ".message"),
    ms:
      typeof ms === "number" && Number.isFinite(ms) && ms >= 0
        ? Math.round(ms)
        : contract(at + ".ms must be a duration"),
    bundle: nullableStr(v.bundle, at + ".bundle"),
  };
}

/** `hooks`: the verdict, or null (absent from an older RepoService, or nothing judged). */
function parseVerdict(v: unknown): Verdict | null {
  if (v === undefined || v === null) return null;
  if (!isRecord(v)) return contract("hooks must be an object or null");
  const by = v.judgedBy;
  return {
    judgedBy:
      by === null
        ? null
        : isRecord(by)
          ? {
              tree: str(by.tree, "hooks.judgedBy.tree"),
              bundle: nullableStr(by.bundle, "hooks.judgedBy.bundle"),
            }
          : contract("hooks.judgedBy must be an object or null"),
    refused: list(v.refused, "hooks.refused", (x, at) =>
      Array.isArray(x) && x.length === 2
        ? ([str(x[0], at + "[0]"), str(x[1], at + "[1]")] as const)
        : contract(at + " must be [ref, reason]"),
    ),
    lines: strings(v.lines, "hooks.lines"),
    runs: list(v.runs, "hooks.runs", run),
    registration:
      v.registration === null
        ? null
        : registrationWrite(v.registration, "hooks.registration"),
    registered: bool(v.registered, "hooks.registered"),
  };
}

export { parseVerdict };
