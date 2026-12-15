// Home's reads: the open pull requests (longest waiting first) across every repository the viewer reads, the feed since
// they last looked, and their feed marker, on repo's merged reads and the Inbox; the people and
// repositories both name, from the directory in one batch each; and the conflicting paths of the
// first few pull requests that conflict, from each one's merge box.
//
// Bounds, in subrequests: 6 (reviews, events, the marker, the decisions asked; people,
// repositories), plus 1 when decisions are asked (which of their repositories the viewer still
// reads: a card from one they've lost isn't shown, as main's list skipped it), plus at most CONFLICTS_LISTED merge boxes, plus 2 on a first run (the viewer's
// repositories and agents), asked only when nothing waits on them; then the feed's older pages,
// back toward the marker (./feed.ts): at most 4, and only as many as the page's budget leaves
// after what's still to come. The depth gives way, never the budget.

import { HttpError } from "@githost/lib/http-error";
import type * as Merge from "@githost/repo/merge";
import * as MergeClient from "@githost/repo/merge-client";
import * as ReadsClient from "@githost/repo/reads";
import type {
  AskedDecisions,
  GitEvent,
  Kind,
  Mergeable,
  Review,
  ReviewState,
} from "../api";
import { listOwned } from "../account/agents";
import {
  eventIds,
  eventRows,
  readEvents,
  shownEvents,
  type EventsAsk,
} from "../events/read";
import { HOME_EVENTS, feedSince } from "./feed";
import {
  cardOf,
  decisionsAsked,
  feedSeen,
  type DecisionCard,
  type DecisionEntry,
} from "../inbox/read";
import { issuePath, pullPath, runPath } from "../format";
import { decisionPath } from "../record";
import { onRepo, people, type People } from "../repo/collab";
import {
  readReviews,
  namedOf,
  repoNames,
  reviewIds,
  type Named,
  type RepoNames,
  reviewRows,
  type ReviewRow,
} from "../reviews/read";
import type { Services } from "../services/request";

/** The open pull requests Home reads. */
export const HOME_PULLS = 30;
/** Subrequests a page keeps spare after the feed's pages: whatever else a render asks. */
const FEED_SPARE = 1;
/** The conflicting pull requests whose paths Home shows; past them, the list of conflicts. */
export const CONFLICTS_LISTED = 5;
/** The repositories a first-run check reads: one page. */
const FIRST_RUN_REPOS = 100;

/** An open pull request as Home's sections draw it. */
export interface HomeRow {
  readonly repo: string;
  readonly repoId: number;
  readonly id: number;
  readonly title: string;
  /** Its author's full login, and an agent's owner. */
  readonly author: string;
  readonly authorKind: Kind;
  readonly authorOwner: string | undefined;
  /** The branch it merges into. */
  readonly target: string;
  readonly state: ReviewState;
  readonly mergeable: Mergeable;
  /** The first conflicting paths, for the first CONFLICTS_LISTED that conflict; null unread. */
  readonly conflicts: readonly string[] | null;
  /** How many paths conflict, past `conflicts`. */
  readonly conflictCount: number;
  readonly revision: number;
  /** The viewer's verdict at the current head, if any. */
  readonly myVerdict: "approve" | "reject" | undefined;
  /** Null until the engine has counted it. */
  readonly size: { files: number; adds: number; dels: number } | null;
  readonly checks: Review["checks"];
  readonly waitingOn: Review["waitingOn"];
  readonly draft: boolean;
  readonly updatedAt: number;
  readonly commentCount: number;
  /** The viewer may review it: write, maintain or admin where it lives. */
  readonly canReview: boolean;
}

export interface Home {
  readonly rows: readonly HomeRow[];
  /** More open pull requests than HOME_PULLS. */
  readonly truncated: boolean;
  /** The feed back to the marker (./feed.ts), oldest first. */
  readonly events: readonly GitEvent[];
  /** Where the viewer's feed marker stands; undefined when never set. */
  readonly seen: number | undefined;
  /** The feed holds more than Home read, which reaches back to `oldest` (before filtering). */
  readonly feedMore: boolean;
  readonly oldest: number | null;
  /** Owners' repositories the merged reads left out (past their 16 sources), in either read. */
  readonly omitted: number;
  /** The decisions asked of the viewer, oldest asked first, and how many are open. */
  readonly asked: AskedDecisions;
}

const STATE: Record<
  "none" | "commented" | "approved" | "changes_requested",
  ReviewState
> = {
  none: "open",
  commented: "open",
  approved: "approved",
  changes_requested: "rejected",
};
const MERGEABLE: Record<"clean" | "conflicting" | "unknown", Mergeable> = {
  clean: "clean",
  conflicting: "conflict",
  unknown: "unknown",
};

