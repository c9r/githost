// A repository's standing, for someone who comes back to it: its board's open cards in the order
// people put them, what each agent says it's on and is assuming (./agents.ts), and what's ready for
// the viewer. ./standing.ts puts them together; this reads and names them.
//
// Bounds, in subrequests, after the repository's own two (lib/repo/page.ts): the board, the record
// summary, the open pull requests and the agents' statuses together (5, or 6 when the repository isn't the viewer's own); the first card's
// history (1), for who put it first; which other repositories a status names the viewer may read
// (1, only when one does); and everyone named (1). And what someone said to them here (1, only when someone has), or the sentence the viewer just sent (1). At most 11, whatever the repository holds.

import { HttpError } from "@githost/lib/http-error";
import type * as Record_ from "@githost/repo/record";
import * as RecordClient from "@githost/repo/record-client";
import * as ReadsClient from "@githost/repo/reads";
import type { User } from "../collab";
import { firstsOf, inRankOrder, type Account } from "../board-order";
import type { Decision } from "../record";
import { decisionOf } from "../repo/decision";
import { onRepo, peopleAndNames } from "../repo/collab";
import { recordPeople } from "../repo/record-summary";
import type { FoundRepo } from "../repo/page";
import { readReviews, reviewIds, type Listed } from "../reviews/read";
import type { Services } from "../services/request";
import { agentsNow } from "./agents";
import type { Answered } from "./answered";
import { readAnswers, type Answer, type Marked } from "./answers";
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
import type { BeliefRef } from "../repo/assumption";
import { sameGuess, underGuesses, type Guess, type Under } from "./telling";

/** The open pull requests read to find those ready for the viewer. */
const PULLS_READ = 30;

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
  /** What someone said to one of an agent's guesses. */
  readonly answerTo: (agentId: number, mark: Answered) => Answer;
  /** What's under one of the listed guesses: what someone said to it, or the way to say it. */
  readonly under: (a: Assumption<Record_.Card>) => Under;
  /** The board, just after a push, is still being read. */
  readonly pending: boolean;
  readonly decisions: readonly Decision[];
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
  told: BeliefRef | null,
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
      said.agents.flatMap((a) =>
        [
          a.status?.issue?.repoId,
          ...(assumedIn(a)?.answered ?? []).map((x) => x.repoId),
        ].flatMap((id) => (id == null || id === repoId ? [] : [id])),
      ),
    ),
  ];
  const [history, readable] = await Promise.all([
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
  ]);
  const put =
    top === undefined || history === null ? null : putFirst(top.rank, history);
  const pulls = reviews.reviews.filter((e) => isReady(e, s.viewerId));
  const asked = summary?.decisions?.forYou ?? [];
  const { who, named, revoked } = await peopleAndNames(
    s,
    [
      ...said.agents.map((a) => a.agentId),
      ...(put?.accountId == null ? [] : [put.accountId]),
      ...said.agents.flatMap((a) =>
        (assumedIn(a)?.answered ?? []).flatMap((x) => x.byId ?? []),
      ),
      ...reviewIds(pulls),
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
    told: (agentId, status, index) =>
      told !== null &&
      sameGuess(told, { agent: who(agentId).login, status, n: index + 1 }),
  });
  const reads = new Map(
    (readable?.found ?? []).map((f) => [
      f.repo.repoId,
      `${f.repo.ownerLogin}/${f.repo.name}`,
    ]),
  );
  // Every guess the page shows with a mark: this repository's answers come with their words.
  const marked = (agentId: number, mark: Answered): Marked => ({
    agent: who(agentId).login,
    mark,
  });
  const answerBy = await readAnswers(
    s,
    said.agents.flatMap((a) =>
      (assumedIn(a)?.answered ?? []).map((m) => marked(a.agentId, m)),
    ),
    {
      repo: (id) => (id === repoId ? full : reads.get(id)),
      who,
      viewerId: s.viewerId,
    },
    1,
  );
  const guessOf = (a: Assumption<Record_.Card>): Guess => ({
    ref: { agent: who(a.agentId).login, status: a.said.id, n: a.index + 1 },
    text: a.text,
    issue: a.said.issue,
    answered: a.answered,
  });
  const under = await underGuesses(
    s,
    told,
    standing.assuming.map(guessOf),
    // Kept in the issue's own repository; here, only where the viewer writes.
    ({ repoId: at }) =>
      at !== repoId
        ? reads.get(at)
        : found.detail.permissions?.push === true
          ? full
          : undefined,
    answerBy,
  );
  return {
    ...standing,
    under: (a) => under(guessOf(a)),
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
    answerTo: (agentId, mark) => answerBy(marked(agentId, mark)),
    unranked: open.length - standing.rows.length,
    pending: board?.pending ?? false,
    decisions: asked.map((d) => decisionOf(d, d.decision, who)),
    pulls: pulls.map((e) => ({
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
    })),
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
