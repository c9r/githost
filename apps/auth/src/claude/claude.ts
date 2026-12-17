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

/**
 * What the engine sends with every login call (claude-login.md): CLAUDE_LOGIN's digest, its `claudeAiOauth` sealed,
 * and when that expires. Another digest than the row's re-seeds.
 */
interface ClaudeLoginSeed {
  readonly seed: string;
  readonly box: string;
  readonly expiresAt: number;
}

/** POST /claude-login: the pair for a container start that hasn't had it, and the lease. */
interface ClaudeLoginAsk {
  readonly seed: ClaudeLoginSeed;
  readonly boot: string;
}

/** PUT /claude-login: a refreshed pair, sealed, from the container start holding `generation`'s lease. */
interface ClaudeLoginPut {
  readonly seed: ClaudeLoginSeed;
  readonly boot: string;
  readonly generation: number;
  readonly box: string;
  readonly expiresAt: number;
}

/** POST /claude-login/lease: the container start holding `generation`'s lease, still there. */
interface ClaudeLoginRenew {
  readonly seed: ClaudeLoginSeed;
  readonly boot: string;
  readonly generation: number;
}

/** POST /claude-login's answer. `held`: someone else has it, until when (never who). */
type ClaudeLoginGiven =
  | {
      readonly kind: "given";
      readonly box: string;
      readonly generation: number;
      readonly until: number;
    }
  | { readonly kind: "held"; readonly until: number }
  | { readonly kind: "refused" };

/** A lease call's answer: `lost` when the caller no longer holds it (another generation, or another holder). */
type ClaudeLoginHeld =
  | { readonly kind: "held"; readonly until: number; readonly kept: boolean }
  | { readonly kind: "lost" }
  | { readonly kind: "refused" };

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
      /** The key, sealed to the engine; null for the engine's own token (runsOnToken). */
      readonly box: string | null;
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

/** A sealed box, at most, in characters: a pair is a few hundred bytes, and a box base64url's a little more. */
const MAX_BOX = 16_384;

const contract = (message: string): HttpError =>
  new HttpError({ status: 400, type: "contract", message });

const isTime = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

const isBox = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= MAX_BOX;

/** The seed every login call carries: {seed: sha256 hex, box, expiresAt}. */
function seedOf(v: unknown): ClaudeLoginSeed {
  const part = (name: string): unknown => Reflect.get(Object(v), name);
  const [seed, box, expiresAt] = [part("seed"), part("box"), part("expiresAt")];
  if (
    typeof seed !== "string" ||
    !/^[0-9a-f]{64}$/.test(seed) ||
    !isBox(box) ||
    !isTime(expiresAt)
  )
    throw contract(
      "seed: {seed, box, expiresAt}, CLAUDE_LOGIN as the engine sealed it",
    );
  return { seed, box, expiresAt };
}

const generationOf = (v: unknown): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1)
    throw contract("generation: the lease's, as the pair was given");
  return v;
};

/** A container start's id, as the engine made it: a UUID. */
function bootOf(v: unknown): string {
  if (typeof v !== "string" || !/^[0-9a-f-]{36}$/.test(v))
    throw contract("boot: the container start's id");
  return v;
}

/** POST /claude-login's body: {seed, boot}. */
function parseLoginAsk(body: unknown): ClaudeLoginAsk {
  return {
    seed: seedOf(Reflect.get(Object(body), "seed")),
    boot: bootOf(Reflect.get(Object(body), "boot")),
  };
}

/** DELETE /claude-login/lease's body: {boot}. */
function parseLoginRelease(body: unknown): { readonly boot: string } {
  return { boot: bootOf(Reflect.get(Object(body), "boot")) };
}

/** PUT /claude-login's body: {seed, boot, generation, box, expiresAt}. */
function parseLoginPut(body: unknown): ClaudeLoginPut {
  const part = (name: string): unknown => Reflect.get(Object(body), name);
  const [box, expiresAt] = [part("box"), part("expiresAt")];
  if (!isBox(box) || !isTime(expiresAt))
    throw contract(
      "{box, expiresAt}: the refreshed pair, sealed, and when it expires",
    );
  return {
    seed: seedOf(part("seed")),
    boot: bootOf(part("boot")),
    generation: generationOf(part("generation")),
    box,
    expiresAt,
  };
}

/** POST /claude-login/lease's body: {seed, boot, generation}. */
function parseLoginRenew(body: unknown): ClaudeLoginRenew {
  return {
    seed: seedOf(Reflect.get(Object(body), "seed")),
    boot: bootOf(Reflect.get(Object(body), "boot")),
    generation: generationOf(Reflect.get(Object(body), "generation")),
  };
}

export type {
  ClaudeKeyAnswer as KeyAnswer,
  ClaudeKeyBody as KeyBody,
  ClaudeKeyGiven as KeyGiven,
  ClaudeKeyKind as KeyKind,
  ClaudeKeyRow as KeyRow,
  ClaudeKeyView as KeyView,
  ClaudeSpend as Spend,
  ClaudeCall as Call,
  ClaudeLoginAsk as LoginAsk,
  ClaudeLoginGiven as LoginGiven,
  ClaudeLoginHeld as LoginHeld,
  ClaudeLoginHolding as LoginHolding,
  ClaudeLoginPut as LoginPut,
  ClaudeLoginRenew as LoginRenew,
  ClaudeLoginRow as LoginRow,
  ClaudeLoginSeed as LoginSeed,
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
  parseLoginAsk,
  parseLoginPut,
  parseLoginRelease,
  parseLoginRenew,
  runsOnToken,
};
