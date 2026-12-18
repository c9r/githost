// Who a repository's mods act as, and who answers for them (docs/using/mods.md, "Who a mod acts as").
// A mod acts as its repository's own bot (MODS_ID), within the permissions register.ts declares and
// at most write here: never as a person, so no one's name goes on what they didn't do, and a mod
// doesn't break when someone leaves. Landing register.ts already takes write, and `workflows: write`
// on a narrowed token (path-gate.ts), so the bot lends whoever lands it nothing.
//
// The landing, recorded in the transaction that registers the file, is who answers: whoever githost
// saw push or merge this version, never a commit's author line. Every act names them.
import {
  MODS_DEFAULT_PERMISSIONS,
  type ModsPermissions,
  type Registration,
} from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import type * as Refs from "../refs/refs.ts";
import type { Action } from "../repo/actions.ts";
import { type Answer as CanAnswer, canMods } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type { Landing } from "./pushhooks.ts";

/** What the registered mods may do here: what register.ts declares, or the default when it doesn't. */
const permissionsOf = (reg: Pick<Registration, "permissions">): ModsPermissions =>
  reg.permissions ?? MODS_DEFAULT_PERMISSIONS;

/** What the mods bot may do of `action` here now, or why not; a failure that may pass is thrown. */
async function botMay(
  access: Repo.ContextAccess,
  as: {
    readonly permissions: ModsPermissions;
    readonly landedBy: Repo.Actor | null;
  },
  action: Action,
): Promise<CanAnswer | { readonly refused: string }> {
  if (act.accountId === null)
    return {
      refused:
        "githost doesn't know who landed register.ts: change it and land it again",
    };
  try {
    return await canMods(
      access,
      { perms: as.permissions, landedBy: as.landedBy },
      action,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return { refused: error.message };
    throw error;
  }
}

