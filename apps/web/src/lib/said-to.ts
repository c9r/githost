// What a person said to one agent in a repository's conversation: their comments that @-mention it,
// newest first, and for each whether the agent's session heard it (the comment's own `mentioned`,
// kept when a session took the mention in). It was the repository Standing page's "What you said to
// them"; an agent's own page carries it now, beside the notes sent to it.
//
// Where it reads from (the seam): today, one page of one repository's comments of the last few days,
// the repository the agent's newest status names, so it only ever says what it found there: a comment
// past that page, or in another repository, isn't claimed absent, it's just not shown. agents-routes
// is adding the agent's own mentions as a route (its Inbox, by author, with heard), across every
// repository; when it lands, readSaidTo reads that instead, and the entries keep their shape.
//
// Subrequests: 1 (the repository's comments), or 0 with no repository or no viewer.

import * as IssuesClient from "@githost/repo/issues-client";
import { HttpError } from "@githost/lib/http-error";
import { onRepo } from "./repo/collab";
import { firstWords, type ListedComment } from "./standing/after";
import type { Services } from "./services/request";

/** The comments read: one page, the most a page holds, of these last days. */
const COMMENTS_READ = 100;
const DAYS = 3;
/** The most entries returned: the newest. */
export const SAID_TO_SHOWN = 10;

/** One comment of the viewer's that mentioned the agent. */
export interface SaidTo {
  readonly commentId: number;
  /** owner/name. */
  readonly repo: string;
  /** The issue's number, a numbered issue file's included. */
  readonly issue: number;
  readonly at: number;
  /** Its first line past its mentions, as a page quotes it. */
  readonly words: string;
  /** When the agent's session took it in, and which session; null while it hasn't. */
  readonly heard: {
    readonly at: number;
    readonly session: string | null;
  } | null;
}

/** The viewer's comments among `comments` that mention `agentId`, newest first, at most SAID_TO_SHOWN. */
export function saidTo(
  viewerId: number,
  agentId: number,
  repo: string,
  comments: readonly ListedComment[],
): SaidTo[] {
  return comments
    .filter((c) => c.author.accountId === viewerId)
    .flatMap((c) => {
      const m = (c.mentioned ?? []).find((x) => x.accountId === agentId);
      return m === undefined
        ? []
        : [
            {
              commentId: c.commentId,
              repo,
              issue: c.issue,
              at: c.createdAt,
              words: firstWords(c.body),
              heard: m.heard,
            },
          ];
    })
    .sort((a, b) => (b.at !== a.at ? b.at - a.at : b.commentId - a.commentId))
    .slice(0, SAID_TO_SHOWN);
}

/**
 * What the viewer said to an agent lately, in the repository `where` names (the one its newest status
 * is about). Empty for a stranger or with no repository; null when the read failed, which a page says
 * as such rather than showing nothing said (githost#135).
 */
export async function readSaidTo(
  s: Services,
  agentId: number,
  where: { readonly repoId: number; readonly repo: string } | null,
): Promise<SaidTo[] | null> {
  const viewer = s.viewerId;
  if (viewer === null || where === null) return [];
  const page = await onRepo(s, "repo issue comments", (a) =>
    IssuesClient.listRepoComments(a, where.repoId, {
      since: Date.now() - DAYS * 24 * 60 * 60 * 1000,
      limit: COMMENTS_READ,
    }),
  ).catch((e: unknown) => {
    // A refusal or a failing read says so; anything else (the page's budget spent) is a bug to see.
    if (e instanceof HttpError) return null;
    throw e;
  });
  return page === null ? null : saidTo(viewer, agentId, where.repo, page.items);
}
