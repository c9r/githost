// Home's reads: the open pull requests (longest waiting first) across every repository the viewer
// reads, the feed since they last looked, and their feed marker, on repo's merged reads and the
// Inbox; what the agents the viewer answers for said last, and how their own agents stand
// (./agents.ts); the top of the order their work is in (./order.ts); and the people and
// repositories these name, from the directory in one batch each.
//
// Each section's read stands alone: one that fails leaves its section saying so (githost#135), and
// the rest of Home still shows. Only a spent subrequest budget fails the page, since that's a bug.
//
// Bounds, in subrequests: 8 first (the open pull requests, those requesting the viewer's review, the
// open items mentioning them, events, the marker, the viewer's own agents from auth, and where to
// read the agents' words), then each owner's newest words (at most HOME_OWNERS), then
// which Projects the named issues are on (at most ORDER_REPOS) and the orders shown (at most
// ORDERS_SHOWN), beside the people and repositories (2), plus 1 on a first run (the viewer's
// repositories), asked only when nothing is ready for them and they have no agents; then the feed's
// older page back toward the marker (./feed.ts), only if the page's budget leaves room after what's
// still to come. The depth gives way, never the budget.

import * as ReadsClient from "@githost/repo/reads";
import type { DecisionCard } from "../inbox/read";
import { issuePath, pullPath, runPath } from "../format";
import type { GitEvent } from "../api";
import { SubrequestBudgetExceeded } from "../budget";
import {
  eventIds,
  eventRows,
  readEvents,
  shownEvents,
  type EventsAsk,
} from "../events/read";
import { HOME_EVENTS, feedSince } from "./feed";
import { agentsSaid, ownAgents, type AgentSaid, type OwnAgent } from "./agents";
import { ORDER_REPOS, ORDERS_SHOWN, orderRepos, readOrders, type Order } from "./order";
import { homeRow, type HomeRow } from "./row";
import { feedSeen } from "../inbox/read";
import { people, type People } from "../repo/collab";
import {
  readReviews,
  repoNames,
  reviewIds,
  reviewRows,
  type Listed,
  type RepoNames,
} from "../reviews/read";
import { readyList, type ReadyItem } from "../ready-list";
import { stuckGroups, stuckOf, type StuckGroup } from "../account/stuck";
import { compactOf } from "../account/people-index";
import type { Services } from "../services/request";

/** The open pull requests Home reads. */
export const HOME_PULLS = 30;
/** Subrequests a page keeps spare after the feed's pages: whatever else a render asks. */
const FEED_SPARE = 1;
/** The repositories a first-run check reads: one page. */
const FIRST_RUN_REPOS = 100;

/** A read that failed, where the viewer should have had it: its section says so (githost#135). */
export const UNREAD = Symbol("unread");
export type Unread = typeof UNREAD;

/** `p`, or UNREAD where it failed. A spent budget isn't a failed read: it's a bug, and fails the page. */
async function orUnread<T>(p: Promise<T>): Promise<T | Unread> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof SubrequestBudgetExceeded) throw e;
    console.error("home: a read failed", e);
    return UNREAD;
  }
}

