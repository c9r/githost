// A repository's `.githost/register.ts` (program projects/hooks) registers hooks that run,
// sandboxed: inside a push, which they can refuse, or when something has happened. Named
// `pushhooks` apart from webhooks, which they need none of.
// The types every piece shares: the engine's answer, the stored registration, a run's record.
import {
  WEBHOOK_EVENTS,
  type WebhookActionName,
  type WebhookEventName,
} from "@githost/github-shapes/webhooks";

/** Something that happened: a webhook's event, or one of its actions (`issues.labeled`). */
export type HappenedName = WebhookEventName | WebhookActionName;

/**
 * The events a hook can register for. `pre-receive`: before a ref moves; pass or refuse. The rest
 * are what githost's webhooks are sent, by the same names: something happened, and the hook acts
 * through `$`, off the queue, at least once, as whoever landed register.ts (program projects/hooks
 * notebooks/mods.md). `issues` hears every action, `issues.labeled` that one. `schedule`: nothing
 * happened, it's time (`every` hour, day or week, `at` a UTC time), as whoever landed register.ts.
 */
export type HookEvent = "pre-receive" | "schedule" | HappenedName;
export const EVENTS: readonly string[] = [
  "pre-receive",
  "schedule",
  ...Object.entries(WEBHOOK_EVENTS).flatMap(([event, actions]) => [
    event,
    ...actions.map((a) => `${event}.${a}`),
  ]),
];

/** Whether `v` is an event a hook can register for. */
export const isHookEvent = (v: unknown): v is HookEvent =>
  typeof v === "string" && EVENTS.includes(v);

/** Whether `h` reacts to `event`: `issues.labeled`, and so `issues`. */
export const reactsTo = (h: RegisteredHook, event: string): boolean =>
  h.event === event || h.event === event.split(".")[0];

/** A registered hook's matcher and identity, as stored (register.ts runs once to collect them). */
export interface RegisteredHook {
  /** The module that registered it: `register.ts` (later: installed modules, each its own identity). */
  module: string;
  /** Its name: the matcher's `name`, else the function's, else `<event>#<n>`; unique in the module. */
  name: string;
  event: HookEvent;
  /** Refs it covers (exact names or globs, `*` within a segment, `**` across); null: every branch. */
  ref: string[] | null;
  /** Globs from the root it covers; null: every path (and updates that change none). */
  paths: string[] | null;
  /** Wants the old and new text of the paths it covers. */
  content: boolean;
  /** Judges part of a push: sees what was cut instead of the push being refused for it. */
  partial: boolean;
  /** A `push` hook's: hears `e.work`, the other work changing the paths the push changed. */
  work: boolean;
  /** Has a `.catch` handler. */
  catches: boolean;
  /**
   * "anyone": react to what people who can't write here do too. Null: only to what someone who can
   * write did.
   */
  from: "anyone" | null;
  /**
   * The agent its `$.start` starts: named outside the function, so whoever merges the file can see
   * whom it starts without running it. A login, or the event's assignee or requested reviewer among
   * the agents its globs match (StartPick). Absent: it starts none.
   */
  start?: string | StartPick | undefined;
  /** A `schedule` hook's: when it runs. Absent for every other event. */
  schedule?: Schedule | undefined;
}

/** How often a `schedule` hook runs: an hour at the shortest (program#361). */
export type Every = "hour" | "day" | "week";
export const EVERY: readonly Every[] = ["hour", "day", "week"];

/**
 * When a `schedule` hook runs, in UTC: `every` hour at `at` ":MM", or every day, or every Monday, at
 * `at` "HH:MM". Stored with `at` filled in (":00", "00:00") when register.ts left it out.
 */
export interface Schedule {
  every: Every;
  at: string;
}

const HOUR_AT = /^:([0-5][0-9])$/;
const DAY_AT = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;

