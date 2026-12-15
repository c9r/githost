// Search across what the viewer reads, on repo's merged reads: repositories whose names hold the
// query's words (GET /reads/search), shaped as GitHub's /search/repositories items the page
// renders. One function, so rest's searchRepositories (plat-fetch: relevance, total_count,
// qualifiers) replaces it in one place when it lands.
//
// Bounds, in subrequests: searchRepos 1 (the merged reads' root; its sources are its own).

import * as ReadsClient from "@githost/repo/reads";
import type { SearchPage, SearchRepo } from "../api";
import { repoPath } from "../format";
import { gap } from "../gaps";
import type { Services } from "../services/request";

/** Results a page lists. */
export const SEARCH_LISTED = 20;

/** A page of repositories, and the cursor of the next (null on the last). */
export interface RepoResults {
  readonly page: SearchPage<SearchRepo>;
  readonly next: string | null;
}

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

/** The repositories the viewer reads whose names hold `q`'s words, from `cursor`. */
export async function searchRepos(
  s: Services,
  q: string,
  cursor: string | null,
): Promise<RepoResults> {
  const e = await s.env();
  const answer = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads search");
    return ReadsClient.search(reads, { q, cursor, limit: SEARCH_LISTED });
  });
  return {
    page: {
      // No count: the merged reads page by cursor and don't total.
      total_count: gap("search-ranking", answer.repos.length),
      incomplete_results: false,
      items: answer.repos.map((r) => {
        const full = `${r.ownerLogin}/${r.name}`;
        return {
          name: r.name,
          full_name: full,
          owner: { login: r.ownerLogin },
          html_url: e.PUBLIC_ORIGIN + repoPath(full),
          description: r.description,
          default_branch: r.defaultBranch,
          pushed_at: iso(r.pushedAt),
          created_at: iso(r.createdAt),
          // In the merge's order (by id) until rest ranks them.
          score: gap("search-ranking", 1),
        };
      }),
    },
    next: answer.cursor,
  };
}

/** How many repositories /reads/repos gives in one read. */
const RECENT_READ = 100;

/**
 * The viewer's `n` most recently updated repositories (the gateway's order), from the first page of the ones they read
 * (GET /reads/repos): the links that send a code query to a repository's own search. One call.
 */
export async function recentRepos(
  s: Services,
  n: number,
): Promise<{ name: string }[]> {
  const page = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads repos");
    // The first page by id, not the newest: /reads/repos has no sort yet.
    return ReadsClient.repos(reads, {
      cursor: null,
      limit: gap("recent-repos", RECENT_READ),
    });
  });
  return [...page.repos]
    .sort((a, b) => {
      const newer = b.updatedAt - a.updatedAt;
      return newer !== 0 ? newer : a.repoId - b.repoId;
    })
    .slice(0, n)
    .map((r) => ({ name: `${r.ownerLogin}/${r.name}` }));
}
