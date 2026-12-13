// Push hooks (program project/hooks): a repository's `.githost/register.ts` registers hooks that
// run, sandboxed, inside a push and can refuse it. Named `pushhooks` apart from webhooks (src/hooks/).
// The types every piece shares: the engine's answer, the stored registration, a run's record.

/** The events a hook can register for. `push`: before the ref moves; pass or refuse. */
export type HookEvent = "push";
export const EVENTS: readonly HookEvent[] = ["push"];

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
