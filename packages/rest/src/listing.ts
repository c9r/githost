// A Tenant's listing of an owner's repositories, shaped: shared by users' and orgs' lists.

import type { DirectoryAccount } from "@githost/directory/read";
import { repoListShape } from "@githost/github-shapes/repos";
import { listRepos } from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { cloneUrl, shapeAccount } from "./names.ts";
import { cursorOf, type Page } from "./page.ts";

/**
 * A Tenant directory page of `owner`'s repositories, by name (GitHub's full_name within one
 * owner), shaped. `after` is the Tenant's own cursor, wrapped as a name cursor. 1 call.
 */
export async function tenantRepoPage(
  deps: Deps,
  owner: DirectoryAccount,
  after: string | undefined,
  { limit, skip }: { readonly limit: number; readonly skip: number },
): Promise<Page<ReturnType<typeof repoListShape>>> {
  const answer = await listRepos(
    deps.tenant,
    { tenantId: owner.id },
    {
      // The owner's own repositories only: its Tenant also holds its agents'.
      ownerId: owner.id,
      sort: "name",
      direction: null,
      cursor: after ?? null,
      limit,
      skip,
    },
  );
  const account = shapeAccount(owner);
  return {
    items: answer.repos.map((r) =>
      repoListShape(r, {
        origin: deps.origin,
        owner: account,
        cloneUrl: cloneUrl(deps.origin, owner.login, r.name),
      }),
    ),
    next: answer.next === null ? null : cursorOf("name", answer.next),
  };
}
