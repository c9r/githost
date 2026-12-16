// Push hooks (program project/hooks): a repository's `.githost/register.ts` registers hooks that
// run, sandboxed, inside a push and can refuse it. Named `pushhooks` apart from webhooks (src/hooks/).
// The types every piece shares: the engine's answer, the stored registration, a run's record.

/** What can happen to an issue, under the names GitHub's `issues` webhook gives it. */
export const ISSUE_ACTIONS = [
  "opened",
  "edited",
  "closed",
  "reopened",
  "labeled",
  "unlabeled",
  "assigned",
  "unassigned",
  "milestoned",
  "demilestoned",
  "locked",
  "unlocked",
] as const;
export type IssueAction = (typeof ISSUE_ACTIONS)[number];

/**
 * The events a hook can register for. `push`: before the ref moves; pass or refuse. `pushed`:
 * after it moved, from the queue, at least once; act through `$` (notebooks/pushed.md). `issues`:
 * something happened to an issue, `issues.labeled` that one thing; acts as `pushed` does, off the
 * queue, as whoever landed register.ts (notebooks/workflows.md).
 */
export type IssueEventName = "issues" | `issues.${IssueAction}`;
export type HookEvent = "push" | "pushed" | IssueEventName;
export const EVENTS: readonly HookEvent[] = [
  "push",
  "pushed",
  "issues",
  ...ISSUE_ACTIONS.map((a) => `issues.${a}` as const),
];

/** Whether `h` reacts to `event`: `issues.labeled`, and so `issues`. */
export const reactsTo = (h: RegisteredHook, event: string): boolean =>
  h.event === event || h.event === event.split(".")[0];

/** A registered hook's matcher and identity, as stored (register.ts runs once to collect them). */
export interface RegisteredHook {
  /** The module that registered it: `register.ts` (later: installed modules, each its own identity). */
  module: string;
  /** Its name: the matcher's `name`, else the function's, else `push#<n>`; unique in the module. */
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
  /** Has a `.catch` handler. */
  catches: boolean;
  /**
   * An `issues` hook's: "anyone", to react to what people who can't write here do too. Null: only
   * to what someone who can write did.
   */
  from: "anyone" | null;
}

/** githost's own hooks, switched on by `.githost/config`'s `builtins:` (globs from the root). */
export interface Builtins {
  "keep-comments": string[] | null;
}

/** The repository's registration, from its default branch's `.githost/`. */
export interface Registration {
  /** The `.githost` tree it was made from. */
  tree: string;
  /** register.ts's blob id; null: no register.ts (built-ins only). */
  bundle: string | null;
  hooks: RegisteredHook[];
  builtins: Builtins;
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
}

/**
 * Why something githost did for someone happened: an event in a repository, what it was about, and
 * who did it. A session a workflow starts records the same, and a wake could ("this comment, by
 * ines"), so nothing in it is a hook's own.
 */
export interface RunCause {
  /** The event, as GitHub names it: `issues.labeled`. */
  event: string;
  /** What it was about. */
  subject: { kind: "issue"; number: number };
  /** Who did it, by id and by the login they had; null: githost itself. */
  by: { accountId: number; login: string } | null;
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

// ---- what a hook sees (docs/using/hooks.md) ----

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

export interface PushEvent {
  event: "push";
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
    }
  | { error: string };

// ---- `pushed` reactions (program project/hooks notebooks/pushed.md) ----

/** What a `pushed` hook can ask githost to do, returned as data and checked in the gateway. */
export type Effect =
  | {
      kind: "notify";
      /** Logins to tell: at most PUSHED_CAPS.recipients. */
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
    };

/** The caps on a reaction's effects: past one, `$` throws naming it (nothing is cut). */
export const PUSHED_CAPS = {
  recipients: 50,
  notices: 5,
  comments: 3,
  commentChars: 8192,
  textChars: 500,
  keyChars: 100,
} as const;

export interface PushedEvent {
  event: "pushed";
  ref: string;
  old: string;
  new: string;
  pusher: { name: string; kind: string };
  /** The ref log's sequence of the update: what retries of one reaction share. */
  seq: number;
  changes: HookChange[];
  truncated: boolean;
  /** Open pull requests from the ref (`head`) or into it (`base`), newest first, at most PUSHED_PULLS. */
  pulls: PushedPull[];
}

/** An open pull request a `pushed` hook sees: one from its ref, or into it. */
export interface PushedPull {
  number: number;
  title: string;
  /** Branch names, as GitHub's pull request `head.ref` and `base.ref` say them. */
  head: string;
  base: string;
  draft: boolean;
}

/** The most open pull requests a `pushed` event lists. */
export const PUSHED_PULLS = 20;

export interface SandboxPushedInput {
  pusher: { name: string; kind: string };
  ref: string;
  old: string;
  new: string;
  seq: number;
  changes: EngineChange[];
  /** Indices of the registered `pushed` hooks that matched. */
  hooks: number[];
  pulls: PushedPull[];
}

/** What an `issues` hook reacts to: GitHub's `issues` webhook payload, as githost's webhooks send it. */
export interface SandboxEventInput {
  /** The event with its action: `issues.labeled`. */
  event: string;
  /** The issue's number: a notice's key when the hook gives none. */
  number: number;
  payload: Record<string, unknown>;
  /** Indices of the registered hooks that matched. */
  hooks: number[];
}

/** A reaction's answer, `pushed`'s and an issue's alike. */
export interface SandboxPushedResult {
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

/**
 * The actor a `pushed` hook's own writes and notices carry: no account can have it (`[` isn't in
 * a login). Its notices carry the pusher as `by` (events/notify.ts names it as the actor's owner).
 */
export const HOOK_ACTOR = "register.ts[hook]";
