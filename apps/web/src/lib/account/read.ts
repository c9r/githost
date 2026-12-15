// The viewer's own Account, on auth's account client with the viewer's seal: what the account
// settings pages read and write of who they are (the gateway's GET and PATCH /api/v3/user).
//
// Bounds, in subrequests: viewerAccount 1 (the Account's GET /); ownerLogin 1 (the directory's
// accounts by id), none for an account with no owner; saveProfile 1 (the Account's PATCH /).

import * as AccountClient from "@githost/auth/account-client";
import type * as Account from "@githost/auth/account";
import { accountsByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";

/** The viewer's account ref; a stranger has none, so a page that asks answers not found. */
export function viewerRef(s: Services): Account.Ref {
  if (s.viewerId === null)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return { accountId: s.viewerId };
}

/** The viewer's Account, whole: auth answers the account itself its Val. */
export async function viewerAccount(s: Services): Promise<Account.View> {
  const ref = viewerRef(s);
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend("auth account");
    return AccountClient.getAccount(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      ref,
    );
  });
}

/** Whether a view of an Account is the whole of it (Val), as the account itself reads it. */
export const isWhole = (v: Account.View): v is Account.Val => "siteAdmin" in v;

/** The login of an account's owner (an agent's person or organization); null when it has none. */
export async function ownerLogin(
  s: Services,
  ownerId: number | null,
): Promise<string | null> {
  if (ownerId === null) return null;
  s.budget.spend("directory accounts by id");
  const found = await accountsByIds(await s.directory(), [ownerId]);
  return found.get(ownerId)?.login ?? null;
}

/** Change the viewer's display name and bio; auth refuses a field past its bound with a 422. */
export async function saveProfile(
  s: Services,
  change: Account.ProfileChange,
): Promise<void> {
  const ref = viewerRef(s);
  const e = await s.env();
  await s.withSeal((on) => {
    s.budget.spend("auth update profile");
    return AccountClient.updateProfile(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      ref,
      change,
    );
  });
}
