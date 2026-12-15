// Search across what the viewer reads, on repo's merged reads: repositories whose names hold the
// query's words (GET /reads/search), shaped as GitHub's /search/repositories items the page
// renders. One function, so rest's searchRepositories (plat-fetch: relevance, total_count,
// qualifiers) replaces it in one place when it lands.
//
// Bounds, in subrequests: searchRepos 1 (the merged reads' root; its sources are its own);
// searchIssues 3 (the merged reviews, the people they name, their repositories), 1 when none match,
// and 1 more when the query names logins or a repository (one directory batch for them all).

import * as ReadsClient from "@githost/repo/reads";
import type { SearchIssue, SearchPage, SearchRepo } from "../api";
import { repoPath } from "../format";
import { gap } from "../gaps";
import { repoAndLogins } from "@githost/directory/read";
import { reviewsPage } from "../reviews/read";
import type { IssueQuery } from "./issue-query";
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

export { issueQuery, type IssueQuery } from "./issue-query";

/**
 * Issues and pull requests matching `q` (lib/search/read.ts issueQuery), newest update first,
 * with how many match on a first page. A login or repository the query names that the directory
 * doesn't know matches nothing, and is returned in `unknown` for the page to say so.
 */
export async function searchIssues(
  s: Services,
  q: IssueQuery,
  repoId: number | null,
  cursor: string | null,
): Promise<{
  page: SearchPage<SearchIssue>;
  next: string | null;
  unknown: readonly string[];
}> {
  const named = await namesOf(s, q);
  const none = { total_count: 0, incomplete_results: false, items: [] };
  if (named.unknown.length > 0)
    return { page: none, next: null, unknown: named.unknown };
  // A repository page's own and repo: must agree.
  const only = repoId ?? named.repoId;
  if (repoId !== null && named.repoId !== null && repoId !== named.repoId)
    return { page: none, next: null, unknown: [] };
  const found = await reviewsPage(s, {
    filter: q.filter,
    state: q.state,
    kind: q.kind,
    repoId: only,
    q: q.words,
    narrow: {
      authorId: named.ids.author,
      involvedId: named.ids.assignee,
      noAssignee: q.noAssignee ? true : undefined,
      requestedId: named.ids.requested,
      mentionedId: named.ids.mentions,
      commenterId: named.ids.commenter,
      involvesId: named.ids.involves,
      labels: q.labels.length > 0 ? q.labels : undefined,
      noLabel: q.noLabel ? true : undefined,
      merged: q.merged,
      draft: q.draft,
      comments: q.comments,
      updated: q.updated,
      created: q.created,
      closed: q.closed,
      mergedAt: q.mergedAt,
      count: cursor === null,
    },
    cursor,
    limit: SEARCH_LISTED,
  });
  const rows = found.rows;
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    unknown: [],
    page: {
      // Counted on a first page (at most 1,000 a source); a later page doesn't count again.
      total_count: found.total?.count ?? rows.length,
      incomplete_results: found.total?.capped === true || found.omitted > 0,
      items: rows.map(({ entry: e, repo, author }) => {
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
          labels: e.labels.map((l) => ({ name: l.name, color: l.color })),
          comments: e.comments,
          created_at: iso(e.createdAt),
          updated_at: iso(e.updatedAt),
          closed_at: e.closedAt === null ? null : iso(e.closedAt),
          draft: e.pull?.draft ?? false,
          ...(e.kind === "pull"
            ? {
                pull_request: {
                  merged_at: e.mergedAt === null ? null : iso(e.mergedAt),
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

/** The qualifiers that name a person (a login, or @me for the viewer), as typed and as narrowed. */
const PEOPLE = [
  ["author", "author"],
  ["assignee", "assignee"],
  ["requested", "review-requested"],
  ["mentions", "mentions"],
  ["commenter", "commenter"],
  ["involves", "involves"],
] as const;

type PersonKey = (typeof PEOPLE)[number][0];

/**
 * The ids a query's people qualifiers and repo: name (@me is the viewer), in one directory batch,
 * or none when it names nothing; what the directory doesn't know, as typed.
 */
async function namesOf(
  s: Services,
  q: IssueQuery,
): Promise<{
  readonly ids: Readonly<Record<PersonKey, number | undefined>>;
  readonly repoId: number | null;
  readonly unknown: readonly string[];
}> {
  const me = (login: string | null): boolean => login?.toLowerCase() === "@me";
  const logins = PEOPLE.map(([k]) => q[k]).filter(
    (l): l is string => l !== null && !me(l),
  );
  let found: Awaited<ReturnType<typeof repoAndLogins>> | null = null;
  if (logins.length > 0 || q.repo !== null) {
    const [owner = "", name = ""] = (q.repo ?? "/").split("/");
    s.budget.spend("directory search names");
    found = await repoAndLogins(await s.directory(), owner, name, logins);
  }
  const idOf = (login: string | null): number | undefined =>
    login === null
      ? undefined
      : me(login)
        ? (s.viewerId ?? 0)
        : (found?.accounts.get(login.toLowerCase())?.id ??
          found?.agents.get(login.toLowerCase())?.id);
  const ids = {
    author: idOf(q.author),
    assignee: idOf(q.assignee),
    requested: idOf(q.requested),
    mentions: idOf(q.mentions),
    commenter: idOf(q.commenter),
    involves: idOf(q.involves),
  };
  const unknown = [
    ...PEOPLE.flatMap(([k, typed]) => {
      const login = q[k];
      return login !== null && ids[k] === undefined
        ? [typed + ":" + login]
        : [];
    }),
    ...(q.repo !== null && found?.repo === undefined ? ["repo:" + q.repo] : []),
  ];
  return { ids, repoId: found?.repo?.id ?? null, unknown };
}
