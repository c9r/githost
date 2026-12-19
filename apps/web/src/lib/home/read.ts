// Home's reads: the open pull requests (longest waiting first) across every repository the viewer
// reads, on repo's merged reads; when they last said they were caught up, from the Inbox; what the
// agents they answer for said last (./agents.ts), what stopped them and what they spent
// (@githost/rest/home); the top of the order their work is in (./order.ts); and the people and
// repositories these name, from the directory in one batch each.
//
// Each section's read stands alone: one that fails leaves its section saying so (githost#135), and
// the rest of Home still shows. Only a spent subrequest budget fails the page, since that's a bug.
//
// Bounds, in subrequests, 19 and the shell's 2: 5 first (the open pull requests, those requesting the
// viewer's review, the open items mentioning them, the marker, and whose agents they answer for); then
// for the same owners, at most HOME_OWNERS, their agents' newest words and their totals (3 and 3),
// beside the owners' names (1); then which Projects the named issues are on (at most ORDER_REPOS) and
// the orders shown (at most ORDERS_SHOWN), 4 together, beside the people and repositories (2) and which
// of the repositories the agents name the viewer reads (1). A first run asks 1 more (the viewer's
// repositories), only with no agents, so never with the orders.

import * as ReadsClient from "@githost/repo/reads";
import type { DecisionCard } from "../inbox/read";
import { issuePath, pullPath, runPath } from "../format";
import { SubrequestBudgetExceeded } from "../budget";
import { agentsSaid, readsOf, type AgentSaid } from "./agents";
import { orderRepos, readOrders, type Order } from "./order";
import { agentsOwned, issuesReadable } from "./whose";
import { failingOf, type Failing } from "./failing";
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
import { currentZone } from "../format";
import * as HomeRest from "@githost/rest/home";
import type { Services } from "../services/request";

/** The open pull requests Home reads. */
export const HOME_PULLS = 30;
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
  /**
   * What stopped the agents the viewer answers for that nobody chose, by cause, and what those agents
   * spent, in the viewer's days (@githost/rest/home): UNREAD where it failed, null for an agent or a
   * stranger, who answer for none. An owner that failed alone is in its `left_out`.
   */
  readonly totals: HomeRest.Home | Unread | null;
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
  /** When they last said they were caught up (the Inbox's marker); undefined when never, UNREAD where it failed. */
  readonly seen: number | undefined | Unread;
  /** Owners' repositories the merged reads left out (past their 16 sources). */
  readonly omitted: number;
  /** What the agents the viewer answers for said last, whoever spoke last first. */
  readonly agents: readonly AgentSaid[];
  /** A read of the viewer's agents they're entitled to failed: Home says so, never that they're silent. */
  readonly agentsUnread: boolean;
  /** Agents may have spoken before this that Home didn't read (./agents.ts readBackTo); null where every one was read. */
  readonly readBackTo: number | null;
  /** The top of the order the work is in (./order.ts); UNREAD where it failed. */
  readonly orders: readonly Order[] | Unread;
  /** Whether any agent's words name an issue: without one, Home can't tell which order the work is in. */
  readonly named: boolean;
  /** The repositories the work is in whose default branch is failing (./failing.ts); UNREAD where it failed. */
  readonly failing: readonly Failing[] | Unread;
  /** Names the agents' ids (and the rest Home read). */
  readonly who: People;
}

/** What the owners' agents stopped on and spent, in the viewer's days: a call to each owner, and their names. */
function totalsOf(
  s: Services,
  owners: HomeRest.Owners,
): Promise<HomeRest.Home> {
  return s.withSeal(async (on) => {
    for (const id of owners.ids) s.budget.spend(`tenant home ${String(id)}`);
    s.budget.spend("directory owners' names");
    return HomeRest.home(await s.rest(on), currentZone() ?? null, owners);
  });
}

