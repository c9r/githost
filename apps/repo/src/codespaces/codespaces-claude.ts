// The codespaces-claude aspect's wire types: the two places githost's own agent runtime reads a person's
// Claude credentials from codespace secrets (program projects/keys/notebooks/codespace-secrets.md).
//
// - The runtime credential: the agent owner's own CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY, at the
//   owner's account level, read by api on every spend so a rotation reaches running agents at their next call.
// - The login: REMOTE_CONTROL_CREDENTIALS_JSON, a person's user secret holding `.credentials.json`'s text, given
//   to one container start at a time under a lease, its refreshed pair written back by the holder. The lease's
//   rules are login-seed-1's (claude-login.md), moved onto the secret's row: the generation is its `version`.
//
// Only api calls these, on its own `codespaces-claude` claim, with the agent auth vouched for. Every box here is
// sealed to the engine's keys ring; nothing in this Worker opens one.
import * as Codespaces from "./codespaces.ts";

/** The runtime credential's names, in the order they're preferred. */
const RUNTIME_NAMES = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
type RuntimeName = (typeof RUNTIME_NAMES)[number];

/** The login's secret: githost's own name, since Claude Code has no variable for the login. */
const LOGIN_NAME = Codespaces.LOGIN_NAME;

/** How long a lease lasts without renewal: githostd renews it each minute while its session lives. */
const LEASE_MS = 5 * 60_000;

/** POST /codespaces/claude/runtime: for which agent, as auth named it. */
interface RuntimeAsk {
  readonly agentId: number;
}

/** Its answer: the credential's name and its box, or none at this level for this agent. */
interface Runtime {
  readonly runtime: { readonly name: RuntimeName; readonly box: string } | null;
  /** With none: one that's kept here, but that its person hasn't chosen this agent for. */
  readonly notChosen?: RuntimeName;
}

/**
 * POST /codespaces/claude/kept: whether `runtime` would answer that agent one, for auth to decide where its session
 * starts. Never the box.
 */
interface RuntimeKept {
  readonly kept: boolean;
  /** As Runtime's. */
  readonly notChosen?: RuntimeName;
}

/** POST /codespaces/claude/login/ask: the pair for a container start that hasn't had it, and the lease. */
interface LoginAsk {
  readonly agentId: number;
  readonly boot: string;
}

/** POST /codespaces/claude/login/hold: the start holding `generation`'s lease, still there, maybe with a refreshed pair. */
interface LoginHold {
  readonly agentId: number;
  readonly boot: string;
  readonly generation: number;
  /** A refreshed pair, sealed by the engine to this secret's context, and when it expires. */
  readonly put: { readonly box: string; readonly expiresAt: number } | null;
}

/** POST /codespaces/claude/login/release: the start `boot` lets go, if it holds it. */
interface LoginRelease {
  readonly agentId: number;
  readonly boot: string;
}

/** POST /codespaces/claude/login/refuse: this agent may no longer hold the login; any lease of its goes. */
interface LoginRefuse {
  readonly agentId: number;
}

/**
 * POST /codespaces/claude/login/carry: the login auth's old Claude store held, re-sealed by the engine to this
 * secret, kept only when the person hasn't set the secret already. Its generation carries over, and its lease
 * only when api found the holder may keep it.
 */
interface LoginCarry {
  readonly box: string;
  readonly expiresAt: number;
  readonly generation: number;
  readonly by: number;
  readonly holder: {
    readonly boot: string;
    readonly agentId: number;
    readonly until: number;
  } | null;
}

/** ask's answer. `held`: another start has it, until when (never who). `none`: no login is kept here. */
type LoginGiven =
  | {
      readonly kind: "given";
      readonly box: string;
      readonly generation: number;
      readonly until: number;
    }
  | { readonly kind: "held"; readonly until: number }
  | { readonly kind: "refused" }
  | { readonly kind: "none" };

/**
 * hold's answer. `reseeded`: its person set the login anew, given to the holder once; `lost`: the caller no
 * longer holds it; `gone`: no login is kept.
 */
type LoginHeld =
  | { readonly kind: "held"; readonly until: number; readonly kept: boolean }
  | {
      readonly kind: "reseeded";
      readonly box: string;
      readonly generation: number;
      readonly until: number;
    }
  | { readonly kind: "lost" }
  | { readonly kind: "gone" };

/** carry's answer: whether it was kept (false: the person's own secret was there already). */
interface LoginCarried {
  readonly carried: boolean;
}

export type {
  LoginAsk,
  LoginCarried,
  LoginCarry,
  LoginGiven,
  LoginHeld,
  LoginHold,
  LoginRefuse,
  LoginRelease,
  Runtime,
  RuntimeAsk,
  RuntimeKept,
  RuntimeName,
};
export { LEASE_MS, LOGIN_NAME, RUNTIME_NAMES };
