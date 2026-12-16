// Deleted repositories (the deleted-repository window, program notebook undo.md): an owner's
// repositories deleted within the window and not yet purged, newest deletion first, to restore or to
// delete for good. GitHub lists these only on its settings page; api serves the list as
// `GET /user/deleted-repos` (the caller's own) and `GET /orgs/:org/deleted-repos` (an org's, for its
// owners). Restoring and deleting for good go by id, since the name is hidden, and are the Repo's to
// decide: an admin restores; only an owner signed in deletes for good.
//
// These names are hidden everywhere else, so only the owner, or an organization's owner, sees them;
// anyone else gets the 404 a missing page gets, which says nothing of what was deleted.

import {
  accountsByIds,
  deletedRepos,
  type DeletedRepo,
  type DirectoryAccount,
} from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as RepoClient from "@githost/repo/repo-client";
import { membersWhich } from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { accountNamed, notFound, signedIn } from "./names.ts";
import { cursorOf, keyOf, spanOf, type Page, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  deletedRepos: 3,
  viewerDeletedRepos: 2,
  restoreDeletedRepo: 2,
  purgeDeletedRepo: 1,
} as const;

/** A deleted repository as api answers it (ours: GitHub has no such list in its API). */
export interface DeletedRepoShape {
  readonly id: number;
  readonly name: string;
  readonly full_name: string;
  readonly created_at: string | null;
  readonly deleted_at: string | null;
  /** When the window closes and the repository is purged; until then the owner restores it. */
  readonly restorable_until: string | null;
}

const shape = (owner: string, r: DeletedRepo): DeletedRepoShape => ({
  id: r.id,
  name: r.name,
  full_name: owner + "/" + r.name,
  created_at: iso(r.createdAt),
  deleted_at: iso(r.deletedAt),
  restorable_until: iso(r.deletedAt + RESTORE_WINDOW_MS),
});

const badCursor = (): HttpError =>
  new HttpError({
    status: 422,
    type: "validation",
    message: "cursor isn't one this list gave",
  });

/** A deleted list's cursor: the last deletion's time and id (the directory's keyset). */
function deletedKeyOf(q: PageQuery): { at: number; id: number } | undefined {
  const key = keyOf(q, "deleted");
  if (key === undefined) return undefined;
  const [at, id, ...rest] = key.split(".").map(Number);
  if (
    rest.length > 0 ||
    !Number.isSafeInteger(at) ||
    !Number.isSafeInteger(id) ||
    at === undefined ||
    id === undefined
  )
    throw badCursor();
  return { at, id };
}

/**
 * The deleted repositories of the account `login` names, for its owner: the person themselves,
 * or an owner of the organization (its Tenant's membersWhich). 401 for an anonymous caller, 404
 * for anyone else and for a missing account. Calls: directory accountByLogin, the
 * org's Tenant membersWhich (an organization only), directory deletedRepos (3).
 */
export async function listDeletedRepos(
  deps: Deps,
  login: string,
  q: PageQuery,
): Promise<Page<DeletedRepoShape>> {
  const viewer = signedIn(deps);
  const owner = await accountNamed(deps, login);
  if (owner.type === "Organization") {
    const which = await membersWhich(
      deps.tenant,
      { tenantId: owner.id },
      { ids: [viewer.accountId] },
    );
    if (!which.owners.includes(viewer.accountId)) throw notFound();
  } else if (owner.id !== viewer.accountId) throw notFound();
  return await pageOf(deps, owner, q);
}

/**
 * The caller's own deleted repositories; none for an agent, which owns none. 401 for an anonymous
 * caller. Calls: directory accountsByIds, deletedRepos (2).
 */
export async function viewerDeletedRepos(
  deps: Deps,
  q: PageQuery,
): Promise<Page<DeletedRepoShape>> {
  const { accountId } = signedIn(deps);
  const me = (await accountsByIds(deps.directory, [accountId])).get(accountId);
  if (me === undefined) throw notFound();
  return await pageOf(deps, me, q);
}

/** One directory query. */
async function pageOf(
  deps: Deps,
  owner: Pick<DirectoryAccount, "id" | "login">,
  q: PageQuery,
): Promise<Page<DeletedRepoShape>> {
  const { limit, skip } = spanOf(q);
  const page = await deletedRepos(
    deps.directory,
    owner.id,
    deletedKeyOf(q),
    limit,
    skip,
  );
  return {
    items: page.items.map((r) => shape(owner.login, r)),
    next:
      page.next === undefined
        ? null
        : cursorOf(
            "deleted",
            String(page.next.at) + "." + String(page.next.id),
          ),
  };
}

/**
 * A deleted repository live again, by its id: the Repo decides on the caller's seal (an admin of it),
 * and refuses with 404 once it's gone for good, 409 while its delete is still settling and 403 when
 * the payer has no room. Calls: the Repo's POST /restore, directory accountsByIds (2).
 */
export async function restoreDeletedRepo(
  deps: Deps,
  id: number,
): Promise<{
  readonly id: number;
  readonly name: string;
  readonly full_name: string;
}> {
  signedIn(deps);
  const repo = await RepoClient.restore(deps.collab, id);
  const owner = (await accountsByIds(deps.directory, [repo.ownerId])).get(
    repo.ownerId,
  );
  if (owner === undefined) throw notFound();
  return {
    id: repo.repoId,
    name: repo.name,
    full_name: owner.login + "/" + repo.name,
  };
}

/**
 * A deleted repository gone for good, by its id, and its storage and name freed soon after: the Repo
 * takes it only from an owner signed in (403 `sign-in-required` for an agent or a token). 409 for one
 * that isn't deleted. One call.
 */
export async function purgeDeletedRepo(deps: Deps, id: number): Promise<void> {
  signedIn(deps);
  await RepoClient.purge(deps.collab, id);
}