/** A check's URL as a link may carry it: http(s) only (a CI names it, so never javascript:). */
function webUrl(url: string | null): string | null {
  if (url === null) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

function homeRow(r: ReviewRow): HomeRow | null {
  const { entry } = r;
  const pull = entry.pull;
  if (pull === null) return null;
  return {
    repo: r.repo,
    repoId: entry.repoId,
    id: entry.number,
    title: entry.title,
    author: r.author.name,
    authorKind: r.author.kind,
    authorOwner: r.author.forWhom,
    target: pull.baseRef,
    state: STATE[pull.reviewState],
    mergeable: MERGEABLE[pull.mergeable],
    conflicts: null,
    conflictCount: 0,
    revision: pull.revision,
    // Only a verdict at the current head counts: a push since asks for the viewer's review again.
    myVerdict:
      pull.myVerdict === null || !pull.myVerdict.current
        ? undefined
        : pull.myVerdict.state === "approved"
          ? "approve"
          : pull.myVerdict.state === "changes_requested"
            ? "reject"
            : undefined,
    size:
      pull.changedFiles === null ||
      pull.additions === null ||
      pull.deletions === null
        ? null
        : {
            files: pull.changedFiles,
            adds: pull.additions,
            dels: pull.deletions,
          },
    // The head's failing required checks, kept on the review entry by repo: they put it on its
    // author. A head with none shows no state (the overall roll-up isn't on the entry).
    checks:
      pull.failingRequired.length === 0
        ? null
        : {
            state: "failing",
            failing: pull.failingRequired.map((name, i) => ({
              name,
              required: true,
              url: webUrl(pull.failingUrls[i] ?? null),
            })),
          },
    waitingOn: r.waitingOn,
    draft: pull.draft,
    updatedAt: entry.updatedAt,
    commentCount: entry.comments,
    canReview:
      entry.role === "write" ||
      entry.role === "maintain" ||
      entry.role === "admin",
  };
}

/** Home's pull requests, feed and marker: 5 calls, and a merge box per listed conflict. */
export async function readHome(s: Services): Promise<Home> {
  const ask: EventsAsk = {
    cursor: null,
    after: null,
    wait: 0,
    limit: HOME_EVENTS,
  };
  const [reviews, first, seen, decisions] = await Promise.all([
    readReviews(s, {
      filter: "all",
      state: "open",
      kind: "pull",
      repoId: null,
      q: null,
      cursor: null,
      limit: HOME_PULLS,
      sort: "waiting",
    }),
    readEvents(s, ask),
    feedSeen(s),
    decisionsAsked(s),
  ]);
  // Still to come once the feed is read: the people and repositories it names, a merge box per
  // conflict listed, and a first run's two (asked only when nothing waits, so never with boxes).
  const conflicts = reviews.reviews.filter(
    (e) =>
      e.pull !== null && !e.pull.draft && e.pull.mergeable === "conflicting",
  ).length;
  const askedIn = [...new Set(decisions.decisions.map((d) => d.repoId))];
  const after =
    2 +
    (askedIn.length > 0 ? 1 : 0) +
    Math.max(Math.min(conflicts, CONFLICTS_LISTED), 2);
  const feed = await feedSince(
    first,
    seen,
    s.budget.limit - s.budget.used - after - FEED_SPARE,
    (cursor) => readEvents(s, { ...ask, cursor }),
  );
  const kept = shownEvents(feed, ask);
  // Which of the decisions' repositories the viewer reads now: the Inbox keeps a card after its
  // reader loses the repository (or it's deleted), and the card must not say what's asked there.
  const reading = readableIds(s, askedIn);
  const held = decisions.decisions.map((entry) => ({
    entry,
    card: cardOf(entry),
  }));
  const [who, repo, readable] = await Promise.all([
    people(s, [
      ...reviewIds(reviews.reviews),
      ...eventIds(kept),
      // A held decision names its asker by id alone.
      ...held.flatMap(({ card }) => {
        const by = card === null ? null : card.askedBy;
        return by !== null && by.accountId !== null && by.login === null
          ? [by.accountId]
          : [];
      }),
    ]),
    repoNames(s, [
      ...reviews.reviews.map((e) => e.repoId),
      ...kept.map((e) => e.repoId),
      ...decisions.decisions.map((d) => d.repoId),
    ]),
    reading,
  ]);
  const shownHeld = held.filter(({ entry }) => readable.has(entry.repoId));
  const rows = reviewRows(reviews.reviews, who, repo).flatMap((r) => {
    const row = homeRow(r);
    return row === null ? [] : [row];
  });
  return {
    rows: await withConflicts(s, rows),
    truncated: reviews.cursor !== null,
    feedMore: feed.cursor !== null,
    oldest: feed.events.reduce<number | null>(
      (n, e) => (n === null || e.at < n ? e.at : n),
      null,
    ),
    omitted: Math.max(reviews.omitted ?? 0, feed.omitted ?? 0),
    asked: askedOf(
      shownHeld,
      who,
      repo,
      decisions.total - (held.length - shownHeld.length),
    ),
    events: eventRows(kept, who, repo),
    seen,
  };
}

/** Of `ids` (at most DECISIONS_LISTED), the repositories the viewer reads now: one readable read, none for none. */
async function readableIds(
  s: Services,
  ids: readonly number[],
): Promise<ReadonlySet<number>> {
  if (ids.length === 0) return new Set();
  const found = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, { names: [], ids });
  });
  return new Set(found.found.map((f) => f.repo.repoId));
}

