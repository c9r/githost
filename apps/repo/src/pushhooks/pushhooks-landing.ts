// Who a repository's mods act as, and who answers for them (docs/using/mods.md, "Who it acts as").
// A mod acts as its repository's own bot (MODS_ID), within the permissions register.ts declares and at
// most write here: never as a person, so no one's name goes on what they didn't do, and a mod goes on
// working when someone leaves.
//
// Starting an agent takes one person's standing: whoever landed the file, on the credential they landed
// it with (cannotStart), and as they stand at the agent when it starts (auth's).
//
// Whoever landed it answers for it: the act recorded in the transaction that registers the file.
import type * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import {
  type Answer as CanAnswer,
  canMods,
  type Mods as CanMods,
} from "../repo/can.ts";
import {
  MODS_DEFAULT_PERMISSIONS,
  type ModsPermissions,
  type Registration,
} from "@githost/hooks/types";
import type { Action } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import { HttpError } from "@githost/lib/http-error";
import * as PushHooksSql from "./pushhooks-sql.ts";

const UNKNOWN_LANDER =
  "githost doesn't know who put register.ts in place: change it and push or merge it again";

/**
 * Why a file landed with this credential couldn't have its hooks start an agent, whoever it was; null:
 * it could. As auth's requireFullCredential judges one: a person's or an agent's own, with no limits of
 * a token's, and never a connector's. An agent's grant is auth's to ask about, as it stands then.
 */
function cannotStart(act: Acts.Def): string | null {
  const { kind, limited, scopes, refs, paths } = act.credential;
  if (act.accountId === null) return UNKNOWN_LANDER;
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

/** What the registered mods may do here: what register.ts declares, or the default when it doesn't. */
const permissionsOf = (
  reg: Pick<Registration, "permissions">,
): ModsPermissions => reg.permissions ?? MODS_DEFAULT_PERMISSIONS;

/** A hook that asks for something, and what it acts by. */
interface Hook {
  readonly hook: string;
  /** The act that landed the code that ran. */
  readonly landing: Acts.Id;
  /** The act that set it off; null: a schedule did. */
  readonly by: Acts.Id | null;
}

/**
 * What can() answers the hook, as the mods bot, for `action` here now, or why it may not: by what
 * register.ts declares now, so taking a permission away holds at once. No call.
 */
async function botMay(
  access: Repo.ContextAccess,
  h: Hook,
  action: Action,
  params: { readonly ref?: string } = {},
): Promise<CanAnswer | { readonly refused: string }> {
  const { sql } = access.context;
  const stored = PushHooksSql.selectRegistration(sql);
  if (stored === null) return { refused: "register.ts isn't here any more" };
  const landing = ActsSql.select(sql, h.landing);
  if (landing.accountId === null) return { refused: UNKNOWN_LANDER };
  const mods: CanMods = {
    perms: permissionsOf(stored.registration),
    landing,
    hook: h.hook,
    cause: h.by,
  };
  try {
    return await canMods(access, mods, action, params);
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return { refused: error.message };
    throw error;
  }
}

export { botMay, cannotStart, permissionsOf };
