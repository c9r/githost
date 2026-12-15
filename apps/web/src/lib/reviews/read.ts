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
}

export interface ReviewsAsk {
  readonly filter: "involved" | "authored" | "all";
  readonly state: "open" | "closed" | "all";
  readonly kind: "issue" | "pull" | null;
  /** One repository's only; null: every repository the viewer reads. */
  readonly repoId: number | null;
  /** Words every title holds (repo searches titles); null lists without searching. */
  readonly q: string | null;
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

/** A page of the viewer's issues and pull requests, most recently updated first. */
export async function reviewsPage(
  s: Services,
  ask: ReviewsAsk,
): Promise<ReviewsPage> {
  const answer = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads reviews");
    return ReadsClient.reviews(reads, ask);
  });
  const entries = answer.reviews;
  if (entries.length === 0) return { rows: [], next: answer.cursor };
  const ids = entries.flatMap((e) => [
    e.authorId,
    ...(e.pull?.waitingOn.accounts ?? []),
  ]);
  const [who, repos] = await Promise.all([
    people(s, ids),
    (async () => {
      s.budget.spend("directory repos by id");
      return reposByIds(
        await s.directory(),
        entries.map((e) => e.repoId),
      );
    })(),
  ]);
  return {
    // An entry whose repository the directory no longer has (deleted since) is left out.
    rows: entries.flatMap((entry) => {
      const r = repos.get(entry.repoId);
      if (r === undefined) return [];
      return [
        {
          entry,
          repo: `${r.owner}/${r.name}`,
          author: namedOf(who(entry.authorId)),
          waitingOn: waitingOf(entry, who),
        },
      ];
    }),
    next: answer.cursor,
  };
}

function waitingOf(entry: Listed, who: People): WaitingOn {
  if (entry.pull === null) return null;
  return {
    kind: entry.pull.waitingOn.kind,
    logins: entry.pull.waitingOn.accounts.map((id) => namedOf(who(id)).name),
  };
}
