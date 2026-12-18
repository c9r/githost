// What comes back from the hooks leaf, checked: main's gateway pushhooks/check.ts, unchanged (program
// project/hooks issues/stranger-safety-review.md). register.ts shares its isolate with the runtime (sandbox.ts),
// so it can patch any builtin the runtime uses (Array.prototype.map, String.prototype.slice, …)
// and answer anything at all. The runtime's caps and shapes are a courtesy to honest code; the
// repo holds them here, and nothing the sandbox answers is trusted further than this file says.
import {
  isHookEvent,
  MODS_PERMISSIONS,
  type ModsPermissions,
  permissionsProblem,
  scheduleProblem,
  startProblem,
  type StartPick,
  type Effect,
  type Outcome,
  EFFECT_CAPS,
  type RegisteredHook,
  type Registration,
  type Verdict,
} from "@githost/hooks/types";

/** As sandbox.ts holds them for honest code. */
export const LOG_LINES = 20;
export const LOG_CHARS = 200;
export const MESSAGE_CHARS = 2000;
/** A hook's name, and one ref glob, at most. */
export const NAME_CHARS = 100;
export const REF_GLOB_CHARS = 256;
/**
 * Ref globs' characters over the whole registration, at most: matching costs this × the ref's
 * length per update (push.ts refMatches), so the cost is fixed whatever register.ts asks.
 */
export const REF_GLOBS_TOTAL = 4096;
/** Ref globs per hook, and path globs, at most (as push.ts MAX_GLOBS). */
const GLOBS = 32;
const MATCHERS = 64;
/** Names githost speaks with itself: a hook can't take one. */
const RESERVED = new Set(["githost", "keep-comments", "register.ts"]);
const RAN: readonly Outcome[] = ["pass", "refuse", "threw", "not-reached"];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const globs = (v: unknown, max: number, what: string): string | null => {
  if (v === null) return null;
  if (!Array.isArray(v)) return `${what} is null or a list`;
  if (v.length > GLOBS) return `${what} has at most ${GLOBS} globs`;
  for (const g of v as unknown[])
    if (typeof g !== "string" || g === "" || g.length > max)
      return `${what}: each glob is a string of 1 to ${max} characters`;
  return null;
};

/** A checked start, copied: a login, or a pick's globs as a new list. */
const startCopy = (v: string | StartPick): string | StartPick =>
  typeof v === "string"
    ? v
    : "assignee" in v
      ? { assignee: [...v.assignee] }
      : { reviewer: [...v.reviewer] };

/** One registered hook's problem, or null. */
function hookProblem(h: unknown): string | null {
  if (!isObject(h)) return "a hook isn't an object";
  if (
    typeof h.name !== "string" ||
    h.name === "" ||
    h.name.length > NAME_CHARS ||
    RESERVED.has(h.name)
  )
    return `a hook's name is 1 to ${NAME_CHARS} characters, and not githost, keep-comments or register.ts`;
  // None since the rename (migration 0004), which stored the old ones as `push`.
  if (h.event === "pushed")
    return `${h.name}: a hook that refuses pushes is now on("pre-receive", …), and one that reacts to them is on("push", …)`;
  if (!isHookEvent(h.event))
    return `${h.name}: githost has no such event for a hook`;
  // Absent from one registered before issues could be reacted to.
  if (h.from !== undefined && h.from !== null && h.from !== "anyone")
    return `${h.name}: from is "anyone" or left out`;
  if (h.start !== undefined) {
    if (h.event === "pre-receive")
      return `${h.name}: a hook that judges a push starts no agent`;
    // The sandbox answers a pick's globs as a list.
    const p =
      typeof h.start === "string" ||
      (isObject(h.start) &&
        Object.values(h.start).every((v) => Array.isArray(v)))
        ? startProblem(h.event, h.start)
        : "start: {assignee: globs} or {reviewer: globs}";
    if (p !== null) return `${h.name}: ${p}`;
  }
  if (h.event === "schedule") {
    const s = isObject(h.schedule)
      ? scheduleProblem(h.schedule.every, h.schedule.at)
      : 'on("schedule", {every, at?}, …) says when';
    if (s !== null) return `${h.name}: ${s}`;
  } else if (h.schedule !== undefined)
    return `${h.name}: only a schedule hook has every and at`;
  const r =
    globs(h.ref, REF_GLOB_CHARS, `${h.name}: ref`) ??
    globs(h.paths, 1024, `${h.name}: paths`);
  if (r !== null) return r;
  // Absent from a leaf deployed before push hooks could hear other work: false.
  if (h.work !== undefined && typeof h.work !== "boolean")
    return `${h.name}: work is true or false`;
  if (h.work === true && h.event !== "push")
    return `${h.name}: only a push hook hears the other work on its paths (work: true)`;
  for (const k of ["content", "partial", "catches"] as const)
    if (typeof h[k] !== "boolean") return `${h.name}: ${k} is true or false`;
  return null;
}