/** Home's reads: see the bounds above. */
export async function readHome(s: Services): Promise<Home> {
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
  const teams = readsOf(s);
  const [reviews, requested, mentioned, seen, saying, totals] =
    await Promise.all([
      open(undefined),
      viewer === null ? none : open({ requestedId: viewer }),
      viewer === null ? none : open({ mentionedId: viewer }, null),
      orUnread(feedSeen(s)),
      // Whose agents (1), then their words, HOME_OWNERS at most; its own failures are its `unread`.
      teams.then((t) => agentsSaid(s, t)),
      // And beside the words, one call to each owner and their names: what stopped, and what they spent.
      teams.then((t) =>
        t.owners === null
          ? t.unread
            ? UNREAD
            : null
          : orUnread(totalsOf(s, t.owners)),
      ),
    ]);
  const told = saying.agents;
  const named = orderRepos(told);
  const answering = (await teams).owners;
  const owners =
    answering === null ? [] : [...answering.ids, ...answering.past];
  const pages: readonly (ReadsClient.ReviewsAnswer | Unread)[] = [
    reviews,
    requested,
    mentioned,
  ];
  const pullsUnread = pages.some((p) => p === UNREAD);
  const page = (p: ReadsClient.ReviewsAnswer | Unread) =>
    p === UNREAD ? [] : p.reviews;
  const listed = [...page(reviews), ...page(requested), ...page(mentioned)];
  const [orders, who, repo, readable] = await Promise.all([
    orUnread(readOrders(s, named)),
    people(s, [...owners, ...told.map((a) => a.agentId), ...reviewIds(listed)]),
    repoNames(s, [...listed.map((e) => e.repoId)]),
    // The repositories the work is in: those the agents' words name, then those of the open pull
    // requests. One read says which the viewer reads, and whether each one's default branch passes.
    orUnread(
      readableRepos(s, [
        ...new Set([
          ...told.flatMap((a) => a.said?.issue?.repoId ?? []),
          ...listed.map((e) => e.repoId),
        ]),
      ]),
    ),
  ]);
  // Unread, no issue is named: the words still show.
  const agents = issuesReadable(
    told,
    readable === UNREAD ? new Map<number, string>() : readable.names,
  );

  // Whom the viewer answers for: every agent whose words they read, silent ones too, and any other
  // agent of an owner they are that wrote one of these, however many agents that owner has.
  const answersFor = new Set<number>([
    ...agents.map((a) => a.agentId),
    ...agentsOwned(
      listed.map((e) => e.authorId),
      (id) => who(id).agent_owner?.login,
      owners.map((id) => who(id).login),
    ),
  ]);
  const rowOf = new Map<Listed, HomeRow>();
  for (const r of reviewRows(listed, who, repo)) {
    const row = homeRow(r);
    if (row !== null) rowOf.set(r.entry, row);
  }
  const ready = readyList({
    open: page(reviews),
    requested: page(requested),
    mentioned: page(mentioned),
    viewer,
    answersFor,
  });

  return {
    totals,
    ready,
    pullsUnread,
    truncated: pages.some((p) => p !== UNREAD && p.cursor !== null),
    rowOf: (e) => rowOf.get(e),
    repoOf: repo,
    seen,
    omitted: Math.max(
      ...pages.map((p) => (p === UNREAD ? 0 : (p.omitted ?? 0))),
    ),
    agents,
    agentsUnread: saying.unread,
    readBackTo: saying.readBackTo,
    orders,
    named: named.length > 0,
    failing: readable === UNREAD ? UNREAD : readable.failing,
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

/**
 * Of `ids` (the first MAX_READABLE), the repositories the viewer reads now, each by its `owner/name`,
 * and those whose default branch is failing: one readable read, none for none.
 */
export async function readableRepos(
  s: Services,
  ids: readonly number[],
): Promise<{
  readonly names: ReadonlyMap<number, string>;
  readonly failing: readonly Failing[];
}> {
  if (ids.length === 0) return { names: new Map(), failing: [] };
  const found = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, {
      names: [],
      ids: ids.slice(0, ReadsClient.MAX_READABLE),
    });
  });
  return {
    names: new Map(
      found.found.map((f) => [
        f.repo.repoId,
        `${f.repo.ownerLogin}/${f.repo.name}`,
      ]),
    ),
    failing: failingOf(found.found.map((f) => f.repo)),
  };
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