export interface Home {
  /** The stuck agents the viewer answers for, one group per cause, the latest first. */
  readonly stuck: readonly StuckGroup[];
  /** What's ready for the viewer, by lib/ready-list.ts's one rule, the longest waiting first. */
  readonly ready: readonly ReadyItem[];
  /** A read of the pull requests and issues failed: what's ready from them may be missing. */
  readonly pullsUnread: boolean;
  /** More open pull requests than HOME_PULLS: some ready for them may not be among these. */
  readonly truncated: boolean;
  /** A pull request's row, as Home draws it. */
  readonly rowOf: (e: Listed) => HomeRow | undefined;
  /** A repository's `owner/name` by id, where Home read it. */
  readonly repoOf: RepoNames;
  /** The viewer's own agents, as auth lists them, for a group's act (Fund $N); empty where unread. */
  readonly own: ReadonlyMap<string, OwnAgent>;
  /** The feed back to the marker (./feed.ts), oldest first; UNREAD where it failed. */
  readonly events: readonly GitEvent[] | Unread;
  /** Where the viewer's feed marker stands; undefined when never set. */
  readonly seen: number | undefined;
  /** Owners' repositories the merged reads left out (past their 16 sources), in either read. */
  readonly omitted: number;
  /** What the agents the viewer answers for said last, whoever spoke last first. */
  readonly agents: readonly AgentSaid[];
  /** A read of the viewer's agents they're entitled to failed: Home says so, never that they're silent. */
  readonly agentsUnread: boolean;
  /** The top of the order the work is in (./order.ts); UNREAD where it failed. */
  readonly orders: readonly Order[] | Unread;
  /** Whether any agent's words name an issue: without one, Home can't tell which order the work is in. */
  readonly named: boolean;
  /** Names the agents' ids (and the rest Home read). */
  readonly who: People;
}

/** Home's reads: see the bounds above. */
export async function readHome(s: Services): Promise<Home> {
  const ask: EventsAsk = {
    cursor: null,
    after: null,
    wait: 0,
    limit: HOME_EVENTS,
  };
  const viewer = s.viewerId;
  const open = (
    narrow: Parameters<typeof readReviews>[1]["narrow"],
    kind: "pull" | null = "pull",
  ) =>
    orUnread(
      readReviews(s, {
        filter: "all",
        state: "open",
        kind,
        repoId: null,
        q: null,
        cursor: null,
        limit: HOME_PULLS,
        sort: "waiting",
        ...(narrow === undefined ? {} : { narrow }),
      }),
    );
  const none: Promise<ReadsClient.ReviewsAnswer> = Promise.resolve({
    reviews: [],
    cursor: null,
    omitted: 0,
  });
  const [reviews, requested, mentioned, newestPage, marker, own, saying] = await Promise.all([
    open(undefined),
    viewer === null ? none : open({ requestedId: viewer }),
    viewer === null ? none : open({ mentionedId: viewer }, null),
    orUnread(readEvents(s, ask)),
    orUnread(feedSeen(s)),
    orUnread(ownAgents(s)),
    // The agents' words: 1 + HOME_OWNERS; its own failures are its `unread`.
    agentsSaid(s),
  ]);
  // Without the marker, what's new can't be told from what isn't: the feed reads as unread.
  const first = marker === UNREAD ? UNREAD : newestPage;
  const seen = marker === UNREAD ? undefined : marker;
  const agents = saying.agents;
  const named = orderRepos(agents);
  // Still to come once the feed is read: the orders, the people and repositories, and a first run's one.
  const after = ORDER_REPOS + ORDERS_SHOWN + 2 + 1;
  const feed =
    first === UNREAD
      ? UNREAD
      : await orUnread(
          feedSince(
            first,
            seen,
            s.budget.limit - s.budget.used - after - FEED_SPARE,
            (cursor, limit) => readEvents(s, { ...ask, cursor, limit }),
          ),
        );
  const kept = feed === UNREAD ? [] : shownEvents(feed, ask);
  const pages: readonly (ReadsClient.ReviewsAnswer | Unread)[] = [
    reviews,
    requested,
    mentioned,
  ];
  const pullsUnread = pages.some((p) => p === UNREAD);
  const page = (p: ReadsClient.ReviewsAnswer | Unread) =>
    p === UNREAD ? [] : p.reviews;
  const listed = [...page(reviews), ...page(requested), ...page(mentioned)];
  const [orders, who, repo] = await Promise.all([
    orUnread(readOrders(s, named)),
    people(s, [
      ...agents.map((a) => a.agentId),
      ...reviewIds(listed),
      ...eventIds(kept),
    ]),
    repoNames(s, [...listed.map((e) => e.repoId), ...kept.map((e) => e.repoId)]),
  ]);

  // Whom the viewer answers for: every agent whose words they read, and their own.
  const ownList = own === UNREAD ? [] : own;
  const answersFor = new Set<number>([
    ...agents.map((a) => a.agentId),
    ...ownList.map((a) => a.id),
  ]);
  const rowOf = new Map<Listed, HomeRow>();
  for (const r of reviewRows(listed, who, repo)) {
    const row = homeRow(r);
    if (row !== null) rowOf.set(r.entry, row);
  }
  // Stuck: auth's state for the viewer's own agents (it knows a spent budget and an unheard session
  // while the session lives), the Tenant's newest moment for the rest. Retired and revoked aren't here.
  const ownById = new Map(ownList.map((a) => [a.id, a]));
  const nowOf = new Map(agents.map((a) => [a.agentId, a.now]));
  const stuckIds = new Set<number>([...ownById.keys(), ...nowOf.keys()]);
  stuckIds.delete(s.viewerId ?? -1);
  const stuck = stuckGroups(
    [...stuckIds].flatMap((id) => {
      const o = ownById.get(id);
      const login = o?.login ?? who(id).login;
      return [
        {
          id,
          login,
          stuck: stuckOf({
            creatorLeft: o?.listed.creatorLeft ?? false,
            stopped: o !== undefined && o.listed.stop !== null,
            compact: o === undefined ? null : compactOf(o.listed),
            exhaustedAt: o?.listed.budget?.exhaustedAt ?? null,
            now: nowOf.get(id) ?? null,
          }),
        },
      ];
    }),
  );

  const ready = readyList({
    open: page(reviews),
    requested: page(requested),
    mentioned: page(mentioned),
    viewer,
    answersFor,
  });

  return {
    stuck,
    ready,
    pullsUnread,
    truncated: pages.some((p) => p !== UNREAD && p.cursor !== null),
    rowOf: (e) => rowOf.get(e),
    repoOf: repo,
    own: new Map(ownList.map((a) => [a.login, a])),
    events: feed === UNREAD ? UNREAD : eventRows(kept, who, repo),
    seen,
    omitted: Math.max(
      ...pages.map((p) => (p === UNREAD ? 0 : (p.omitted ?? 0))),
      feed === UNREAD ? 0 : (feed.omitted ?? 0),
    ),
    agents,
    agentsUnread: saying.unread || own === UNREAD,
    orders,
    named: named.length > 0,
    who,
  };
}

