// The viewer's repositories (/repos): every repository they read, a page at a time, most recently
// updated first, from repo's merged reads (GET /reads/repos?sort=updated) with web's "reads" claim
// on the viewer's seal. A row has what the directory's entry holds: the name, the viewer's role,
// when it was last pushed and its default branch. Who pushed last and where, how many refs it has
// and its open pull requests ride on repo's facts later (gap repo-row-facts); meanwhile the row
// names its default branch always, where main named it only when it wasn't the last push's ref.
// Past the reads' 16 sources (accounts), the rest are left out, and the page says how many.
//
// Bounds, in subrequests: 1 (the merged reads).

import type * as Tenant from "@githost/repo/tenant";
import * as ReadsClient from "@githost/repo/reads";
import { gap } from "../gaps";
import type { Services } from "../services/request";

/** Repositories a page lists: the reads' most. */
export const REPOS_PAGE = 100;

/** A reads cursor, as a paging key: `c1.` and base64url, never a comma. */
export const readsKey = (k: string): boolean => /^c1\.[\w-]{1,4000}$/.test(k);

/** One repository as /repos shows it. */
export interface MyRepo {
  /** `owner/name`. */
  readonly name: string;
  readonly role: Tenant.Reach.Role | null;
  readonly defaultBranch: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** When anything was last pushed; null before the first push. */
  readonly pushedAt: number | null;
}

/** A page of the viewer's repositories after the reads cursor `after`, newest update first. */
export async function myRepos(
  s: Services,
  after: string | null,
): Promise<{ items: MyRepo[]; next: string | null; omitted: number }> {
  const page = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads repos");
    return ReadsClient.repos(reads, {
      sort: "updated",
      cursor: after,
      limit: REPOS_PAGE,
    });
  });
  return {
    items: gap(
      "repo-row-facts",
      page.repos.map((r) => ({
        name: `${r.ownerLogin}/${r.name}`,
        role: r.role,
        defaultBranch: r.defaultBranch,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        pushedAt: r.pushedAt,
      })),
    ),
    next: page.cursor,
    omitted: page.omitted ?? 0,
  };
}
