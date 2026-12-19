// The claude aspect's wire types: the Claude API key a person or an organization gives githost, which
// its agents run on in githost's containers. The account pays Anthropic for it directly. auth keeps
// it sealed to the engine Worker and can't read it back, so nothing answers it: a view says only that
// there is one, which kind, who gave it, and when.
//
// The other kind is a Claude subscription's long-lived token (`claude setup-token`), which only the
// instance's own administrators may give, for their own agents. Anthropic asks that nobody else keep
// a subscriber's sign-in ("developers may not collect, store, or intermediate Claude.ai credentials
// or session tokens"; program projects/product/notebooks/claude-keys.md), and an administrator's
// subscription on githost they run is theirs on their own machines.

import { HttpError } from "@githost/lib/http-error";

/** A key, at most, in characters: Anthropic's are about 110. */
const MAX_CLAUDE_KEY = 512;
/** An Anthropic API key: printable ASCII with no space, as a header carries it. */
const CLAUDE_KEY = /^sk-ant-[\x21-\x7e]+$/;
/** A Claude subscription's token, which api.anthropic.com doesn't take as an API key. */
const CLAUDE_OAUTH = /^sk-ant-o[ar]t/;

/** Which a key is: an Anthropic API key, or a subscription's token. */
type ClaudeKeyKind = "key" | "token";
/** Anthropic's API, the one place a real key is sent. */
const ANTHROPIC = "https://api.anthropic.com";
/**
 * A key nobody could take for a real one, as the engine's MADE_UP: what a stand-in for Claude is sent.
 * A made-up token is `sk-ant-oat01-stand-in-…`.
 */
const MADE_UP = /^(?:sk-ant-(?:oat01-)?)?stand-in-/;

/** What a key's box is bound to (lib's sealed-box.ts): its use, and the account it's kept at. */
function boxContext(accountId: number): string {
  return "claude-key a" + String(accountId);
}

/** What a login's box is bound to: the owner's claude.ai sign-in, at this account, never a key. */
function loginContext(accountId: number): string {
  return "claude-login a" + String(accountId);
}

/** How long a lease on the login lasts without renewal: githostd renews it each minute while its session lives. */
const LEASE_MS = 5 * 60_000;

/** POST /claude-login/standing: with `carry`, what's needed to move the old store's login; `boot`, the caller's start. */
interface ClaudeLoginStandingAsk {
  readonly carry: boolean;
  readonly boot: string | null;
}

/**
 * The old store's login, sealed under the Claude ring (context `claude-login a<owner>`), for the engine to re-seal into
 * its person's secret: its generation carries over, and its lease only to the caller's own start that holds it.
 */
interface ClaudeLoginCarry {
  readonly box: string;
  readonly expiresAt: number;
  readonly generation: number;
  readonly holder: {
    readonly boot: string;
    readonly agentId: number;
    readonly until: number;
  } | null;
}

/**
 * POST /claude-login/standing's answer: whether the container's agent may hold its person's login now. `agent` on a
 * refusal names the agent and its person when it's this account's, so its lease there can be let go.
 */
type ClaudeLoginStanding =
  | {
      readonly may: true;
      readonly agentId: number;
      readonly personId: number;
      /** Whether this account's old store still holds a login to carry. */
      readonly old: boolean;
      readonly carry: ClaudeLoginCarry | null;
    }
  | {
      readonly may: false;
      readonly agent: {
        readonly agentId: number;
        readonly personId: number;
      } | null;
    };

/**
 * GET /claude-login's answer, for the account's own people: whether the sign-in is kept here, and which agent
 * holds its lease now, until when. Never anything of the pair.
 */
interface ClaudeLoginHolding {
  readonly kept: boolean;
  readonly holder: { readonly agentId: number; readonly until: number } | null;
}

/** ClaudeLogin's row (a type, so it's a SQL row). */
type ClaudeLoginRow = {
  readonly accountId: number;
  readonly box: string;
  readonly expiresAt: number;
  readonly seed: string;
  readonly generation: number;
  /** The container start holding the lease, and its agent. */
  readonly holder: string | null;
  readonly holderAgent: number | null;
  readonly leaseUntil: number | null;
  readonly updatedAt: number;
};

/**
 * Whether `accountId` is the one whose agents run on the operator's own Claude sign-in token: an
 * operator running their own agents on their own deployment (CLAUDE_TOKEN_ACCOUNT, unset otherwise).
 * The engine Worker has the token as a secret; nothing here does.
 */
function runsOnToken(setting: string, accountId: number): boolean {
  return setting !== "" && setting === String(accountId);
}

