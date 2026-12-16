// Deleted repositories (the deleted-repository window, program notebook undo.md): an owner's
// repositories deleted within the window and not yet purged, newest deletion first, for the
// settings page that restores them. GitHub lists these only on its settings page; api serves the
// list as `GET /user/deleted-repos` (the caller's own) and `GET /orgs/:org/deleted-repos` (an
// org's, for its owners). Restoring is the Repo's (`POST /restore`), which checks again.
//
// These names are hidden everywhere else, so only the owner, or an organization's owner, sees them;
// anyone else gets the 404 a missing page gets, which says nothing of what was deleted.

import { deletedRepos, type DeletedRepo } from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import { membersWhich } from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { accountNamed, notFound, signedIn } from "./names.ts";
import { cursorOf, keyOf, spanOf, type Page, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  deletedRepos: 3,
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
  const { limit, skip } = spanOf(q);
  const before = deletedKeyOf(q);
  const owner = await accountNamed(deps, login);
  if (owner.type === "Organization") {
    const which = await membersWhich(
      deps.tenant,
      { tenantId: owner.id },
      { ids: [viewer.accountId] },
    );
    if (!which.owners.includes(viewer.accountId)) throw notFound();
  } else if (owner.id !== viewer.accountId) throw notFound();
  const page = await deletedRepos(
    deps.directory,
    owner.id,
    before,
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
