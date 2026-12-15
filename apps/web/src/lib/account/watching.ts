// The viewer's watches, as Settings → Watching reads and ends them: their Inbox's watches (repo's
// InboxClient, on the viewer's seal), each named by the directory. The Inbox lists them by watch id,
// a page at a time; the page groups each page's by repository, those whose repository is gone
// last.
//
// Bounds, in subrequests: myWatches 2 (the Inbox's page, then the directory's names for its
// repositories, at most WATCH_PAGE of them); unwatch 1.

import * as InboxClient from "@githost/repo/inbox";
import { reposByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";

/** How many watches a page lists (at most MAX_LOOKUP, so one directory read names them). */
export const WATCH_PAGE = 50;

/** A watch as the page shows it. */
export interface MyWatch {
  readonly id: string;
  /** Its repository's `owner/name`; null when the directory no longer has it. */
  readonly repo: string | null;
  readonly paths: readonly string[];
  /** The branch it follows, as given; null: the default branch, whichever it is. */
  readonly ref: string | null;
  /** When its thread last turned unread; null: never. */
  readonly lastRangAt: number | null;
}

/** A page of watches: the key the next page starts after (null on the last). */
export interface WatchPage {
  readonly items: readonly MyWatch[];
  readonly next: string | null;
}

/** A watch id, as a paging key: what the Inbox mints (letters, digits, `.`, `_`, `~`, `-`). */
export const watchKey = (k: string): boolean => /^[\w.~-]{1,100}$/.test(k);

const inboxAccess = async (s: Services, on: string | null) => ({
  InboxDomain: (await s.env()).InboxDomain,
  token: on ?? undefined,
});

/** The viewer's Inbox: 401 for a stranger, before any call. */
function viewerInbox(s: Services): { accountId: number } {
  if (s.viewerId === null)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return { accountId: s.viewerId };
}

/** A page of the viewer's watches, after watch `after`. */
export async function myWatches(
  s: Services,
  after: string | null,
): Promise<WatchPage> {
  const ref = viewerInbox(s);
  const answer = await s.withSeal(async (on) => {
    s.budget.spend("inbox watches");
    return InboxClient.watches(await inboxAccess(s, on), ref, {
      cursor: after,
      limit: WATCH_PAGE,
    });
  });
  s.budget.spend("directory repos by id");
  const repos = await reposByIds(
    await s.directory(),
    answer.watches.map((w) => w.repoId),
  );
  return {
    items: answer.watches.map((w) => {
      const r = repos.get(w.repoId);
      return {
        id: w.watchId,
        repo: r === undefined ? null : `${r.owner}/${r.name}`,
        paths: w.paths,
        ref: w.ref,
        lastRangAt: w.lastRangAt,
      };
    }),
    next: answer.next,
  };
}

/** Ends the viewer's watch `id`. */
export async function unwatch(s: Services, id: string): Promise<void> {
  const ref = viewerInbox(s);
  await s.withSeal(async (on) => {
    s.budget.spend("inbox unwatch");
    return InboxClient.deleteWatch(await inboxAccess(s, on), ref, id);
  });
}