/**
 * Whether this instance runs agents in its containers (AGENT_CONTAINERS). Off, no key is taken, no
 * start picks a container, and no container may call Claude, the operator's token included.
 */
function containersOn(setting: string): boolean {
  return setting === "on";
}

/** PUT /claude-key. */
interface ClaudeKeyBody {
  readonly key: string;
}

/** PUT /claude-key's body as read: the key, and which kind it is. */
interface ClaudeKeyGiven extends ClaudeKeyBody {
  readonly kind: ClaudeKeyKind;
}

/** The key as its account sees it: never the key. */
interface ClaudeKeyView {
  readonly kind: ClaudeKeyKind;
  readonly addedBy: number;
  readonly addedAt: number;
}

/** GET /claude-key. */
interface ClaudeKeyAnswer {
  readonly key: ClaudeKeyView | null;
  /** Whether a key given here would run agents: this instance runs containers and can keep a key. */
  readonly containers: boolean;
  /** Whether the caller may give a subscription's token: a site administrator, where keys are kept. */
  readonly tokens: boolean;
}

type ClaudeKeyRow = {
  readonly accountId: number;
  readonly box: string;
  readonly kind: ClaudeKeyKind;
  readonly addedBy: number;
  readonly addedAt: number;
};

/**
 * POST /claude/spend's answer: may this agent call Claude now, and with whose key. It's asked for
 * every call, so a key removed, or an agent revoked, stops at its next. A refusal's `message` is what
 * the agent's session shows. A spent budget is refused here too, once containers' spend is counted.
 */
type ClaudeSpend =
  | {
      readonly may: true;
      readonly ownerId: number;
      /** The agent the claim names: which of its owner's credentials are for it is the keys object's to say. */
      readonly agentId: number;
      /**
       * The old store's key, sealed to the engine; null for the engine's own token (runsOnToken). api prefers the
       * owner's codespace secret (CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY) to either; until cs-2b removes
       * them, they're the fallback, so no agent stops before its owner sets one.
       */
      readonly box: string | null;
      /** There's neither: what the agent hears if its owner has no codespace secret either. */
      readonly noKey?: string;
      /** The budget that let the call go, and takes what it costs; null: no call was named. */
      readonly budgetId: number | null;
    }
  | { readonly may: false; readonly why: string; readonly message: string };

/**
 * POST /claude/spend's body, for a message call: the id its use is counted under. Without one (a
 * container's start, a token count) nothing will be spent.
 */
interface ClaudeCall {
  readonly call: string;
}

/** A container start's id, as the engine made it: a UUID. */
function bootOf(v: unknown): string {
  if (typeof v !== "string" || !/^[0-9a-f-]{36}$/.test(v))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "boot: the container start's id",
    });
  return v;
}

/** POST /claude-login/standing's body: {carry, boot}. */
function parseLoginStanding(body: unknown): ClaudeLoginStandingAsk {
  const carry: unknown = Reflect.get(Object(body), "carry");
  const boot: unknown = Reflect.get(Object(body), "boot");
  return {
    carry: carry === true,
    boot: boot === undefined || boot === null ? null : bootOf(boot),
  };
}

/**
 * GET /claude, for the account's own people: whether this instance runs agents in its containers and, with `?agent=`,
 * whether that agent could run there now. Never anything of the credential but the name of one that isn't for it.
 */
interface ClaudeHere {
  readonly containers: boolean;
  /** null: no agent was named, or this instance runs no containers. */
  readonly credential:
    | { readonly state: "kept" | "none" }
    | { readonly state: "not-chosen"; readonly secret: string }
    | null;
}

export type {
  ClaudeHere as Here,
  ClaudeKeyAnswer as KeyAnswer,
  ClaudeKeyBody as KeyBody,
  ClaudeKeyGiven as KeyGiven,
  ClaudeKeyKind as KeyKind,
  ClaudeKeyRow as KeyRow,
  ClaudeKeyView as KeyView,
  ClaudeSpend as Spend,
  ClaudeCall as Call,
  ClaudeLoginCarry as LoginCarry,
  ClaudeLoginHolding as LoginHolding,
  ClaudeLoginRow as LoginRow,
  ClaudeLoginStanding as LoginStanding,
  ClaudeLoginStandingAsk as LoginStandingAsk,
};
export {
  ANTHROPIC,
  MADE_UP,
  CLAUDE_KEY,
  CLAUDE_OAUTH,
  MAX_CLAUDE_KEY,
  boxContext,
  containersOn,
  LEASE_MS,
  loginContext,
  parseLoginStanding,
  runsOnToken,
};
