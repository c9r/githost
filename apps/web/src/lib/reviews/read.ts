// Issues and pull requests across every repository the viewer reads, on repo's merged reads
// (GET /reads/reviews), named as the cross-repository pages render them: each entry's repository
// by its full name and its people by login, from the directory.
//
// Bounds, in subrequests: reviewsPage 3 (the merged reads' root, the people it names, the
// repositories), 1 when the page is empty.

import { reposByIds } from "@githost/directory/read";
import * as ReadsClient from "@githost/repo/reads";
import type { Kind } from "../api";
import { shownOwner, type User, type WaitingOn } from "../collab";
import { people, type People } from "../repo/collab";
import type { Services } from "../services/request";

/** One listed issue or pull request: repo's entry, with the viewer's role. */
export type Listed = ReadsClient.ReviewsAnswer["reviews"][number];

/** Someone as a row names them: their login, and an agent's owner, "for" whom it acts. */
export interface Named {
  readonly name: string;
  readonly kind: Kind;
  /** An agent's owner; undefined for a person. */
  readonly forWhom: string | undefined;
}

/** An entry, its repository's full name, and the people it names. */
export interface ReviewRow {
  readonly entry: Listed;
  readonly repo: string;
  readonly author: Named;
  /** Whose move an open pull request is, by login; null for an issue. */
  readonly waitingOn: WaitingOn;
}

export interface ReviewsPage {
  readonly rows: readonly ReviewRow[];
  /** The next page's cursor; null on the last. */
  readonly next: string | null;
  /** Owners' reviews the merged reads left out, past their 16 sources: their entries aren't here. */
  readonly omitted: number;
  /** The matches, when the ask counted and this was a first page (repo's Reviews.Total). */
  readonly total?: ReadsClient.ReviewsAnswer["total"];
}

export interface ReviewsAsk {
  readonly filter: "involved" | "authored" | "all";
  readonly state: "open" | "closed" | "all";
  readonly kind: "issue" | "pull" | null;
  /** One repository's only; null: every repository the viewer reads. */
  readonly repoId: number | null;
  /** Words every title holds (repo searches titles); null lists without searching. */
  readonly q: string | null;
  /** Most recently updated first (the default), or open pull requests longest waiting first. */
  readonly sort?: "updated" | "waiting" | undefined;
  /** A search's qualifiers, and whether to count a first page's matches. */
  readonly narrow?: ReadsClient.ReviewsQuery["narrow"];
  readonly cursor: string | null;
  readonly limit: number;
}

/**
 * A User as a row names it: by its full login (an agent's `owner/name`, which Who shortens where
 * its owner follows, design-head), and an agent's owner as rows show it (lib/collab.ts shownOwner).
 */
export function namedOf(u: User): Named {
  if (u.type !== "Bot")
    return { name: u.login, kind: "user", forWhom: undefined };
  return {
    name: u.login,
    kind: "agent",
    forWhom: shownOwner(u.agent_owner?.login),
  };
}

/** The merged reads' answer: one call. */
export function readReviews(
  s: Services,
  ask: ReviewsAsk,
): Promise<ReadsClient.ReviewsAnswer> {
  return s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads reviews");
    // Repo's query leaves `sort` out for its default, rather than undefined.
    const { sort, ...query } = ask;
    return ReadsClient.reviews(
      reads,
      sort === undefined ? query : { ...query, sort },
    );
  });
}

/** Repositories' full names by id, from the directory: one call, none for none. */
export type RepoNames = (id: number) => string | undefined;
export async function repoNames(
  s: Services,
  ids: readonly number[],
): Promise<RepoNames> {
  if (ids.length === 0) return () => undefined;
  s.budget.spend("directory repos by id");
  const repos = await reposByIds(await s.directory(), [...new Set(ids)]);
  return (id) => {
    const r = repos.get(id);
    return r === undefined ? undefined : `${r.owner}/${r.name}`;
  };
}

/** The accounts an entry names: its author, and whom an open pull request waits on. */
export const reviewIds = (entries: readonly Listed[]): number[] =>
  entries.flatMap((e) => [e.authorId, ...(e.pull?.waitingOn.accounts ?? [])]);

/** Entries as rows, named; one whose repository the directory no longer has (deleted since) is left out. */
export function reviewRows(
  entries: readonly Listed[],
  who: People,
  repo: RepoNames,
): ReviewRow[] {
  return entries.flatMap((entry) => {
    const r = repo(entry.repoId);
    if (r === undefined) return [];
    return [
      {
        entry,
        repo: r,
        author: namedOf(who(entry.authorId)),
        waitingOn: waitingOf(entry, who),
      },
    ];
  });
}

/** A page of the viewer's issues and pull requests, most recently updated first. */
export async function reviewsPage(
  s: Services,
  ask: ReviewsAsk,
): Promise<ReviewsPage> {
  const answer = await readReviews(s, ask);
  const entries = answer.reviews;
  const omitted = answer.omitted ?? 0;
  const counted = answer.total === undefined ? {} : { total: answer.total };
  if (entries.length === 0)
    return { rows: [], next: answer.cursor, omitted, ...counted };
  const [who, repo] = await Promise.all([
    people(s, reviewIds(entries)),
    repoNames(
      s,
      entries.map((e) => e.repoId),
    ),
  ]);
  return {
    rows: reviewRows(entries, who, repo),
    next: answer.cursor,
    omitted,
    ...counted,
  };
}

function waitingOf(entry: Listed, who: People): WaitingOn {
  if (entry.pull === null) return null;
  return {
    kind: entry.pull.waitingOn.kind,
    logins: entry.pull.waitingOn.accounts.map((id) => namedOf(who(id)).name),
  };
}

/**
 * What a cross-repository page says when the merged reads left owners out (past their 16 sources),
 * or null when nothing was: no cut goes unsaid.
 */
export const leftOut = (omitted: number): string | null =>
  omitted > 0
    ? `Repositories under ${omitted === 1 ? "1 more account aren't" : `${omitted} more accounts aren't`} included here.`
    : null;