/** The first CONFLICTS_LISTED conflicting rows with their paths, from each one's merge box. */
async function withConflicts(
  s: Services,
  rows: readonly HomeRow[],
): Promise<HomeRow[]> {
  const listed = rows
    .filter((r) => !r.draft && r.mergeable === "conflict")
    .slice(0, CONFLICTS_LISTED);
  const found = new Map(
    await Promise.all(
      listed.map(async (r): Promise<[string, Merge.MethodState | null]> => {
        const box = await onRepo(s, "repo merge box", (a) =>
          MergeClient.readMergeBox(a, r.repoId, r.id),
        ).catch((e: unknown): null => {
          // Gone or not readable since the list: its row says the files aren't listed.
          if (e instanceof HttpError && (e.status === 403 || e.status === 404))
            return null;
          throw e;
        });
        return [`${r.repoId}#${r.id}`, box?.gate.methods?.merge ?? null];
      }),
    ),
  );
  return rows.map((r) => {
    const m = found.get(`${r.repoId}#${r.id}`);
    return m === undefined || m === null
      ? r
      : { ...r, conflicts: m.conflicts, conflictCount: m.conflictCount };
  });
}

/** Whether the viewer has a repository they can push to and an agent of their own: 2 calls. */
export async function firstRunOf(
  s: Services,
  me: { readonly name: string },
): Promise<boolean | null> {
  const viewer = s.viewerId;
  if (viewer === null) return null;
  const [repos, agents] = await Promise.all([
    s
      .withSeal(async (on) => {
        const { reads } = await s.rest(on);
        s.budget.spend("repo reads repos");
        return ReadsClient.repos(reads, {
          cursor: null,
          limit: FIRST_RUN_REPOS,
        });
      })
      .catch((): null => null),
    listOwned(s, { id: viewer, login: me.name }, null).catch((): null => null),
  ]);
  if (repos === null || agents === null) return null;
  return (
    !repos.repos.some(
      (r) => r.role === "write" || r.role === "maintain" || r.role === "admin",
    ) && agents.items.length === 0
  );
}

/** Where a decision is decided: a file's page, or the pull request, issue or run it's about. */
function decisionHref(
  repo: string,
  path: string,
  subject: DecisionCard["subject"],
): string {
  if (subject === null) return decisionPath(repo, path);
  if (subject.kind === "pull") return pullPath(repo, subject.number);
  if (subject.kind === "issue") return issuePath(repo, subject.number);
  return runPath(repo, subject.number);
}

/** The decisions asked of the viewer as Home's cards; those it can't show aren't counted. */
function askedOf(
  held: readonly { entry: DecisionEntry; card: DecisionCard | null }[],
  who: People,
  repo: RepoNames,
  total: number,
): AskedDecisions {
  const items = held.flatMap(({ entry, card }) => {
    const where = repo(entry.repoId);
    if (card === null || where === undefined) return [];
    const by = card.askedBy;
    const named =
      by === null
        ? null
        : by.login !== null
          ? { login: by.login, name: by.login }
          : by.accountId !== null
            ? askerOf(namedOf(who(by.accountId)))
            : { login: null, name: by.name ?? "" };
    const asked = new Date(entry.askedAt).toISOString();
    return [
      {
        repo: where,
        path: entry.path,
        page: decisionHref(where, entry.path, card.subject),
        project: card.project,
        title: card.title,
        for: [],
        asked_by:
          named === null || named.name === ""
            ? null
            : { ...named, at: asked, pushed_by: null },
        recommend: card.recommend,
        options: [...card.options],
        updated: new Date(card.updatedAt ?? entry.askedAt).toISOString(),
      },
    ];
  });
  return { items, total: total - (held.length - items.length) };
}

/** An asker named by id: an agent with whom it acts for, so Who reads "builder-1 for ada". */
function askerOf(n: Named): {
  login: string;
  name: string;
  kind: Kind;
  owner: string | undefined;
} {
  return { login: n.name, name: n.name, kind: n.kind, owner: n.forWhom };
}
