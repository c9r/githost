// The Claude key an account's agents run on in githost's containers (program design picture
// key-claude.html; auth's claude aspect), as Settings › Where agents run reads and writes it: a
// person's or an organization's, on auth's claude client with the viewer's seal. auth checks it with
// Anthropic before keeping it, seals it to the engine, and never answers it, so nothing here can show
// it again: the key goes from the form to giveClaudeKey and nowhere else.
//
// Bounds, in subrequests: readClaudeKey 2 (auth's answer, then the giver's name when there's a key);
// giveClaudeKey 1 (auth, which calls Anthropic itself); removeClaudeKey 1. The claude.ai sign-in Remote Control runs
// on (auth's claude-login, for an administrator's own agents): readRemoteSignIn 2 (auth's answer, then the names of
// who set it and which agent holds it); setRemoteSignIn 1; forgetRemoteSignIn 1. Neither is ever read back.

import * as ClaudeClient from "@githost/auth/claude-client";
import { namedByIds, reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";

/** Whether this githost runs agents in its containers, and the key they'd run on, if any. Never the key. */
export interface ClaudeKey {
  /** Off (AGENT_CONTAINERS isn't on here), nothing about a key is shown or asked for. */
  readonly containers: boolean;
  readonly key: {
    /** An Anthropic API key, or a subscription's token (`claude setup-token`), which only an administrator gives. */
    readonly kind: "key" | "token";
    readonly addedBy: string | null;
    readonly addedAt: number;
  } | null;
  /** Whether the viewer may paste a subscription's token: this githost's administrator. */
  readonly tokens: boolean;
}

const access = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

/** The account's key, as its members may see it: whether there is one, who gave it and when. */
export async function readClaudeKey(
  s: Services,
  accountId: number,
): Promise<ClaudeKey> {
  const answer = await s.withSeal(async (on) => {
    s.budget.spend("auth claude key");
    return ClaudeClient.getKey(await access(s, on), { accountId });
  });
  if (answer.key === null)
    return { containers: answer.containers, key: null, tokens: answer.tokens };
  s.budget.spend("directory giver's name");
  const named = await namedByIds(reads((await s.env()).directory), [
    answer.key.addedBy,
  ]);
  return {
    containers: answer.containers,
    tokens: answer.tokens,
    key: {
      kind: answer.key.kind,
      addedBy: named.accounts.get(answer.key.addedBy)?.login ?? null,
      addedAt: answer.key.addedAt,
    },
  };
}

/** The claude.ai sign-in Remote Control runs on, as its people see it: never the sign-in. */
export interface RemoteSignIn {
  readonly kept: boolean;
  readonly setBy: string | null;
  readonly setAt: number | null;
  /** The agent holding it now (`owner/name`), and until when its lease runs; null: none. */
  readonly holder: {
    readonly agent: string | null;
    readonly until: number;
  } | null;
}

/** The account's sign-in for Remote Control: who set it and when, and which agent holds it. */
export async function readRemoteSignIn(
  s: Services,
  accountId: number,
): Promise<RemoteSignIn> {
  const held = await s.withSeal(async (on) => {
    s.budget.spend("auth claude login");
    return ClaudeClient.loginHolding(await access(s, on), { accountId });
  });
  if (!held.kept)
    return { kept: false, setBy: null, setAt: null, holder: null };
  s.budget.spend("directory sign-in's names");
  const named = await namedByIds(reads((await s.env()).directory), [
    held.setBy,
    ...(held.holder === null ? [] : [held.holder.agentId]),
  ]);
  return {
    kept: true,
    setBy: named.accounts.get(held.setBy)?.login ?? null,
    setAt: held.setAt,
    holder:
      held.holder === null
        ? null
        : {
            agent: named.agents.get(held.holder.agentId)?.login ?? null,
            until: held.holder.until,
          },
  };
}

/**
 * Set the sign-in, `.credentials.json`'s text as pasted, in place of the one before: auth seals it at once and checks
 * who may (an administrator who is the account, or an owner of its organization). The agent holding it takes the new
 * one at its next renewal.
 */
export async function setRemoteSignIn(
  s: Services,
  accountId: number,
  login: string,
): Promise<void> {
  await s.withSeal(async (on) => {
    s.budget.spend("auth set claude login");
    return ClaudeClient.setLogin(await access(s, on), { accountId }, { login });
  });
}

/** Forget it: the agent holding it ends its Remote Control session at its next renewal. */
export async function forgetRemoteSignIn(
  s: Services,
  accountId: number,
): Promise<void> {
  await s.withSeal(async (on) => {
    s.budget.spend("auth forget claude login");
    return ClaudeClient.forgetLogin(await access(s, on), { accountId });
  });
}

/** Give the account's agents a key, or replace the one there. auth checks it with Anthropic first. */
export async function giveClaudeKey(
  s: Services,
  accountId: number,
  key: string,
): Promise<void> {
  await s.withSeal(async (on) => {
    s.budget.spend("auth give claude key");
    return ClaudeClient.putKey(await access(s, on), { accountId }, { key });
  });
}

/** Forget it: those agents' next call to Claude is refused. */
export async function removeClaudeKey(
  s: Services,
  accountId: number,
): Promise<void> {
  await s.withSeal(async (on) => {
    s.budget.spend("auth remove claude key");
    return ClaudeClient.removeKey(await access(s, on), { accountId });
  });
}

/** Why a key wasn't kept, as the person reads it beside the field. `away`: try again, nothing was wrong with it. */
export interface ClaudeRefusal {
  readonly why: string;
  readonly away: boolean;
}

/**
 * auth's refusal of a key in the person's words (design-head's), or undefined for anything that isn't
 * one, which the page lets through as an error. auth's messages never repeat the key; these don't use them,
 * except a stand-in's, which names what it takes.
 */
export function claudeRefusal(
  e: unknown,
  owner: { readonly login: string; readonly org: boolean },
): ClaudeRefusal | undefined {
  if (!(e instanceof HttpError)) return undefined;
  switch (e.type) {
    case "subscription-token":
      return {
        why: "That’s a Claude subscription’s sign-in, and githost can’t keep one: Anthropic asks that you sign in to Claude only through its own flow, so githost never holds the token. Paste an Anthropic API key from Claude Console instead.",
        away: false,
      };
    case "key-refused":
      return {
        why: "Anthropic doesn’t accept this key. It may have been revoked or mistyped. Paste it again, or make a new one.",
        away: false,
      };
    case "anthropic-away":
      return {
        why: "Anthropic didn’t answer, so the key wasn’t saved. Try again in a minute.",
        away: true,
      };
    case "no-containers":
      return {
        why: "This githost doesn’t run agents itself, so it takes no Claude key.",
        away: false,
      };
    case "invalid":
      return {
        why: e.message.includes("stand-in")
          ? "This githost talks to a stand-in for Claude, so it takes only a made-up key, starting sk-ant-stand-in-."
          : "That isn’t an Anthropic API key. Those start sk-ant-, and you make one at Anthropic.",
        away: false,
      };
    default:
      if (e.status === 403)
        return {
          why: owner.org
            ? `Only ${owner.login}’s owners can give it a Claude key.`
            : "Sign in yourself to do this. A token isn’t enough to give a Claude key.",
          away: false,
        };
      return undefined;
  }
}

/** What a POST to the Claude key's section came to: back to the page, or the form again with why. */
export type ClaudePosted =
  | { readonly redirect: string }
  | {
      readonly refused: ClaudeRefusal;
      readonly status: number;
      /** Which section's form it was: the key's, or the sign-in's. */
      readonly section: "key" | "login";
    };

/**
 * The sections' actions (`claude-key`: give or replace; `claude-remove`; `claude-login`: set the sign-in;
 * `claude-login-forget`), or undefined for a POST that's someone else's on the page. What happened goes back in the
 * address as a code, never words.
 */
export async function claudePost(
  s: Services,
  owner: { readonly id: number; readonly login: string; readonly org: boolean },
  here: string,
  form: FormData,
): Promise<ClaudePosted | undefined> {
  const action = form.get("action");
  if (action === "claude-login-forget") {
    await forgetRemoteSignIn(s, owner.id);
    return { redirect: `${here}?did=claude-login-forgotten#claude-login` };
  }
  if (action === "claude-login") {
    const typed = form.get("login");
    const login = typeof typed === "string" ? typed.trim() : "";
    if (login === "")
      return {
        refused: {
          why: "Paste the contents of Claude Code’s .credentials.json here.",
          away: false,
        },
        status: 422,
        section: "login",
      };
    try {
      await setRemoteSignIn(s, owner.id, login);
    } catch (e) {
      if (!(e instanceof HttpError) || (e.status !== 422 && e.status !== 403))
        throw e;
      return {
        refused: {
          why:
            e.status === 403
              ? "Only this githost’s administrators keep a Claude sign-in, their own, for their own agents."
              : "That isn’t Claude Code’s sign-in. Paste the whole of .credentials.json, with claudeAiOauth in it.",
          away: false,
        },
        status: e.status,
        section: "login",
      };
    }
    return { redirect: `${here}?did=claude-login-saved#claude-login` };
  }
  if (action === "claude-remove") {
    await removeClaudeKey(s, owner.id);
    return { redirect: `${here}?did=claude-removed#claude` };
  }
  if (action !== "claude-key") return undefined;
  const typed = form.get("key");
  const key = typeof typed === "string" ? typed.trim() : "";
  if (key === "")
    return {
      refused: { why: "Paste the key from Anthropic here.", away: false },
      status: 422,
      section: "key",
    };
  try {
    await giveClaudeKey(s, owner.id, key);
  } catch (e) {
    const refused = claudeRefusal(e, owner);
    if (refused === undefined) throw e;
    return {
      refused,
      status: e instanceof HttpError ? e.status : 422,
      section: "key",
    };
  }
  return { redirect: `${here}?did=claude-saved#claude` };
}
