// The hooks Worker's three routes, as their callers and it agree on them (JSON in and out; program
// design/hooks-runtime.md). repo's push path calls them through client.ts; the hooks Worker loads
// the repository's register.ts beside the runtime (sandbox.ts) and returns what it answered,
// unchecked: repo checks every answer (the gateway's pushhooks/check.ts), never trusting it.
//
// Additive only across deploys (carrier.md, "How a route changes shape"): a field is added, never
// renamed or retyped, and a reader ignores what it doesn't know.
import type { SandboxInput, SandboxPushedInput } from "./types.ts";

/** Which repository's register.ts, and its code: the Loader caches by key, bundle and runtime. */
export interface HooksBundle {
  /** The repository's stable key (its id): part of the Loader's cache id. */
  readonly key: string;
  /** register.ts's blob id: a new one loads a new isolate. */
  readonly bundle: string;
  /** register.ts, stripped to JavaScript. Sent each call; only a cold load reads it. */
  readonly code: string;
}

export type RegisterRequest = HooksBundle;

export interface PushRequest extends HooksBundle {
  readonly input: SandboxInput;
}

export interface PushedRequest extends HooksBundle {
  readonly input: SandboxPushedInput;
}

/** Why a call didn't run: hooks off on this instance, the wall clock, or the Loader or runtime failing. */
export type NotRun = "off" | "timeout" | "threw";

/** What a route answers, always 200 with one of these: a call that didn't run says why. */
export type HooksAnswer =
  | {
      readonly ran: true;
      /** The runtime's answer, as it gave it: the caller checks it. */
      readonly result: unknown;
      /** The call, isolate start included, timed in this Worker (the isolate's clock stands still). */
      readonly ms: number;
    }
  | {
      readonly ran: false;
      readonly why: NotRun;
      readonly message: string;
      readonly ms: number;
    };

/** The routes, by path. */
export const ROUTES = {
  register: "/register",
  push: "/push",
  pushed: "/pushed",
} as const;

/** The wall clock a call gets, Loader start included, before it's answered as timed out. */
export const HOOKS_WALL_MS = 5_000;

/** Each hook isolate's limits: CPU only, and no subrequests (it has no network anyway). */
export const HOOK_LIMITS = { cpuMs: 50, subRequests: 0 };

/**
 * Why hooks didn't run on an instance that turned them off (its `hooks` flag leaves the Worker
 * Loader unbound): registered hooks are skipped and recorded, a new register.ts is refused.
 */
export const HOOKS_OFF = "hooks are off on this instance";
