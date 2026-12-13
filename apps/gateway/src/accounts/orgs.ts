// Org membership in two places: the org's members table (the truth, which can() reads through
// ownerView) and the member's own memberships copy (GET /user/orgs). The org is written first;
// a failure between the two leaves the copy stale, and the next change of that membership mends it.
import { accountStub, type Env } from "../env";
import type { EventActor } from "../events/emit";
import { hideRemoved } from "../events/tenant-reads";

export type OrgRole = "member" | "owner";

/** Add, change (role) or remove (null) `login`'s membership of `org`. False: wasn't a member. 2 calls; a removal also hides the org's repositories in their home tenant (hideRemoved, 2 more). */
export async function setMembership(
  env: Env,
  org: string,
  login: string,
  role: OrgRole | null,
  by?: EventActor,
  restore = false,
): Promise<boolean> {
  const o = accountStub(env, org);
  const was =
    role !== null
      ? (await o.setMember(login, role, by, restore), true)
      : await o.removeMember(login, by);
  await Promise.all([
    accountStub(env, login).recordMembership(org, role),
    was && role === null ? hideRemoved(env, login, org, 0) : null,
  ]);
  return was;
}

/** Org creation's owners: one call to the org, then one per owner in parallel (callers cap them). */
export async function addOwners(
  env: Env,
  org: string,
  logins: string[],
  by?: EventActor,
): Promise<void> {
  await accountStub(env, org).setMembers(
    logins.map((login) => ({ login, role: "owner" as const })),
    by,
  );
  await Promise.all(
    logins.map((login) =>
      accountStub(env, login).recordMembership(org, "owner"),
    ),
  );
}