/**
 * Why `every` and `at` aren't a schedule, or null. Said again inside the sandbox (which ships as
 * source); this is repo's check of what the sandbox answered.
 */
export function scheduleProblem(every: unknown, at: unknown): string | null {
  if (every !== "hour" && every !== "day" && every !== "week")
    return 'every: "hour", "day" or "week"';
  if (every === "hour")
    return typeof at === "string" && HOUR_AT.test(at)
      ? null
      : 'at: for every: "hour", the minute past it, as ":15"';
  return typeof at === "string" && DAY_AT.test(at)
    ? null
    : `at: for every: "${every}", a UTC time, as "07:00"`;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** 1970-01-05, a Monday, at 00:00 UTC: where weeks are counted from. */
const MONDAY_MS = 4 * DAY_MS;

/** When `s` is next due after `after` (ms), strictly: a run that's late isn't run twice. */
export function nextDue(s: Schedule, after: number): number {
  const hm = s.every === "hour" ? HOUR_AT.exec(s.at) : DAY_AT.exec(s.at);
  const h = s.every === "hour" ? 0 : Number(hm?.[1] ?? 0);
  const m = Number((s.every === "hour" ? hm?.[1] : hm?.[2]) ?? 0);
  const offset = h * HOUR_MS + m * MINUTE_MS;
  const [period, origin] =
    s.every === "hour"
      ? [HOUR_MS, 0]
      : s.every === "day"
        ? [DAY_MS, 0]
        : [7 * DAY_MS, MONDAY_MS];
  const base = origin + offset;
  return base + (Math.floor((after - base) / period) + 1) * period;
}

/**
 * A start whose agent the event names: one of the subject's assignees, or of a pull request's
 * requested reviewers, that is an agent whose login one of `globs` matches (`owner/*`, `*` within a
 * segment). The globs put the widest set it can start on the page.
 */
export type StartPick =
  | { readonly assignee: readonly string[] }
  | { readonly reviewer: readonly string[] };

/** A start glob: `owner/name`, each side a login's characters or `*`. */
export const START_GLOB = /^[\w.*-]{1,99}\/[\w.*-]{1,99}$/;
/** The most globs one start matcher lists. */
export const START_GLOBS = 20;

/** The events whose subject is an issue or a pull request: what `{assignee}` can start from. */
export const ASSIGNEE_EVENTS: readonly string[] = [
  "issues",
  "issue_comment",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
];
/** The events whose subject can be a pull request: what `{reviewer}` can start from. */
export const REVIEWER_EVENTS: readonly string[] = ASSIGNEE_EVENTS.filter(
  (e) => e !== "issues",
);

/**
 * Why a matcher's `start` can't be registered for `event`, or null. Said again inside the sandbox
 * (which ships as source); this is repo's check of what the sandbox answered.
 */
export function startProblem(event: string, start: unknown): string | null {
  const login = /^[A-Za-z0-9][\w.-]{0,98}\/[A-Za-z0-9][\w.-]{0,98}$/;
  if (typeof start === "string")
    return login.test(start)
      ? null
      : start === "assignee" || start === "reviewer"
        ? `start: "${start}" says which agents nowhere: list them, as start: {${start}: "owner/*"}`
        : "start is one agent's whole login, its owner's name first: \"ines/fixer\", or {assignee: globs} or {reviewer: globs}";
  if (typeof start !== "object" || start === null || Array.isArray(start))
    return "start is one agent's whole login, its owner's name first: \"ines/fixer\", or {assignee: globs} or {reviewer: globs}";
  const keys = Object.keys(start);
  const [by] = keys;
  if (keys.length !== 1 || (by !== "assignee" && by !== "reviewer"))
    return "start: {assignee: globs} or {reviewer: globs}, one of them";
  const v = (start as Record<string, unknown>)[by];
  const list = typeof v === "string" ? [v] : Array.isArray(v) ? v : null;
  if (
    list === null ||
    list.length === 0 ||
    list.length > START_GLOBS ||
    !list.every((g) => typeof g === "string" && START_GLOB.test(g))
  )
    return `start: {${by}: globs}: one to ${String(START_GLOBS)} agents' logins, each side a name or *: "acme/*"`;
  const base = event.split(".")[0] ?? "";
  if (!(by === "assignee" ? ASSIGNEE_EVENTS : REVIEWER_EVENTS).includes(base))
    return by === "assignee"
      ? `start: {assignee}: ${event} isn't about an issue or a pull request, which is where assignees are`
      : `start: {reviewer}: ${event} isn't about a pull request, which is where review requests are`;
  return null;
}

/** Whether `login` (an agent's `owner/name`) is one `glob` matches: whole, case aside. */
export function startGlobMatches(glob: string, login: string): boolean {
  const re = glob
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${re}$`, "i").test(login);
}

/** githost's own hooks, switched on by `.githost/config`'s `builtins:` (globs from the root). */
export interface Builtins {
  "keep-comments": string[] | null;
}

/** The repository's registration, from its default branch's `.githost/`. */
/** What register.ts may declare for its mods (`export const permissions`), as a workflow declares its token's. */
export const MODS_PERMISSIONS = ["contents", "issues", "pull_requests"] as const;
export type ModsPermissions = Readonly<
  Partial<Record<(typeof MODS_PERMISSIONS)[number], "read" | "write" | "none">>
>;
/** What a register.ts that declares none gives its mods: all a mod can do. */
export const MODS_DEFAULT_PERMISSIONS: ModsPermissions = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
};

/** Why `v` isn't a `permissions` register.ts may declare; null: it is. */
export function permissionsProblem(v: unknown): string | null {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return 'permissions is an object, as {issues: "write"}';
  for (const [k, level] of Object.entries(v)) {
    if (!(MODS_PERMISSIONS as readonly string[]).includes(k))
      return `permissions: a mod can be given ${MODS_PERMISSIONS.join(", ")}, not ${k.slice(0, 40)}`;
    if (level !== "read" && level !== "write" && level !== "none")
      return `permissions: ${k} is "read", "write" or "none"`;
  }
  return null;
}

export interface Registration {
  /** The `.githost` tree it was made from. */
  tree: string;
  /** register.ts's blob id; null: no register.ts (built-ins only). */
  bundle: string | null;
  hooks: RegisteredHook[];
  builtins: Builtins;
  /** What register.ts declares its mods may do, the rest being none; null: it declares nothing. */
  permissions: ModsPermissions | null;
}

/**
 * A registration the push makes, written with its CAS (null: `.githost/` removed). `code` null with
 * the stored bundle unchanged keeps the stored code (a config-only change).
 */
export interface RegistrationWrite {
  ref: string;
  registration: Registration | null;
  code: string | null;
}

export type Outcome =
  | "pass"
  | "refuse"
  | "threw"
  | "cut"
  | "timeout"
  | "skipped"
  | "not-reached";

/** One hook's run on one ref update, as githost witnessed it. */
export interface Run {
  ref: string;
  old: string;
  new: string;
  hook: string;
  event: HookEvent;
  outcome: Outcome;
  message: string | null;
  ms: number;
  bundle: string | null;
  /** What set it off, when that's no ref update: then `ref`, `old` and `new` are empty. */
  cause?: RunCause | undefined;
  /** About a release that was a draft: shown only to those who can write here. */
  draft?: boolean | undefined;
}

/**
 * Why something githost did for someone happened: an event in a repository, what it was about, and
 * who did it. A session a workflow starts records the same, and a wake could ("this comment, by
 * ines"), so nothing in it is a hook's own.
 */
export interface RunCause {
  /** The event, as GitHub names it: `issues.labeled`. */
  event: string;
  /** What it was about: `{type: "issue", id: "12"}`, `{type: "release", id: "v1.0"}`. */
  subject: { type: string; id: string };
  /** Who did it, by id and by the login they had. */
  by: { accountId: number; login: string };
}

/** What a push hands the Repo DO about its hooks: every run, and the registration it makes. */
export interface PushHooksWrite {
  agent: string;
  runs: Run[];
  registration?: RegistrationWrite | undefined;
}

// ---- the engine's answer (crates/engine/src/pushhooks.rs) ----

export interface EngineChange {
  path: string;
  status: "A" | "M" | "D" | "R";
  from?: string | undefined;
  old_oid?: string | undefined;
  new_oid?: string | undefined;
  /** The matchers (indices into the spec sent) that cover it. */
  m: number[];
  old?: string | undefined;
  new?: string | undefined;
  omitted?: "size" | "total" | "unreadable" | undefined;
  binary?: boolean | undefined;
}

export interface EngineRefChanges {
  ref: string;
  changes: EngineChange[];
  /** Matchers some of whose paths were left out. */
  cut?: number[] | undefined;
}

/** `.githost/config` as config.rs parses it. */
export type EngineConfig =
  | { error: string }
  | {
      keys: Record<string, unknown>;
      builtins?: Record<string, unknown> | undefined;
      warnings?: string[] | undefined;
    };

export interface EngineGithost {
  ref: string;
  tree?: string | undefined;
  outside: boolean;
  /** register.ts: its blob, and its TypeScript (stripped here, on registering) or why not. */
  register?:
    | { oid: string; source?: string | undefined; error?: string | undefined }
    | undefined;
  config?: EngineConfig | undefined;
}

export interface EngineHooks {
  refs?: EngineRefChanges[] | undefined;
  githost?: EngineGithost | undefined;
}

// ---- what a hook sees (docs/using/mods.md) ----

export interface HookChange {
  path: string;
  status: "A" | "M" | "D" | "R";
  /** A rename's old path. */
  from?: string;
  oldOid?: string;
  newOid?: string;
  /** The text before (D, M, R), for a hook with `content: true`, within the caps. */
  old?: string;
  /** The text after (A, M, R). */
  new?: string;
  /** A side that isn't text. */
  binary?: true;
  /** A side left out over a cap (a `partial` hook only; any other is refused before it runs). */
  omitted?: "size" | "total" | "unreadable";
}

/** What a `pre-receive` hook judges. */
export interface PreReceiveEvent {
  event: "pre-receive";
  ref: string;
  old: string;
  new: string;
  pusher: { name: string; kind: string };
  changes: HookChange[];
  /** Some changes this hook covers were left out (a `partial` hook only). */
  truncated: boolean;
}

/** A layer's answer: pass (`undefined`), or refuse with a message the pusher reads. */
export type Verdict = { refuse: string; by: string } | null;

/** One ref the sandbox judges. */
export interface SandboxRef {
  ref: string;
  old: string;
  new: string;
  /** The changes any of `hooks` covers. */
  changes: EngineChange[];
  /** The hooks (by index) some of whose changes were left out. */
  cut: number[];
  /** Indices of the registered hooks that matched, in registration order. */
  hooks: number[];
  /** The built-ins' verdict, computed natively: what `next` resolves to beneath the program's hooks. */
  builtin: Verdict;
}

export interface SandboxInput {
  pusher: { name: string; kind: string };
  refs: SandboxRef[];
}

export interface SandboxRefResult {
  ref: string;
  verdict: Verdict;
  runs: {
    hook: string;
    outcome: Outcome;
    message: string | null;
    ms: number;
  }[];
  logs: string[];
}

export type SandboxRegisterResult =
  | {
      hooks: Omit<RegisteredHook, "module">[];
      /** register.ts's `export const permissions`, unchecked; absent: it has none. */
      permissions?: unknown;
    }
  | { error: string };

// ---- reactions: what happened, and what a hook does about it ----

/** What a hook can ask githost to do, returned as data and checked by repo. */
export type Effect =
  | {
      kind: "notify";
      /** Logins to tell: at most EFFECT_CAPS.recipients. */
      to: string[];
      /** What the hook says (one line). */
      text: string;
      /** The hook's key for what it's about: repeated notices with one key replace each other. */
      key: string;
    }
  | {
      kind: "comment";
      /** A pull request's or a database issue's number. */
      on: { pull: number } | { issue: number };
      body: string;
    }
  | {
      /**
       * Start the agent the hook's matcher names (RegisteredHook.start). A login matcher's is never
       * said here; a StartPick's may be, as `agent`, to choose among several the event names.
       */
      kind: "start";
      /** With a StartPick: which of the agents the event names; absent: the only one. */
      agent?: string;
      /** The issue it works on, by number; null: none. */
      goal: number | null;
      /** What the hook tells it. */
      message: string;
    };

/** The caps on a reaction's effects: past one, `$` throws naming it (nothing is cut). */
export const EFFECT_CAPS = {
  recipients: 50,
  notices: 5,
  comments: 3,
  starts: 1,
  startChars: 4000,
  commentChars: 8192,
  textChars: 500,
  keyChars: 100,
} as const;

/** An open pull request a `push` hook sees (`e.pulls`): one from its ref, or into it. */
export interface PushedPull {
  number: number;
  title: string;
  /** Branch names, as GitHub's pull request `head.ref` and `base.ref` say them. */
  head: string;
  base: string;
  draft: boolean;
}

/** The most open pull requests a `push` event lists. */
export const PUSHED_PULLS = 20;

/**
 * Other work a `push` hook with `work: true` sees (`e.work`): a live branch here, or an open pull
 * request's head, changing paths this push changed, as the overlap index holds it.
 */
export interface PushedWork {
  /** The full ref: `refs/heads/<branch>` or `refs/pull/<n>/head`. */
  ref: string;
  /** The branch's name; null for refs/pull/<n>/head. */
  branch: string | null;
  /** Its open pull request here; null when it has none. */
  pull: number | null;
  /** The login of whoever last pushed it; null when no account did. */
  by: string | null;
  /** The paths it shares with this push, sorted, at most PUSHED_WORK_PATHS. */
  paths: string[];
  /** How many more shared paths there are past `paths`. */
  more: number;
  /** When it was last pushed, ISO 8601. */
  pushed_at: string;
}

/** The most other work a `push` event lists, and the shared paths it names for each. */
export const PUSHED_WORK = 20;
export const PUSHED_WORK_PATHS = 20;

/** What a `push` hook with `work: true` is handed: `e.work`, and whether there was more than fits. */
export interface PushedWorkList {
  work: PushedWork[];
  truncated: boolean;
}

/** Something that happened, for the hooks that react to it. */
export interface SandboxEventInput {
  /** The event, with its action when it has one: `issues.labeled`, `push`. */
  event: string;
  /** What it's about, briefly: a notice's key when the hook gives none. */
  key: string;
  /** The webhook's body for it, as githost's webhooks send it. */
  payload: Record<string, unknown>;
  /** Indices of the registered hooks that matched. */
  hooks: number[];
  /** What one hook sees beside `payload`, by its index: a `schedule` hook's own `schedule` and `due_at`. */
  each?: Record<string, Record<string, unknown>> | undefined;
  /** A push's: the changes any of `hooks` covers, and which of them some were left out for. */
  changes?: EngineChange[] | undefined;
  cut?: number[] | undefined;
  /** A push's other work on its paths, by the index of each hook with `work: true` that it's for. */
  work?: Record<number, PushedWorkList> | undefined;
}

/** The reactions' answer. */
export interface SandboxEventResult {
  runs: {
    hook: string;
    outcome: Outcome;
    message: string | null;
    ms: number;
    effects: Effect[];
  }[];
  logs: string[];
  /** register.ts itself threw: every hook fails with this. */
  error?: string;
}