/**
 * The hooks register() answered, checked and copied field by field (nothing else carried), or why
 * they can't be registered.
 */
export function checkRegistered(
  got: unknown,
):
  | {
      hooks: Omit<RegisteredHook, "module">[];
      permissions: ModsPermissions | null;
    }
  | { error: string } {
  if (!isObject(got)) return { error: "the runtime answered nothing" };
  if (typeof got.error === "string")
    return { error: got.error.slice(0, MESSAGE_CHARS) };
  if (!Array.isArray(got.hooks))
    return { error: "the runtime answered no list of hooks" };
  // A few past MATCHERS are let through to push.ts, whose refusal says how to combine them.
  if (got.hooks.length > 4 * MATCHERS)
    return { error: `at most ${MATCHERS} hooks` };
  const names = new Set<string>();
  const out: Omit<RegisteredHook, "module">[] = [];
  for (const h of got.hooks as unknown[]) {
    const p = hookProblem(h);
    if (p !== null) return { error: p };
    const x = h as RegisteredHook;
    if (names.has(x.name)) return { error: `two hooks are named ${x.name}` };
    names.add(x.name);
    out.push({
      name: x.name,
      event: x.event,
      ref: x.ref === null ? null : [...x.ref],
      paths: x.paths === null ? null : [...x.paths],
      content: x.content,
      partial: x.partial,
      work: x.work === true,
      catches: x.catches,
      from: x.from === "anyone" ? "anyone" : null,
      ...(x.start === undefined ? {} : { start: startCopy(x.start) }),
      ...(x.schedule === undefined
        ? {}
        : { schedule: { every: x.schedule.every, at: x.schedule.at } }),
    });
  }
  const total = out.reduce(
    (n, h) => n + (h.ref ?? []).reduce((m, g) => m + g.length, 0),
    0,
  );
  if (total > REF_GLOBS_TOTAL)
    return {
      error: `ref globs come to ${total} characters; at most ${REF_GLOBS_TOTAL} over every hook`,
    };
  if (got.permissions === undefined) return { hooks: out, permissions: null };
  const p = permissionsProblem(got.permissions);
  if (p !== null) return { error: p };
  // Copied name by name, so nothing else the sandbox put there is kept.
  const given = got.permissions as ModsPermissions;
  const permissions = Object.fromEntries(
    MODS_PERMISSIONS.map((k) => [k, given[k] ?? "none"]),
  );
  return { hooks: out, permissions };
}

/** A stored registration's problem (one written before these checks), or null. */
export function registrationProblem(reg: Registration): string | null {
  if (!Array.isArray(reg.hooks) || reg.hooks.length > 4 * MATCHERS)
    return "its hooks aren't a list";
  const names = new Set<string>();
  for (const h of reg.hooks) {
    const p = hookProblem(h);
    if (p !== null) return p;
    if (names.has(h.name)) return `two hooks are named ${h.name}`;
    names.add(h.name);
  }
  const kc: unknown = isObject(reg.builtins)
    ? reg.builtins["keep-comments"]
    : undefined;
  if (kc !== null && globs(kc, 1024, "keep-comments") !== null)
    return "builtins: keep-comments isn't a list of globs";
  return null;
}

export interface CheckedRef {
  verdict: Verdict;
  runs: {
    hook: string;
    outcome: Outcome;
    message: string | null;
    ms: number;
  }[];
  logs: string[];
}

/** Control characters (a terminal's escapes) reach the pusher as U+FFFD; newlines are kept in messages. */
const control = (c: number) =>
  (c <= 0x1f && c !== 0x09 && c !== 0x0a) || (c >= 0x7f && c <= 0x9f);
