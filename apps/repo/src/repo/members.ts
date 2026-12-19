// A collaborator's change, as the owner's Tenant tells the repository (`POST /roles/changed`): grants
// live in the Tenant, and the repository's webhooks and hooks hear the repository's own events.
import { isRole, type Role } from "@githost/github-shapes/permissions";
import { isInt, isObject } from "../tenant/tenant-parse.ts";
import type * as Repo from "./repo.ts";

/** A direct grant here was given (`from` null), changed, or taken back (`to` null). */
interface MemberChange {
  readonly accountId: Repo.AccountId;
  readonly from: Role | null;
  readonly to: Role | null;
  /** Who did it: whoever accepted an invitation, for a grant that came with one. */
  readonly by: Repo.Actor | null;
  readonly at: Repo.Millis;
}

const isRoleOrNull = (v: unknown): v is Role | null => v === null || isRole(v);

/** The body off the wire, or null when it isn't one. */
function parseMemberChange(v: unknown): MemberChange | null {
  if (!isObject(v)) return null;
  const { accountId, from, to, by, at } = v;
  if (!isInt(accountId) || !isInt(at)) return null;
  if (!isRoleOrNull(from) || !isRoleOrNull(to) || from === to) return null;
  if (by === null) return { accountId, from, to, by, at };
  if (!isObject(by) || !isInt(by.accountId)) return null;
  const { ownerId } = by;
  if (ownerId !== null && !isInt(ownerId)) return null;
  return {
    accountId,
    from,
    to,
    by: { accountId: by.accountId, ownerId },
    at,
  };
}

export type { MemberChange as Change };
export { parseMemberChange as parse };
