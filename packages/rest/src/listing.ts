// A Tenant's listing of an owner's repositories, shaped: shared by users' and orgs' lists.

import type { DirectoryAccount } from "@githost/directory/read";
import { repoListShape } from "@githost/github-shapes/repos";
import { listRepos } from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { cloneUrl, shapeAccount } from "./names.ts";
import { cursorOf, type Page } from "./page.ts";

/** A Tenant directory page of `owner`'s repositories, shaped. 1 call. */
export async function tenantRepoPage(
  deps: Deps,
  owner: DirectoryAccount,
  after: number,
  limit: number,
): Promise<Page<ReturnType<typeof repoListShape>>> {
  const answer = await listRepos(
    deps.tenant,
    { tenantId: owner.id },
    { after, limit },
  );
  const account = shapeAccount(owner);
  return {
    // The owner's own repositories only: its Tenant holds no one else's as theirs.
    items: answer.repos
      .filter((r) => r.ownerId === owner.id)
      .map((r) =>
        repoListShape(r, {
          origin: deps.origin,
          owner: account,
          cloneUrl: cloneUrl(deps.origin, owner.login, r.name),
        }),
      ),
    next: answer.next === null ? null : cursorOf("id", answer.next),
  };
}
