// The viewer's repositories (/repos): every repository they read, a page at a time, most recently
// pushed first, from repo's merged reads (GET /reads/repos?sort=pushed: `updated` moved only with
// a repository's facts, so pushed-to repositories sorted behind day-old ones) with web's "reads" claim
// on the viewer's seal. A row has what the directory's entry holds, from repo's facts: the name,
// the viewer's role, its default branch, the last push (who, to which ref, when), how many refs it
// has and how many pull requests are open. Past the reads' 16 sources (accounts), the rest are
// left out, and the page says how many.
//
// Bounds, in subrequests: 1 (the merged reads), and 1 to name the last pushers (one directory
// batch) when any row has one.

import type * as Tenant from "@githost/repo/tenant";
import * as ReadsClient from "@githost/repo/reads";
import { namedOf, type Named } from "../reviews/read";
import { people } from "../repo/collab";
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
  /** What it says it is (Settings › About); null when it says nothing. */
  readonly description: string | null;
  readonly defaultBranch: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** When anything was last pushed; null before the first push. */
  readonly pushedAt: number | null;
  /** The latest push to a ref that isn't a review ref: who (null when not known) and where. */
  readonly lastPush: { readonly by: Named | null; readonly ref: string } | null;
  /** How many refs it has, review refs left out. */
  readonly refs: number;
  readonly openPulls: number;
}

/** A page of the viewer's repositories after the reads cursor `after`, newest push first. */
export async function myRepos(
  s: Services,
  after: string | null,
): Promise<{ items: MyRepo[]; next: string | null; omitted: number }> {
  const page = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads repos");
    return ReadsClient.repos(reads, {
      sort: "pushed",
      cursor: after,
      limit: REPOS_PAGE,
    });
  });
  const pushers = page.repos.flatMap((r) =>
    r.lastPush === null || r.lastPush.accountId === null
      ? []
      : [r.lastPush.accountId],
  );
  const who = pushers.length === 0 ? null : await people(s, pushers);
  return {
    items: page.repos.map((r) => ({
      name: `${r.ownerLogin}/${r.name}`,
      role: r.role,
      description:
        r.description !== null && r.description.trim() !== ""
          ? r.description.trim()
          : null,
      defaultBranch: r.defaultBranch,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      pushedAt: r.pushedAt,
      lastPush:
        r.lastPush === null
          ? null
          : {
              by:
                r.lastPush.accountId === null || who === null
                  ? null
                  : namedOf(who(r.lastPush.accountId)),
              ref: r.lastPush.ref,
            },
      refs: r.refs,
      openPulls: r.openPulls,
    })),
    next: page.cursor,
    omitted: page.omitted ?? 0,
  };
}
