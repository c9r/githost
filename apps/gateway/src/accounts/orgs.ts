// Org membership in two places: the org's members table (the truth, which can() reads through
// ownerView) and the member's own memberships copy (GET /user/orgs). The org is written first;
// a failure between the two leaves the copy stale, and the next change of that membership mends it.
import { type Env, accountStubByLogin } from "../env";
import type { EventActor } from "../events/emit";
import { hideRemoved } from "../events/tenant-reads";

export type OrgRole = "member" | "owner";

/** Add, change (role) or remove (null) `login`'s membership of `org`. False: wasn't a member. 2 calls; a removal also takes the org's repositories from the index at once (hideRemoved, 3 more). */
export async function setMembership(
  env: Env,
  org: string,
  login: string,
  role: OrgRole | null,
  by: EventActor,
  restore = false,
): Promise<boolean> {
  const o = accountStubByLogin(env, org);
  const removed = role === null ? await o.removeMember(login, by) : null;
  if (role !== null) await o.setMember(login, role, by, restore);
  await Promise.all([
    accountStubByLogin(env, login).recordMembership(org, role),
    removed !== null ? hideRemoved(env, login, org, 0, removed) : null,
  ]);
  return role !== null || removed !== null;
}

/** Org creation's owners: one call to the org, then one per owner in parallel (callers cap them). */
export async function addOwners(
  env: Env,
  org: string,
  logins: string[],
  by: EventActor,
): Promise<void> {
  await accountStubByLogin(env, org).setMembers(
    logins.map((login) => ({ login, role: "owner" as const })),
    by,
  );
  await Promise.all(
    logins.map((login) =>
      accountStubByLogin(env, login).recordMembership(org, "owner"),
    ),
  );
}
