// Organizations nobody can run: those whose owners' accounts are all revoked. A site administrator's
// reads, so a revoke can be weighed before it's made and one already stranded can be found:
//
//   GET /api/admin/accounts/:login/owns-alone   → {organizations: [{id, login}], more, complete}
//     the organizations a revoke of this person leaves without an owner who can act
//   GET /api/admin/orgs/without-owner?cursor=   → {organizations: [{id, login}], next, complete}
//     every organization that has none, newest first
//
// An owner is then named with PUT /api/v3/orgs/:org/memberships/:username {role: admin}
// (rest/org-v3-ops.ts). Both read the directory's copy of each organization's owners, which its Tenant
// writes. While some haven't (made before the copy was, and not awake since), a read asks a few of
// them to, and says `complete: false` until all have: one may be missing from the answer.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the person (1, owns-alone only), then
// BOUNDS.settled.

import {
  ownedAlone,
  orgsUntold,
  orgsWithoutOwner,
  type OrgsWithoutOwner,
} from "@githost/directory/org-owners";
import {
  accountsByLoginsQuery,
  primary,
  reads,
  type Reads,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { adminTenant } from "../rest/org-people-ops.ts";
import { siteAdmin, type AdminCall, type AdminWho } from "./admin-ops.ts";

/** How many Tenants one read asks to tell their owners. */
const ASKED = 4;
/** Organizations a page. */
const PAGE = 100;

const BOUNDS = {
  /** The read, and while some haven't told: which (1), a few asked (ASKED), and the read again. */
  settled: 1 + 1 + ASKED + 1,
} as const;

/** The answer, after asking a few of the organizations that haven't told their owners, if any. */
async function settled(
  call: AdminCall,
  who: AdminWho,
  directory: Reads,
  read: () => Promise<OrgsWithoutOwner>,
): Promise<OrgsWithoutOwner> {
  const first = await read();
  if (first.complete) return first;
  const untold = await orgsUntold(directory, ASKED);
  const tenant = await adminTenant(call, who.req, who.caller.principal.id);
  const told = await Promise.allSettled(
    untold.map((tenantId) => TenantClient.tellOwners(tenant, { tenantId })),
  );
  for (const t of told)
    if (t.status === "rejected")
      console.error("admin-owners: an organization's owners", t.reason);
  return await read();
}

/** @route GET /api/admin/accounts/:login/owns-alone */
async function getOwnsAlone(call: AdminCall, login: string): Promise<Response> {
  const who = await siteAdmin(call);
  const directory = reads(call.env.directory);
  const [found] = await primary(directory, [
    accountsByLoginsQuery([login]),
  ] as const);
  const person = found[0];
  if (person === undefined || person.type !== "User")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const answer = await settled(call, who, directory, () =>
    ownedAlone(directory, person.id),
  );
  return Response.json(answer);
}

/** `?cursor=`: the last organization's id on the page before; null from the newest. */
function cursorOf(url: URL): number | null {
  const raw = url.searchParams.get("cursor");
  if (raw === null || raw === "") return null;
  if (/^\d{1,15}$/.test(raw)) return Number(raw);
  throw new HttpError({
    status: 400,
    type: "contract",
    message: "cursor must be a page's `next`",
  });
}

/** @route GET /api/admin/orgs/without-owner */
async function getOrgsWithoutOwner(call: AdminCall): Promise<Response> {
  const before = cursorOf(new URL(call.request.url));
  const who = await siteAdmin(call);
  const directory = reads(call.env.directory);
  const { organizations, more, complete } = await settled(
    call,
    who,
    directory,
    () => orgsWithoutOwner(directory, before, PAGE),
  );
  const last = organizations.at(-1);
  return Response.json({
    organizations,
    next: more && last !== undefined ? String(last.id) : null,
    complete,
  });
}

export { BOUNDS, getOrgsWithoutOwner, getOwnsAlone };
