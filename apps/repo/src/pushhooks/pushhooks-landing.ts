// Whom a register.ts's hooks act for (docs/using/mods.md, "Who a workflow acts as"): whoever landed
// it on the default branch. A hook runs with no one pushing, so what it may do is what that account
// may do here now, and never more than the credential it landed the file with let it (canStill). The
// act that landed it is recorded in the transaction that registers the file.
import * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import { type Answer as CanAnswer, canStill } from "../repo/can.ts";
import type { Registration } from "@githost/hooks/types";
import type { Action } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import { HttpError } from "@githost/lib/http-error";

/** Why a file landed with this credential can't comment, whoever it was; null: it can. */
function cannotComment(act: Acts.Def): string | null {
  return Acts.mayWrite(act, "issues")
    ? null
    : "register.ts was put in place with a token without issues: write, so its hooks on events can't comment: push or merge it again with one that has it";
}

/**
 * Why a file landed with this credential couldn't have its hooks start an agent, whoever it was; null:
 * it could. As auth's requireFullCredential judges one: a person's or an agent's own, with no limits of
 * a token's, and never a connector's. An agent's grant is auth's to ask about, as it stands then.
 */
function cannotStart(act: Acts.Def): string | null {
  const { kind, limited, scopes, refs, paths } = act.credential;
  if (act.accountId === null)
    return "githost doesn't know who put register.ts in place: change it and push or merge it again";
  if (kind === "connector")
    return "register.ts was put in place through a connected app, which can't start an agent: push or merge it again signed in, or with a full-access token";
  if (kind === "signed-in" || kind === "session" || kind === "browser")
    return null;
  if (kind !== "token")
    return "register.ts was put in place with no one's own credential, so its hooks can't start an agent: push or merge it again signed in, or with a full-access token";
  if (limited === false) return null;
  const narrowed = scopes !== null || refs.length > 0 || paths.length > 0;
  if (limited === undefined && !narrowed) return null;
  // An agent's grant narrows its act too, so one recorded before `limited` says nothing of its token.
  return limited === undefined && act.ownerId !== null
    ? "githost didn't record whether the token register.ts was put in place with could start an agent: change it and push or merge it again"
    : "register.ts was put in place with a fine-grained token, which can't start an agent: push or merge it again signed in, or with a full-access token";
}

/** cannotComment, for whoever just landed `reg`, when it has hooks that could. */
function landingNote(reg: Registration | null, act: Acts.Def): string | null {
  return reg !== null && reg.hooks.some((h) => h.event !== "pre-receive")
    ? cannotComment(act)
    : null;
}

const nameOf = (act: Acts.Def): string =>
  act.login ?? `account ${String(act.accountId)}`;

/**
 * What can() answers whoever landed the file for `action` here now, or why they may not; a failure
 * that may pass is thrown (1).
 */
async function landerMay(
  access: Repo.ContextAccess,
  act: Acts.Def,
  action: Action,
  params: { readonly ref?: string } = {},
): Promise<CanAnswer | { readonly refused: string; readonly stopped?: true }> {
  if (act.accountId === null)
    return {
      refused:
        "githost doesn't know who put register.ts in place: change it and push or merge it again",
    };
  try {
    return await canStill(access, act, action, params);
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return error.type === "agent-stopped"
        ? { refused: error.message, stopped: true }
        : { refused: error.message };
    throw error;
  }
}

/**
 * What `landing` lets the file's comments be written with: whoever landed it, where they still have
 * access of their own. On a public repository anyone may comment, and a file never goes on speaking
 * as someone who was removed (1). Else why not, for the hook's run.
 */
async function commenter(
  access: Repo.ContextAccess,
  landing: Acts.Id,
): Promise<CanAnswer | { readonly refused: string }> {
  const act = ActsSql.select(access.context.sql, landing);
  const cannot = act.accountId === null ? null : cannotComment(act);
  if (cannot !== null) return { refused: cannot };
  const answer = await landerMay(access, act, "issues:write");
  if (act.accountId === null) return answer;
  const refused =
    "refused" in answer
      ? answer.refused
      : answer.inside
        ? null
        : "no longer has access of their own";
  return refused === null
    ? answer
    : {
        refused: `${nameOf(act)} put register.ts in place and may not comment here now (${refused})`,
      };
}

/**
 * Why a draft release is kept from the file's hooks; null: whoever landed it can write here, and so
 * sees drafts themselves (1).
 */
async function hiddenDraft(
  access: Repo.ContextAccess,
  landing: Acts.Id,
): Promise<string | null> {
  const act = ActsSql.select(access.context.sql, landing);
  const may = await landerMay(access, act, "contents:write");
  return "refused" in may
    ? "only people who can write here see a draft release, and " +
        (act.accountId === null
          ? may.refused
          : `${nameOf(act)}, who put register.ts in place, can't`)
    : null;
}

export {
  cannotComment,
  cannotStart,
  commenter,
  hiddenDraft,
  landerMay,
  landingNote,
  nameOf,
};
