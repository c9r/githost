// A repository's standing, for someone who comes back to it: its board's open cards in the order
// people put them, what each agent says it's on and is assuming (./agents.ts), and what's ready for
// the viewer. ./standing.ts puts them together; this reads and names them.
//
// Bounds, in subrequests, after the repository's own two (lib/repo/page.ts): the board, the record
// summary, the open pull requests and the agents' statuses together (5, or 6 when the repository isn't the viewer's own); the first card's
// history (1), for who put it first; which other repositories a status names the viewer may read
// (1, only when one does); what was said since on the guesses' issues here (1, only when there's a
// guess on one: ./after.ts); and everyone named (1). At most 10, whatever the repository holds.

import { HttpError } from "@githost/lib/http-error";
import type * as Record_ from "@githost/repo/record";
import * as IssuesClient from "@githost/repo/issues-client";
import * as RecordClient from "@githost/repo/record-client";
import * as ReadsClient from "@githost/repo/reads";
import type { User } from "../collab";
import { firstsOf, inRankOrder, type Account } from "../board-order";
import { onRepo, peopleAndNames } from "../repo/collab";
import { recordPeople } from "../repo/record-summary";
import type { FoundRepo } from "../repo/page";
import { readReviews, reviewIds, type Listed } from "../reviews/read";
import type { Services } from "../services/request";
import { afterGuess, type After, type ListedComment } from "./after";
import { agentsNow } from "./agents";
import { assumedFor, type Assumed } from "./assumed";
import {
  assumedIn,
  countWords,
  putFirst,
  standingOf,
  type Assumption,
  type NamedIssue,
  type Standing,
} from "./standing";

/** The open pull requests read to find those ready for the viewer. */
const PULLS_READ = 30;
/** The comments read since the oldest guess on an issue here: one page, the most a page holds. */
const COMMENTS_READ = 100;

/** A pull request ready for the viewer's review. */
export interface ReadyPull {
  readonly number: number;
  readonly title: string;
  readonly author: User;
  readonly authorId: number;
  readonly updatedAt: number;
  /** What its author was assuming, as ./assumed.ts ties it to this pull request. Read from its newest
   *  status alone, so it can leave one out (the pull request's own page reads them all). */
  readonly assuming: readonly Assumed[];
}

export interface StandingPage extends Standing<Record_.Card> {
  /** Who gave the first card its place and when; null where its history doesn't say. */
  readonly putBy: { readonly at: number; readonly who: User | null } | null;
  /** Whether that was the viewer. */
  readonly putByViewer: boolean;
  /** The count in words; null when there's nothing to count. */
  readonly words: string | null;
  /** Open cards nobody has given a place. */
  readonly unranked: number;
  /** Whether every agent whose beliefs are listed is the viewer's own. */
  readonly assumingYours: boolean;
  /** What followed one of the listed guesses: a comment that named its agent on its issue, and
   *  whether the agent has said anything since; null where nothing read says so. */
  readonly after: (a: Assumption<Record_.Card>) => After | null;
  /** The board, just after a push, is still being read. */
  readonly pending: boolean;
  readonly pulls: readonly ReadyPull[];
  readonly who: (id: number) => User;
  readonly named: (name: string) => Account | undefined;
  /** The closed card an issue of this repository is, where the board has it: an agent can still be on one. */
  readonly closedCard: (issue: NamedIssue) => Record_.Card | undefined;
  /** Whether the viewer may read the repository a status names. */
}

const none =
  <T>(empty: T) =>
  (e: unknown): T => {
    if (e instanceof HttpError && e.status === 404) return empty;
    throw e;
  };

/** Whether a card's own schema, or the page's, says it's closed. */
function openCards(board: Record_.Board | null): Record_.Card[] {
  const schema = board?.schema ?? null;
  if (board === null || schema === null) return [];
  return board.columns
    .flatMap((c) => c.cards)
    .filter((c) =>
      c.schema === null
        ? c.column === null || c.column !== schema.closed
        : c.state === null || c.state !== c.schema.states.at(-1),
    );
}

/** Ready for this viewer's review: theirs to review, nothing in the way, and no verdict on it yet. */
export function isReady(e: Listed, viewer: number | null): boolean {
  const { pull } = e;
  return (
    pull !== null &&
    viewer !== null &&
    e.authorId !== viewer &&
    (e.role === "write" || e.role === "maintain" || e.role === "admin") &&
    !pull.draft &&
    pull.mergeable !== "conflicting" &&
    pull.failingRequired.length === 0 &&
    pull.waitingOn.kind !== "author" &&
    (pull.myVerdict === null || !pull.myVerdict.current)
  );
}