const clean = (s: string) => {
  let out = "";
  for (let i = 0; i < s.length; i++)
    out += control(s.charCodeAt(i)) ? "\ufffd" : s.charAt(i);
  return out;
};

const message = (v: unknown): string | null =>
  typeof v === "string" ? clean(v.slice(0, MESSAGE_CHARS)) : null;

/**
 * The runtime's answer for `ref`, whose matched hooks are `names`: a refusal stands for one of
 * them or for `builtin` (else for register.ts), its runs name only them, and logs and messages keep the runtime's
 * caps. null: no usable answer for the ref (the caller refuses, failing closed).
 */
export function checkRef(
  got: unknown,
  ref: string,
  names: readonly string[],
  maxMs: number,
  /** A built-in beneath the hooks (keep-comments), whose refusal the runtime passes on by name. */
  builtin: string | null = null,
): CheckedRef | null {
  if (!Array.isArray(got)) return null;
  const r: unknown = (got as unknown[]).find(
    (x) => isObject(x) && x.ref === ref,
  );
  if (!isObject(r)) return null;
  let verdict: Verdict = null;
  if (r.verdict !== null) {
    if (!isObject(r.verdict)) return null;
    const refuse = message(r.verdict.refuse);
    const by = r.verdict.by;
    verdict = {
      refuse: refuse === null || refuse === "" ? "refused" : refuse,
      by:
        typeof by === "string" && (names.includes(by) || by === builtin)
          ? by
          : "register.ts",
    };
  }
  const runs: CheckedRef["runs"] = [];
  const seen = new Set<string>();
  for (const x of Array.isArray(r.runs) ? (r.runs as unknown[]) : []) {
    if (runs.length >= names.length) break;
    if (!isObject(x) || typeof x.hook !== "string") continue;
    if (!names.includes(x.hook) || seen.has(x.hook)) continue;
    if (!RAN.includes(x.outcome as Outcome)) continue;
    seen.add(x.hook);
    const ms = typeof x.ms === "number" && Number.isFinite(x.ms) ? x.ms : 0;
    runs.push({
      hook: x.hook,
      outcome: x.outcome as Outcome,
      message: message(x.message),
      ms: Math.max(0, Math.min(maxMs, Math.round(ms))),
    });
  }
  const logs: string[] = [];
  for (const l of Array.isArray(r.logs) ? (r.logs as unknown[]) : []) {
    // One more than LOG_LINES: the line sandbox.ts adds when a run logged more.
    if (logs.length > LOG_LINES) break;
    if (typeof l === "string")
      logs.push(clean(l.slice(0, LOG_CHARS).replace(/[\r\n]+/g, " ")));
  }
  return { verdict, runs, logs };
}

// ---- reactions ----

/** A login as githost names accounts and agents (an agent's `owner/name` too). */
const LOGIN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,98}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,98})?$/;

export interface CheckedReaction {
  hook: string;
  outcome: Outcome;
  message: string | null;
  ms: number;
  effects: Effect[];
}