/** Whether the viewer has a repository they can push to: 1 call. Agents of their own are Home's own read. */
export async function firstRunOf(s: Services): Promise<boolean | null> {
  if (s.viewerId === null) return null;
  const repos = await s
    .withSeal(async (on) => {
      const { reads } = await s.rest(on);
      s.budget.spend("repo reads repos");
      return ReadsClient.repos(reads, {
        cursor: null,
        limit: FIRST_RUN_REPOS,
      });
    })
    .catch((): null => null);
  if (repos === null) return null;
  return !repos.repos.some(
    (r) => r.role === "write" || r.role === "maintain" || r.role === "admin",
  );
}

/** Of `ids` (the first MAX_READABLE), the repositories the viewer reads now, each by its `owner/name`: one readable read, none for none. */
export async function readableRepos(
  s: Services,
  ids: readonly number[],
): Promise<ReadonlyMap<number, string>> {
  if (ids.length === 0) return new Map();
  const found = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, {
      names: [],
      ids: ids.slice(0, ReadsClient.MAX_READABLE),
    });
  });
  return new Map(
    found.found.map((f) => [
      f.repo.repoId,
      `${f.repo.ownerLogin}/${f.repo.name}`,
    ]),
  );
}

/** Where a decision is decided (lib/account/at-work.ts, until decisions leave githost): the pull request, issue or run it's about. */
export function decisionHref(
  repo: string,
  subject: DecisionCard["subject"],
): string {
  if (subject.kind === "pull") return pullPath(repo, subject.number);
  if (subject.kind === "issue") return issuePath(repo, subject.number);
  return runPath(repo, subject.number);
}