export async function readStanding(
  s: Services,
  found: FoundRepo,
  owner: string,
): Promise<StandingPage> {
  const { repoId } = found;
  const full = found.detail.full_name ?? `${owner}/${found.detail.name}`;
  const [board, summary, reviews, said] = await Promise.all([
    onRepo(s, "repo board", (a) =>
      RecordClient.readBoard(a, repoId, { project: "" }),
    ).catch(none<Record_.Board | null>(null)),
    onRepo(s, "repo record", (a) =>
      RecordClient.readRecord(a, repoId, ""),
    ).catch(none<Record_.Summary | null>(null)),
    readReviews(s, {
      filter: "all",
      state: "open",
      kind: "pull",
      repoId,
      q: null,
      cursor: null,
      limit: PULLS_READ,
      sort: "waiting",
    }),
    agentsNow(s, repoId, found.view.repo.tenantId, full),
  ]);
  const open = openCards(board);
  const openPaths = new Set(open.map((c) => c.path));
  const closed = (board?.columns ?? [])
    .flatMap((c) => c.cards)
    .filter((c) => !openPaths.has(c.path));
  const firsts = firstsOf(inRankOrder(open));
  const top = firsts.length === 1 ? firsts[0] : undefined;
  const beyond = [
    ...new Set(
      said.agents.flatMap((a) => {
        const id = a.status?.issue?.repoId;
        return id === undefined || id === repoId ? [] : [id];
      }),
    ),
  ];
  // Where each agent's guesses were said, when that's an issue of this repository: its number.
  const numberHere = (i: NamedIssue | null): number | null =>
    i === null || i.repoId !== repoId
      ? null
      : "number" in i
        ? i.number
        : ([...open, ...closed].find((c) => c.path === i.path)?.number ?? null);
  const guessed = said.agents.flatMap((a) => {
    const at = assumedIn(a);
    const issue =
      at === null || at.assuming.length === 0 ? null : numberHere(at.issue);
    return at === null || issue === null ? [] : [{ agent: a, at, issue }];
  });
  const since = Math.min(...guessed.map((g) => g.at.at));
  const [history, readable, comments] = await Promise.all([
    top === undefined
      ? null
      : onRepo(s, "repo record file", (a) =>
          RecordClient.readRecordFile(a, repoId, top.path),
        ).then((c) => c.history, none(null)),
    beyond.length === 0
      ? null
      : s.withSeal(async (on) => {
          s.budget.spend("repo reads readable");
          const { reads } = await s.rest(on);
          return ReadsClient.readable(reads, {
            names: [],
            ids: beyond.slice(0, ReadsClient.MAX_READABLE),
          });
        }),
    guessed.length === 0
      ? []
      : onRepo(s, "repo issue comments", (a) =>
          IssuesClient.listRepoComments(a, repoId, {
            since: since + 1,
            limit: COMMENTS_READ,
          }),
        ).then(
          (page): readonly ListedComment[] => page.items,
          none<readonly ListedComment[]>([]),
        ),
  ]);
  // Who wrote a comment that may name an agent on its guess's issue, so the page can say who asked.
  const askers = comments.flatMap((c) =>
    c.body.includes("@") &&
    guessed.some((g) => g.issue === c.issue && c.createdAt > g.at.at)
      ? [c.author.accountId]
      : [],
  );
  const put =
    top === undefined || history === null ? null : putFirst(top.rank, history);
  const pulls = reviews.reviews.filter((e) => isReady(e, s.viewerId));
  const { who, named, revoked } = await peopleAndNames(
    s,
    [
      ...said.agents.map((a) => a.agentId),
      ...(put?.accountId == null ? [] : [put.accountId]),
      ...reviewIds(pulls),
      ...askers,
      // Who has worked here: a file names an agent bare ("scout"), and whose it is comes from them.
      ...(summary === null ? [] : recordPeople(summary)),
    ],
    open.flatMap((c) => [...c.assignees]),
    owner,
  );
  const standing = standingOf({
    repoId,
    open,
    agents: said.agents,
    firstAt: put?.at ?? null,
    isAgent: (name, id) =>
      named(name)?.login.toLowerCase() === who(id).login.toLowerCase(),
    isRevoked: revoked,
    now: Date.now(),
  });
  const afters = new Map(
    guessed.flatMap((g) => {
      const after = afterGuess(
        {
          agent: who(g.agent.agentId).login,
          ownerId: g.agent.ownerId,
          issue: g.issue,
          at: g.at.at,
        },
        comments,
        g.agent.status === null
          ? null
          : { at: g.agent.status.at, text: g.agent.status.text },
      );
      return after === null
        ? []
        : [[`${g.agent.agentId}.${g.at.id}`, after] as const];
    }),
  );
  const reads = new Map(
    (readable?.found ?? []).map((f) => [
      f.repo.repoId,
      `${f.repo.ownerLogin}/${f.repo.name}`,
    ]),
  );
  const ready = pulls.map((e) => ({
    number: e.number,
    title: e.title,
    author: who(e.authorId),
    authorId: e.authorId,
    updatedAt: e.updatedAt,
    assuming: assumedFor(
      said.agents.flatMap((a) =>
        a.agentId === e.authorId ? (assumedIn(a) ?? []) : [],
      ),
      // The list holds no body, so a status about another issue than one only the body names is
      // still shown here; the pull request's own page knows better.
      {
        repoId,
        number: e.number,
        repo: full,
        text: e.title,
        openedAt: e.createdAt,
      },
    ),
  }));
  return {
    ...standing,
    putBy:
      put === null
        ? null
        : {
            at: put.at,
            who: put.accountId === null ? null : who(put.accountId),
          },
    putByViewer:
      put !== null && put.accountId !== null && put.accountId === s.viewerId,
    words:
      standing.count === null
        ? null
        : countWords(standing.count, {
            more: said.more,
            yours: said.agents.every((a) => a.ownerId === s.viewerId),
          }),
    assumingYours: standing.assuming.every((a) =>
      said.agents.some(
        (x) => x.agentId === a.agentId && x.ownerId === s.viewerId,
      ),
    ),
    after: (a) => afters.get(`${a.agentId}.${a.said.id}`) ?? null,
    unranked: open.length - standing.rows.length,
    pending: board?.pending ?? false,
    pulls: ready,
    who,
    named,
    closedCard: (issue) =>
      issue.repoId !== repoId
        ? undefined
        : closed.find((c) =>
            "path" in issue ? c.path === issue.path : c.number === issue.number,
          ),
  };
}
