// A repository's standing, for someone who comes back to it: its board's open cards in the order
// people put them, what each agent says it's on and is assuming (./agents.ts), and what's ready for
// the viewer. ./standing.ts puts them together; this reads and names them.
//
// Bounds, in subrequests, after the repository's own two (lib/repo/page.ts): the board, the record
// summary, the open pull requests and the agents' statuses together (5, or 6 when the repository isn't the viewer's own); the first card's
// history (1), for who put it first; which other repositories a status names the viewer may read
// (1, only when one does); the comments of the last few days, for what the viewer asked their
// agents (1, when signed in and some agent has said something here: ./after.ts); and everyone named
// (1); and, for someone signed in, their marker for this page and the default branch's newest
// updates, for what happened since they were last caught up (2: ./since.ts). At most 12, whatever
// the repository holds.

import { HttpError } from "@githost/lib/http-error";
import type * as Record_ from "@githost/repo/record";
import * as IssuesClient from "@githost/repo/issues-client";
import * as RecordClient from "@githost/repo/record-client";
import * as ReadsClient from "@githost/repo/reads";
import type { User } from "../collab";
import { agentShown } from "../format";
import { firstsOf, inRankOrder, type Account } from "../board-order";
import { onRepo, peopleAndNames } from "../repo/collab";
import { recordPeople } from "../repo/record-summary";
import type { FoundRepo } from "../repo/page";
import { readReviews, reviewIds, type Listed } from "../reviews/read";
import type { Services } from "../services/request";
import { askedBy, type Asked, type ListedComment } from "./after";
import { LANDED_READ, sinceOf, standingMark, type Since } from "./since";
import { markSeen } from "../inbox/read";
import { readLogPage } from "../repo/ref-log";
import type * as Repo from "@githost/repo/repo";
import { agentsNow } from "./agents";
import { runOf } from "./run";
import { assumedFor, type Assumed } from "./assumed";
import {
  assumedIn,
  countWords,
  putFirst,
  standingOf,
  type NamedIssue,
  type Standing,
} from "./standing";

/** The open pull requests read to find those ready for the viewer. */
const PULLS_READ = 30;
/** The comments read for what the viewer asked: one page, the most a page holds, of these last days. */
const COMMENTS_READ = 100;
const ASKED_DAYS = 3;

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
  /** What the viewer asked agents here in comments of the last few days, newest first, and whether
   *  each has said anything since. */
  readonly asked: readonly Asked[];
  /** An issue of this repository's title, where the board has it as a card, open or closed. */
  readonly issueTitle: (number: number) => string | undefined;
  /** What happened since the viewer was last caught up here; null for a stranger, or one never caught up. */
  readonly since: Since | null;
  /** The moment this page was read: "I'm caught up" moves the marker here, not to the click. */
  readonly caughtUpAt: number;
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
  const branch = found.detail.defaultBranch;
  const [board, summary, reviews, said, seen, log] = await Promise.all([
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
    // Since you were last caught up: the viewer's marker, read without moving it (at 0), and the
    // default branch's newest updates, for what landed since (./since.ts). Only for someone signed in.
    s.viewerId === null ? null : markSeen(s, standingMark(repoId), 0),
    s.viewerId === null || branch === null
      ? []
      : readLogPage(s, repoId, {
          limit: LANDED_READ,
          ref: `refs/heads/${branch}`,
        }).then((page) => page.items, none<readonly Repo.RefUpdate[]>([])),
  ]);
  /** When the viewer was last caught up here; null when never (a mark of 0 is none). */
  const caught = seen !== null && seen > 0 ? seen : null;
  const landedBy = (caught === null ? [] : log).flatMap((u) =>
    u.by === null ? [] : [u.by.accountId],
  );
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
    s.viewerId === null || said.agents.length === 0
      ? []
      : onRepo(s, "repo issue comments", (a) =>
          IssuesClient.listRepoComments(a, repoId, {
            since: Date.now() - ASKED_DAYS * 24 * 60 * 60 * 1000,
            limit: COMMENTS_READ,
          }),
        ).then(
          (page): readonly ListedComment[] => page.items,
          none<readonly ListedComment[]>([]),
        ),
  ]);
  const put =
    top === undefined || history === null ? null : putFirst(top.rank, history);
  const pulls = reviews.reviews.filter((e) => isReady(e, s.viewerId));
  const { who, named, revoked } = await peopleAndNames(
    s,
    [
      ...said.agents.map((a) => a.agentId),
      ...(put?.accountId == null ? [] : [put.accountId]),
      ...reviewIds(pulls),
      ...landedBy,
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
  const asked =
    s.viewerId === null
      ? []
      : askedBy(
          s.viewerId,
          comments,
          said.agents.map((a) => ({
            agentId: a.agentId,
            newest:
              a.status === null
                ? null
                : { at: a.status.at, text: a.status.text },
            run: a.status === null ? { kind: "unknown" } : runOf(a.status),
          })),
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
  const since =
    caught === null
      ? null
      : sinceOf({
          at: caught,
          log,
          closed,
          runs: said.agents.flatMap((a) =>
            a.status === null
              ? []
              : [{ agentId: a.agentId, run: runOf(a.status) }],
          ),
        });
  return {
    ...standing,
    since,
    caughtUpAt: Date.now(),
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
            // On the owner's own page an agent is its short name, as everywhere else on it.
            name: (id) => {
              const u = who(id);
              return agentShown(u.login, u.agent_owner?.login ?? owner);
            },
            assigned: (standing.rows[0]?.assigned ?? []).map((a) =>
              agentShown(a, owner),
            ),
          }),
    assumingYours: standing.assuming.every((a) =>
      said.agents.some(
        (x) => x.agentId === a.agentId && x.ownerId === s.viewerId,
      ),
    ),
    asked,
    issueTitle: (number) =>
      [...open, ...closed].find((c) => c.number === number)?.title,
    unranked: open.length - standing.rows.length,
    // Only the viewer's own: a teammate's agent at work elsewhere is theirs to keep track of.
    away: standing.away.filter((a) =>
      said.agents.some(
        (x) => x.agentId === a.agentId && x.ownerId === s.viewerId,
      ),
    ),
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
