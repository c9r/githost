// Home's reads: the open pull requests (newest first) across every repository the viewer reads, the feed since
// they last looked, and their feed marker, on repo's merged reads and the Inbox; what the agents the
// viewer answers for said last (./agents.ts); and the people and repositories these name, from the
// directory in one batch each.
//
// Bounds, in subrequests: 6 (reviews, events, the marker, the decisions asked; people,
// repositories), plus 1 when decisions are asked (which of their repositories the viewer still
// reads: a card from one they've lost isn't shown, as main's list skipped it), plus at most
// 1 + HOME_OWNERS for the agents' words, plus HEARD_REPOS for theirs where the Tenant doesn't answer
// them (./heard.ts), plus ORDER_REPOS + ORDERS_SHOWN for the top of the order (./order.ts: which Projects the named issues are on, then each order read), plus 2 on a first run (the viewer's repositories and
// agents), asked only when nothing is ready for them; then the feed's older pages, back toward the
// marker (./feed.ts): at most 1, and only as many as the page's budget leaves after what's still
// to come. The depth gives way, never the budget.

import * as ReadsClient from "@githost/repo/reads";
import type { AskedDecisions, GitEvent, Kind } from "../api";
import { listOwned } from "../account/agents";
import {
  eventIds,
  eventRows,
  readEvents,
  shownEvents,
  type EventsAsk,
} from "../events/read";
import { HOME_EVENTS, feedSince } from "./feed";
import { agentsSaid, HOME_OWNERS, type AgentSaid } from "./agents";
import { HEARD_REPOS, heardRepos, readHeard, withHeard } from "./heard";
import {
  ORDER_REPOS,
  ORDERS_SHOWN,
  orderRepos,
  readOrders,
  type Order,
} from "./order";
import { homeRow, type HomeRow } from "./row";
import {
  cardOf,
  decisionsAsked,
  feedSeen,
  type DecisionCard,
  type DecisionEntry,
} from "../inbox/read";
import { issuePath, pullPath, runPath } from "../format";
import { people, type People } from "../repo/collab";
import {
  readReviews,
  namedOf,
  repoNames,
  reviewIds,
  type Named,
  type RepoNames,
  reviewRows,
} from "../reviews/read";
import type { Services } from "../services/request";

/** The open pull requests Home reads. */
export const HOME_PULLS = 30;
/** Subrequests a page keeps spare after the feed's pages: whatever else a render asks. */
const FEED_SPARE = 1;
/** The repositories a first-run check reads: one page. */
const FIRST_RUN_REPOS = 100;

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
  /** What the agents the viewer answers for said last, whoever spoke last first. */
  readonly agents: readonly AgentSaid[];
  /** A read of the viewer's own agents failed: Home says so, never that they're silent (githost#135). */
  readonly agentsUnread: boolean;
  /** The top of the order in the repositories the agents work in most (./order.ts). */
  readonly orders: readonly Order[];
  /** Names the agents' ids (and the rest Home read). */
  readonly who: People;
}

/** Home's pull requests, feed, marker and agents' words: see the bounds above. */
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
      // Newest first: Ready for you shows a few, the newest (index.astro).
      sort: "updated",
    }),
    readEvents(s, ask),
    feedSeen(s),
    decisionsAsked(s),
  ]);
  // The agents' words: asked now, beside the feed's older pages, and counted in what's still to come.
  const saying = agentsSaid(s);
  // And where the Tenant doesn't answer an agent's words to this viewer, the repositories' (./heard.ts).
  const hearing = readHeard(s, heardRepos(first.events));
  // Still to come once the feed is read: the people and repositories it names, the agents' words,
  // and a first run's two (asked only when nothing is ready for the viewer).
  // The cards Home shows: a decision file's isn't one (cardOf).
  const held = decisions.decisions.flatMap((entry) => {
    const card = cardOf(entry);
    return card === null ? [] : [{ entry, card }];
  });
  const askedIn = [...new Set(held.map(({ entry }) => entry.repoId))];
  const after =
    2 +
    (askedIn.length > 0 ? 1 : 0) +
    1 +
    HOME_OWNERS +
    HEARD_REPOS +
    ORDER_REPOS +
    ORDERS_SHOWN +
    2;
  const feed = await feedSince(
    first,
    seen,
    s.budget.limit - s.budget.used - after - FEED_SPARE,
    (cursor, limit) => readEvents(s, { ...ask, cursor, limit }),
  );
  const kept = shownEvents(feed, ask);
  // Which of the decisions' repositories the viewer reads now: the Inbox keeps a card after its
  // reader loses the repository (or it's deleted), and the card must not say what's asked there.
  const reading = readableRepos(s, askedIn);
  const [{ agents: said, unread }, heard] = await Promise.all([
    saying,
    hearing,
  ]);
  const [orders, who, repo, readable] = await Promise.all([
    readOrders(s, orderRepos(said)),
    people(s, [
      ...said.map((a) => a.agentId),
      ...reviewIds(reviews.reviews),
      ...eventIds(kept),
      // A held decision names its asker by id alone.
      ...held.flatMap(({ card }) => {
        const by = card.askedBy;
        return by !== null && by.accountId !== null && by.login === null
          ? [by.accountId]
          : [];
      }),
    ]),
    repoNames(s, [
      ...reviews.reviews.map((e) => e.repoId),
      ...kept.map((e) => e.repoId),
      ...askedIn,
    ]),
    reading,
  ]);
  const shownHeld = held.filter(({ entry }) => readable.has(entry.repoId));
  const rows = reviewRows(reviews.reviews, who, repo).flatMap((r) => {
    const row = homeRow(r);
    return row === null ? [] : [row];
  });
  return {
    rows,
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
      decisions.total - (decisions.decisions.length - shownHeld.length),
    ),
    events: eventRows(kept, who, repo),
    seen,
    agentsUnread: unread,
    agents: withHeard(
      said,
      new Set(kept.flatMap((e) => (e.actorId === null ? [] : [e.actorId]))),
      heard,
      repo,
    ),
    orders,
    who,
  };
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

/**
 * Whether the viewer has a repository they can push to and an agent of their own: 2 calls. Null when
 * either read fails, however: that only keeps the first-run steps off a Home that has its own
 * sections to say what failed, so it isn't githost#135's empty-for-failed case (feeds).
 */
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

/** Where a decision is decided: the pull request, issue or run it's about. */
export function decisionHref(
  repo: string,
  subject: DecisionCard["subject"],
): string {
  if (subject.kind === "pull") return pullPath(repo, subject.number);
  if (subject.kind === "issue") return issuePath(repo, subject.number);
  return runPath(repo, subject.number);
}

/** The decisions asked of the viewer as Home's cards; those it can't show aren't counted. */
function askedOf(
  held: readonly { entry: DecisionEntry; card: DecisionCard }[],
  who: People,
  repo: RepoNames,
  total: number,
): AskedDecisions {
  const items = held.flatMap(({ entry, card }) => {
    const where = repo(entry.repoId);
    if (where === undefined) return [];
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
        page: decisionHref(where, card.subject),
        title: card.title,
        asked_by:
          named === null || named.name === ""
            ? null
            : { ...named, at: asked, pushed_by: null },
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
