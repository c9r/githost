// Creating a repository (/new) on RepoService's create, with web's "create" claim on the viewer's
// seal: the owner by login, the name, its visibility and description. RepoService decides who may
// create where, an org's Tenant deciding for the org; its refusals (422 a name taken or invalid, 409 a deleted repository holding the
// name, 403 another's account or over the plan's limit) come back as the HttpErrors they are.
//
// Bounds, in subrequests: owners 2 (myOrgs: the viewer's home Tenant, the directory's names); createRepository 1, or 2 for an organization (the
// directory's account by login first).

import { accountByLogin } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as RepoService from "@githost/repo/repo-service-client";
import type { Services } from "../services/request";
import { myOrgs } from "./orgs";

/**
 * Whom the viewer may create a repository for, by login: themselves, then the organizations they
 * own, as main offers them (the org's Tenant also lets its members create).
 */
export async function owners(s: Services, me: string): Promise<string[]> {
  const orgs = await myOrgs(s);
  return [me, ...orgs.filter((o) => o.role === "owner").map((o) => o.org)];
}

/** Whom `owner` names: the viewer, or an organization; 404 for neither. */
async function ownerId(
  s: Services,
  me: string,
  owner: string,
): Promise<number> {
  if (s.viewerId !== null && owner.toLowerCase() === me.toLowerCase())
    return s.viewerId;
  s.budget.spend("directory account by login");
  const a = await accountByLogin(await s.directory(), owner);
  if (a?.type !== "Organization")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such owner",
    });
  return a.id;
}

/** Creates `owner/name`; answers its full name. */
export async function createRepository(
  s: Services,
  me: string,
  b: {
    readonly owner: string;
    readonly name: string;
    readonly visibility: "private" | "public";
    readonly description: string;
  },
): Promise<string> {
  const id = await ownerId(s, me, b.owner);
  const created = await s.withSeal(async () => {
    s.budget.spend("repo create");
    return RepoService.createRepo(
      {
        RepoService: (await s.env()).RepoService,
        token: await s.claim("repo", "create"),
      },
      {
        owner: { id },
        name: b.name,
        visibility: b.visibility,
        description: b.description !== "" ? b.description : null,
      },
    );
  });
  return `${b.owner}/${created.name}`;
}