/** One effect checked against EFFECT_CAPS: the effect, or why not (the hook's run then fails). */
function effectOf(v: unknown): Effect | string {
  if (!isObject(v)) return "an effect isn't an object";
  if (v.kind === "notify") {
    const to = v.to;
    if (!Array.isArray(to) || to.length === 0)
      return "$.notify: to is a list of logins";
    if (to.length > EFFECT_CAPS.recipients)
      return `$.notify: at most ${EFFECT_CAPS.recipients} recipients a notice`;
    if (!to.every((l) => typeof l === "string" && LOGIN.test(l)))
      return "$.notify: a recipient isn't a login";
    if (
      typeof v.text !== "string" ||
      v.text === "" ||
      v.text.length > EFFECT_CAPS.textChars
    )
      return `$.notify: the text is 1 to ${EFFECT_CAPS.textChars} characters`;
    if (
      typeof v.key !== "string" ||
      v.key === "" ||
      v.key.length > EFFECT_CAPS.keyChars
    )
      return `$.notify: key is 1 to ${EFFECT_CAPS.keyChars} characters`;
    return {
      kind: "notify",
      to: [...new Set(to as string[])],
      text: clean(v.text.replace(/[\r\n]+/g, " ")),
      key: clean(v.key),
    };
  }
  if (v.kind === "comment") {
    const on = v.on;
    if (!isObject(on)) return "$.comment: on is {pull: n} or {issue: n}";
    const n = on.pull ?? on.issue;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1)
      return "$.comment: on is {pull: n} or {issue: n}";
    if (
      typeof v.body !== "string" ||
      v.body === "" ||
      v.body.length > EFFECT_CAPS.commentChars
    )
      return `$.comment: the body is 1 to ${EFFECT_CAPS.commentChars} characters`;
    return {
      kind: "comment",
      on: on.pull !== undefined ? { pull: n } : { issue: n },
      body: clean(v.body),
    };
  }
  if (v.kind === "start") {
    const { goal } = v;
    if (
      goal !== null &&
      (typeof goal !== "number" || !Number.isSafeInteger(goal) || goal < 1)
    )
      return "$.start: goal is an issue's number";
    if (
      typeof v.message !== "string" ||
      v.message === "" ||
      v.message.length > EFFECT_CAPS.startChars
    )
      return `$.start: the message is 1 to ${EFFECT_CAPS.startChars} characters`;
    const { agent } = v;
    if (
      agent !== undefined &&
      (typeof agent !== "string" ||
        agent.length > 200 ||
        !LOGIN.test(agent) ||
        !agent.includes("/"))
    )
      return "$.start: agent is an agent's whole login";
    return {
      kind: "start",
      ...(agent === undefined ? {} : { agent }),
      goal,
      message: clean(v.message),
    };
  }
  return "an effect is a notice, a comment or a start";
}

/**
 * The reactions' answer, checked: a run for each of `names` (the hooks that matched, in
 * order), and only for them. A hook whose answer is missing or malformed, or whose effects break
 * a cap, fails ("threw", naming why) and does nothing; nothing is cut.
 */
export function checkReactions(
  got: unknown,
  names: readonly string[],
  maxMs: number,
): { runs: CheckedReaction[]; logs: string[] } {
  const r = isObject(got) ? got : {};
  const answered = new Map<string, Record<string, unknown>>();
  for (const x of Array.isArray(r.runs) ? (r.runs as unknown[]) : []) {
    if (answered.size >= names.length) break;
    if (!isObject(x) || typeof x.hook !== "string") continue;
    if (names.includes(x.hook) && !answered.has(x.hook))
      answered.set(x.hook, x);
  }
  const runs = names.map((hook): CheckedReaction => {
    const x = answered.get(hook);
    const failed = (why: string): CheckedReaction => ({
      hook,
      outcome: "threw",
      message: why,
      ms: 0,
      effects: [],
    });
    if (x === undefined)
      return failed(message(r.error) ?? "the hooks gave no answer for it");
    const ms =
      typeof x.ms === "number" && Number.isFinite(x.ms)
        ? Math.max(0, Math.min(maxMs, Math.round(x.ms)))
        : 0;
    if (x.outcome !== "pass")
      return { ...failed(message(x.message) ?? "threw"), ms };
    const list = Array.isArray(x.effects) ? (x.effects as unknown[]) : [];
    const notices = list.filter((e) => isObject(e) && e.kind === "notify");
    if (notices.length > EFFECT_CAPS.notices)
      return {
        ...failed(
          `$.notify: at most ${EFFECT_CAPS.notices} notices a reaction`,
        ),
        ms,
      };
    const starts = list.filter((e) => isObject(e) && e.kind === "start");
    if (starts.length > EFFECT_CAPS.starts)
      return { ...failed("$.start: one start a reaction"), ms };
    if (list.length - notices.length - starts.length > EFFECT_CAPS.comments)
      return {
        ...failed(
          `$.comment: at most ${EFFECT_CAPS.comments} comments a reaction`,
        ),
        ms,
      };
    const effects: Effect[] = [];
    for (const e of list) {
      const c = effectOf(e);
      if (typeof c === "string") return { ...failed(c), ms };
      effects.push(c);
    }
    return { hook, outcome: "pass", message: null, ms, effects };
  });
  const logs: string[] = [];
  for (const l of Array.isArray(r.logs) ? (r.logs as unknown[]) : []) {
    if (logs.length >= LOG_LINES) break;
    if (typeof l === "string")
      logs.push(clean(l.slice(0, LOG_CHARS).replace(/[\r\n]+/g, " ")));
  }
  return { runs, logs };
}
