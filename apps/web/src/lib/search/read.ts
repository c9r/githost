// Search across what the viewer reads, on repo's merged reads: repositories whose names hold the
// query's words (GET /reads/search), shaped as GitHub's /search/repositories items the page
// renders. One function, so rest's searchRepositories (plat-fetch: relevance, total_count,
// qualifiers) replaces it in one place when it lands.
//
// Bounds, in subrequests: searchRepos 1 (the merged reads' root; its sources are its own);
// searchIssues 3 (the merged reviews, the people they name, their repositories), 1 when none match.

import * as ReadsClient from "@githost/repo/reads";
import type { SearchIssue, SearchPage, SearchRepo } from "../api";
import { repoPath } from "../format";
import { gap } from "../gaps";
import { reviewsPage } from "../reviews/read";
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

/**
 * The viewer's `n` most recently updated repositories, newest first (GET /reads/repos?sort=updated,
 * merged across every source): the links that send a code query to a repository's own search.
 * One call.
 */
export async function recentRepos(
  s: Services,
  n: number,
): Promise<{ name: string }[]> {
  const page = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads repos");
    return ReadsClient.repos(reads, {
      sort: "updated",
      cursor: null,
      limit: n,
    });
  });
  return page.repos.map((r) => ({ name: `${r.ownerLogin}/${r.name}` }));
}

/** An issue search as repo answers it: words in titles, and the qualifiers it maps onto filters. */
export interface IssueQuery {
  /** The words, without qualifiers; null for none. */
  readonly words: string | null;
  readonly state: "open" | "closed" | "all";
  readonly kind: "issue" | "pull" | null;
  readonly filter: "involved" | "authored" | "all";
  /** Qualifiers repo doesn't answer yet, as typed: searched without them. */
  readonly ignored: readonly string[];
}

/**
 * `q` as repo's reviews read takes it: is:open, is:closed, is:merged, is:issue, is:pr,
 * author:@me and involves:@me narrow the read; any other qualifier is ignored (and said so).
 * `base` is the page's own narrowing: Involving you starts from involves:@me.
 */
export function issueQuery(
  q: string,
  base: Pick<IssueQuery, "filter" | "kind" | "state">,
): IssueQuery {
  let { state, kind, filter } = base;
  const words: string[] = [];
  const ignored: string[] = [];
  for (const t of q.split(/\s+/).filter((w) => w !== "")) {
    const m = /^(-?[a-z-]+):(.+)$/i.exec(t);
    if (m === null) {
      words.push(t);
      continue;
    }
    const [, key, value] = m;
    const k = key!.toLowerCase();
    const v = value!.toLowerCase();
    if (k === "is" && (v === "open" || v === "closed")) state = v;
    else if (k === "is" && v === "merged") {
      state = "closed";
      kind = "pull";
    } else if (k === "is" && v === "issue") kind = "issue";
    else if (k === "is" && (v === "pr" || v === "pull")) kind = "pull";
    else if (k === "author" && v === "@me") filter = "authored";
    else if (k === "involves" && v === "@me") filter = "involved";
    else ignored.push(t);
  }
  return {
    words: words.length > 0 ? words.join(" ") : null,
    state,
    kind,
    filter,
    ignored,
  };
}

/** Issues and pull requests matching `q` (lib/search/read.ts issueQuery), newest update first. */
export async function searchIssues(
  s: Services,
  q: IssueQuery,
  repoId: number | null,
  cursor: string | null,
): Promise<{ page: SearchPage<SearchIssue>; next: string | null }> {
  const found = await reviewsPage(s, {
    filter: q.filter,
    state: q.state,
    kind: q.kind,
    repoId,
    q: q.words,
    cursor,
    limit: SEARCH_LISTED,
  });
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    page: {
      // No count: the merged reviews page by cursor and don't total.
      total_count: gap("issue-search-body", found.rows.length),
      incomplete_results: false,
      items: found.rows.map(({ entry: e, repo, author }) => {
        const [owner = "", name = repo] = repo.split("/");
        return {
          number: e.number,
          title: e.title,
          state: e.state === "open" ? "open" : "closed",
          state_reason: null,
          user: {
            login: author.name,
            type: author.kind === "agent" ? "Bot" : "User",
            agent_owner:
              author.forWhom === undefined
                ? null
                : { login: author.forWhom, type: null },
          },
          labels: gap("issue-search-body", []),
          comments: e.comments,
          created_at: iso(e.updatedAt),
          updated_at: iso(e.updatedAt),
          closed_at: null,
          draft: e.pull?.draft ?? false,
          ...(e.kind === "pull"
            ? {
                pull_request: {
                  merged_at: e.state === "merged" ? iso(e.updatedAt) : null,
                },
              }
            : {}),
          repository: { name, full_name: repo, owner: { login: owner } },
          score: 1,
        };
      }),
    },
    next: found.next,
  };
}
