// Search across what the viewer reads, on repo's merged reads: repositories whose names or
// descriptions hold the query's words, narrowed by its qualifiers (GET /reads/search), shaped as
// GitHub's /search/repositories items the page renders.
//
// Order: relevance (rank=bm25): every public repository from the fact stores and the viewer's own,
// scored together by BM25 over the public corpus, the exact name first (repo's
// notebooks/search-ranking.md); with sort:updated, the most recently pushed first. A query with no
// words falls back to the tiers. repo doesn't send scores, so each item's score is 1, as GitHub's
// are under a sort.
//
// Bounds, in subrequests: searchRepos 1 (the merged reads' root; its sources are its own); ownerNamed 1;
// searchIssues 3 (the merged reviews, the people they name, their repositories), 1 when none match,
// 1 more when the query names logins or a repository (one directory batch for them all), and 1
// more when a signed-in viewer's repo: names one the directory knows (the readable read).

import * as ReadsClient from "@githost/repo/reads";
import type { SearchIssue, SearchPage, SearchRepo } from "../api";
import { repoPath } from "../format";
import { repoAndLogins } from "@githost/directory/read";
import { reviewsPage } from "../reviews/read";
import type { IssueQuery, RepoQuery } from "./issue-query";
import type { Services } from "../services/request";

/** Results a page lists. */
export const SEARCH_LISTED = 20;

/** A count of matches: `capped` when there were more than `count`. */
export interface Counted {
  readonly count: number;
  readonly capped: boolean;
}

/** A page of repositories, the cursor of the next (null on the last), and on a first page the count. */
export interface RepoResults {
  readonly page: SearchPage<SearchRepo>;
  readonly next: string | null;
  readonly total: Counted | null;
}

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

/** The repositories the viewer reads that match `q`, from `cursor`; a first page counts them. */
export async function searchRepos(
  s: Services,
  q: RepoQuery,
  cursor: string | null,
): Promise<RepoResults> {
  const e = await s.env();
  const answer = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads search");
    return ReadsClient.search(reads, {
      q: q.words,
      narrow: {
        ...(q.in === undefined ? {} : { in: q.in }),
        ...(q.owner === null ? {} : { owner: q.owner }),
        ...(q.pushed === undefined ? {} : { pushed: q.pushed }),
        ...(cursor === null ? { count: true } : {}),
      },
      cursor,
      limit: SEARCH_LISTED,
      rank: "bm25",
      ...(q.sort === undefined ? {} : { sort: q.sort }),
    });
  });
  return {
    page: {
      // Counted on a first page (at most 1,000 a source); a later page doesn't count again.
      total_count: answer.total?.count ?? answer.repos.length,
      incomplete_results: (answer.omitted ?? 0) > 0,
      items: answer.repos.map((r) => {
        const full = `${r.ownerLogin}/${r.name}`;
        return {
          name: r.name,
          full_name: full,
          private: r.visibility !== "public",
          owner: { login: r.ownerLogin },
          html_url: e.PUBLIC_ORIGIN + repoPath(full),
          description: r.description,
          default_branch: r.defaultBranch,
          pushed_at: iso(r.pushedAt),
          created_at: iso(r.createdAt),
          score: 1,
        };
      }),
    },
    next: answer.cursor,
    total: answer.total ?? null,
  };
}

/**
 * The person or organization a search's one word names, as they spell it, or null: the ranked
 * search reads names and descriptions, never owners, so the page offers theirs. One call. Beside
 * the results, so a failure here is quiet.
 */
export async function ownerNamed(
  s: Services,
  word: string,
): Promise<string | null> {
  try {
    s.budget.spend("directory search owner");
    const found = await repoAndLogins(await s.directory(), "", "", [word]);
    return found.accounts.get(word.toLowerCase())?.login ?? null;
  } catch {
    return null;
  }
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

export {
  issueQuery,
  repoQuery,
  type IssueQuery,
  type RepoQuery,
} from "./issue-query";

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
  if (named.unknown.length > 0 || named.nothing)
    return { page: none, next: null, unknown: named.unknown };
  // A repository page's own and repo: must agree.
  const only = repoId ?? named.repoId;
  if (repoId !== null && named.repoId !== null && repoId !== named.repoId)
    return { page: none, next: null, unknown: [] };
  // parent-issue: and repo: name one repository, or nothing matches.
  if (
    q.parent !== null &&
    q.repo !== null &&
    q.parent.repo.toLowerCase() !== q.repo.toLowerCase()
  )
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
      ownerId: named.ids.owner,
      labels: q.labels.length > 0 ? q.labels : undefined,
      noLabel: q.noLabel ? true : undefined,
      parent: q.parent?.number,
      type: q.issueType ?? undefined,
      hasParent: q.hasParent,
      typed: q.typed,
      subIssues: q.subIssues,
      merged: q.merged,
      draft: q.draft,
      // GitHub's search includes archived repositories unless archived: says otherwise.
      archived: q.archived ?? "any",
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
  // user: or org: (one key: the second is ignored), the account owning the repository.
  ["owner", "user"],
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
  /** repo: names nothing the viewer reads: the search matches nothing. */
  readonly nothing: boolean;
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
    owner: idOf(q.owner),
  };
  const unknown = [
    ...PEOPLE.flatMap(([k, typed]) => {
      const login = q[k];
      return login !== null && ids[k] === undefined
        ? [typed + ":" + login]
        : [];
    }),
  ];
  const repo = q.repo === null ? null : await readableRepo(s, q.repo, found);
  // repo: names one the viewer can't read exactly as one that isn't there (W2): a signed-in
  // viewer's is checked with the readable read, and a stranger is never told either way, so the
  // search isn't an oracle on private names. Either matches nothing.
  if (q.repo !== null && repo === undefined && s.seal !== null)
    unknown.push("repo:" + q.repo);
  return { ids, repoId: repo ?? null, unknown, nothing: repo === undefined };
}

/**
 * The id of the repository `repo` (`owner/name`) names, if the viewer reads it: the directory's
 * row, then (signed in) one readable read, which answers a hidden repository as a missing one;
 * undefined otherwise. A stranger's is the directory's row: repo's read ranks for them, and the
 * page says nothing about a name either way.
 */
async function readableRepo(
  s: Services,
  repo: string,
  found: Awaited<ReturnType<typeof repoAndLogins>> | null,
): Promise<number | undefined> {
  if (found?.repo === undefined) return undefined;
  if (s.seal === null) return found.repo.id;
  const [owner = "", name = ""] = repo.split("/");
  const answer = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, { names: [{ owner, name }] });
  });
  return answer.found[0]?.repo.repoId;
}
