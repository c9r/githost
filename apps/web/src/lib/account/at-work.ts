// What each agent is doing, and what it has open for the viewer, for /agents: every agent's newest
// words, and the names ./people-index.ts lists. Whoever has something open for the viewer is in
// a group of its own, read from the questions asked and the pull requests waiting, so it holds
// however many agents there are; the rest are in the order they last spoke.
//
// Bounds, in subrequests, beside people-index.ts's: the newest words, the decisions asked and the
// pull requests open (3), the viewer's own agents' words in an organization (1), the people and the
// repositories those and the latest events name (2), the words of the newest answers, or of the one
// just sent (2, only when there are any) and the titles of the issues named newest (3). At most 11,
// however many agents. The caller reads the events (1).
import * as Tenant from "@githost/repo/tenant";
import type { GitEvent, Principal } from "../api";
import { eventIds, eventRows, type MergedEvent } from "../events/read";
import { issuePath, pullPath, repoPath } from "../format";
import { decisionHref, readableRepos } from "../home/read";
import { cardOf, decisionsAsked } from "../inbox/read";
import { issueFilePath } from "../record";
import { peopleAndNames } from "../repo/collab";
import { readReviews, reviewIds } from "../reviews/read";
import type { Services } from "../services/request";
import { onTenant } from "../standing/agents";
import { answerTo } from "../standing/answered";
import { isReady } from "../standing/read";
import type { BeliefRef } from "@githost/lib/assumption";
import { readTitles, type IssueNow } from "../standing/issue-titles";
import {
  shownFirst,
  underGuesses,
  type Guess,
  type Under,
} from "../standing/telling";
import { assumedIn } from "../standing/standing";
import type { AgentsOwner } from "./agents";
import { openByAgent, type OpenItem } from "./open-items";
import { INDEX_PAGE, type PeopleIndex } from "./people-index";

/** The open pull requests read to find those ready for the viewer. */
const PULLS_READ = 30;
/**
 * The repositories asked for answers' words: those with the newest. Past them a row says who answered.
 * Two, so the page's most stays under web's BUDGET (lib/budget.ts) with room for a stale grant.
 */
const ANSWERED_IN = 2;
/** The repositories asked for issues' titles: those named newest. Past them a row has a number or a file's name. */
const TITLED_IN = 3;

/** The newest thing an agent said, and the issue it named where the viewer may read it. */
export interface Words {
  readonly text: string;
  readonly at: number;
  readonly issue: {
    readonly href: string;
    readonly text: string;
    /** The repository it's in: its name alone where it's the page's owner's. */
    readonly where: string;
    /** It is closed now, where that was read. */
    readonly closed: boolean;
  } | null;
  /** The guess the row shows, what nobody has answered first; just after someone answers one, that and the next. */
  readonly guesses: readonly ShownGuess[];
  /** How many more it's assuming. */
  readonly moreGuesses: number;
  /** When it said so, where that was before its newest words, which leave it out; else null. */
  readonly assumedAt: number | null;
  /** Where the work it's on stands, which shows every assumption; null where the issue isn't linked. */
  readonly standing: string | null;
}

/** A guess on a row, and what's under it. */
export interface ShownGuess extends Under {
  readonly text: string;
}

export interface WorkRow {
  readonly agent: Principal;
  readonly said: Words | null;
  /** It has never said what it's on, as far as the viewer may know: its words are theirs to read. */
  readonly silent: boolean;
  /** What it has open for the viewer, oldest first. */
  readonly open: readonly OpenItem[];
}

export interface AtWork {
  /** Agents with something open for the viewer, whoever has waited longest first. */
  readonly ready: readonly WorkRow[];
  /** The rest of this page: whoever spoke last first, where `byWord`; else by name. */
  readonly rest: readonly WorkRow[];
  readonly byWord: boolean;
  /** The next page's key; null on the last. */
  readonly next: string | null;
  /** More is waiting on the viewer than was read, so `ready` may not hold everyone. */
  readonly moreReady: boolean;
  /** The latest events these agents and people are in, for what each did last. */
  readonly events: readonly GitEvent[];
}

/** The newest words of `owner`'s agents after `after`, whoever spoke last first; null where they aren't the viewer's to read. */
export const newestWords = (
  s: Services,
  owner: AgentsOwner,
  after: string | null,
) =>
  onTenant(s, "tenant statuses latest", (a) =>
    Tenant.latestStatuses(
      a,
      { tenantId: owner.id },
      { creatorId: null, repoId: null, after, limit: INDEX_PAGE },
    ),
  );

/** A page key of newestWords, as `next` writes it. */
export const wordKey = (k: string): boolean => /^\d{1,15}\.\d{1,15}$/.test(k);

/**
 * The page of agents after `after`. `index` is the first page by name; `ofOwnerOnly` keeps the ready
 * group to that owner's agents (an organization's page).
 */
export async function agentsAtWork(
  s: Services,
  owner: AgentsOwner,
  after: string | null,
  index: Promise<PeopleIndex>,
  recent: Promise<readonly MergedEvent[]>,
  opts: {
    readonly ofOwnerOnly: boolean;
    /** The guess the viewer just answered from here. */
    readonly told: BeliefRef | null;
  },
): Promise<AtWork> {
  const [people, words, mineSaid, asked, reviews, acts] = await Promise.all([
    index,
    newestWords(s, owner, after),
    // In an organization, what the viewer's own agents said is at their home, not its.
    s.viewerId === null || s.viewerId === owner.id || after !== null
      ? null
      : newestWords(s, { id: s.viewerId, login: "" }, null),
    decisionsAsked(s),
    readReviews(s, {
      filter: "all",
      state: "open",
      kind: "pull",
      repoId: null,
      q: null,
      cursor: null,
      limit: PULLS_READ,
      sort: "waiting",
    }),
    recent,
  ]);
  const pulls = reviews.reviews.filter((e) => isReady(e, s.viewerId));
  const cards = asked.decisions.flatMap((entry) => {
    const card = cardOf(entry);
    return card === null ? [] : [{ entry, card }];
  });
  const listed = new Map(
    [...(people.agents?.rows ?? []), ...people.others].map((p) => [p.name, p]),
  );
  const listedHere = new Set(people.others.flatMap((p) => p.accountId ?? []));
  const ofOwner = words?.agents ?? [];
  const spoken = [
    ...ofOwner,
    ...(mineSaid?.agents ?? []).filter((a) => listedHere.has(a.agentId)),
  ];
  const [{ who, revoked }, repos] = await Promise.all([
    peopleAndNames(
      s,
      [
        ...spoken.map((a) => a.agentId),
        ...reviewIds(pulls),
        ...eventIds(acts),
        ...cards.flatMap(({ card }) => card.askedBy?.accountId ?? []),
        ...spoken.flatMap((a) =>
          (assumedIn(a)?.answered ?? []).flatMap((x) => x.byId ?? []),
        ),
      ],
      [],
      "",
    ),
    readableRepos(s, [
      ...new Set([
        ...cards.map(({ entry }) => entry.repoId),
        ...pulls.map((e) => e.repoId),
        ...spoken.flatMap((a) => a.status?.issue?.repoId ?? []),
        ...spoken.flatMap((a) =>
          (assumedIn(a)?.answered ?? []).map((x) => x.repoId),
        ),
        // Last, so a busy feed is what's left unnamed past one read's most.
        ...acts.map((e) => e.repoId),
      ]),
    ]),
  ]);

  const mine = (login: string): boolean =>
    !opts.ofOwnerOnly ||
    login.toLowerCase().startsWith(`${owner.login.toLowerCase()}/`);
  const open = openByAgent([
    ...cards.flatMap(({ entry, card }) => {
      const repo = repos.get(entry.repoId);
      const by = card.askedBy;
      const agent =
        by?.login ??
        (by?.accountId == null ? undefined : who(by.accountId).login);
      return repo === undefined || agent === undefined || !mine(agent)
        ? []
        : [
            {
              agent,
              kind: card.kind,
              title: card.title,
              href: decisionHref(repo, entry.path, card.subject),
              at: entry.askedAt,
            },
          ];
    }),
    ...pulls.flatMap((e) => {
      const repo = repos.get(e.repoId);
      const agent = who(e.authorId).login;
      return repo === undefined || !mine(agent)
        ? []
        : [
            {
              agent,
              kind: "review" as const,
              title: e.title,
              href: pullPath(repo, e.number),
              at: e.createdAt,
            },
          ];
    }),
  ]);

  const shown = new Map(
    spoken.map(
      (a) =>
        [
          a.agentId,
          guessesOf(who(a.agentId).login, assumedIn(a), opts.told),
        ] as const,
    ),
  );
  const named = spoken
    .toSorted((a, b) => (b.status?.at ?? 0) - (a.status?.at ?? 0))
    .flatMap((a) =>
      a.status === null || a.status.removed !== null
        ? []
        : (a.status.issue ?? []),
    );
  const [under, issueNow] = await Promise.all([
    // Only the guesses the rows show.
    underGuesses(
      s,
      opts.told,
      [...shown.values()].flatMap((g) => g.top),
      (issue) => repos.get(issue.repoId),
      { repo: (id) => repos.get(id), who, viewerId: s.viewerId },
      ANSWERED_IN,
    ),
    readTitles(s, named, (id) => repos.has(id), TITLED_IN),
  ]);

  const saidBy = new Map<string, Words>();
  for (const a of spoken) {
    const { agentId, status } = a;
    const from = assumedIn(a);
    const guesses = shown.get(agentId);
    if (status !== null && status.removed === null)
      saidBy.set(who(agentId).login, {
        text: status.text,
        at: status.at,
        issue: issueLink(status.issue, repos, owner.login, issueNow),
        guesses: (guesses?.top ?? []).map((g) => ({
          text: g.text,
          ...under(g),
        })),
        moreGuesses: guesses?.more ?? 0,
        assumedAt: from === null || from === status ? null : from.at,
        standing: standingOf(status.issue, repos),
      });
  }
  const silent = new Set(
    spoken.flatMap((a) => (a.status === null ? [who(a.agentId).login] : [])),
  );
  const rowOf = (agent: Principal): WorkRow => ({
    agent,
    silent: silent.has(agent.name),
    said: saidBy.get(agent.name) ?? null,
    open: open.get(agent.name) ?? [],
  });
  /** An agent the index's page doesn't hold: what's known of it by its id. */
  const found = (id: number): Principal => {
    const { login } = who(id);
    return (
      listed.get(login) ?? {
        accountId: id,
        name: login,
        kind: "agent",
        createdAt: null,
        revoked: revoked(id),
      }
    );
  };
  // The first page has the ready group; a later one shows what's open on each agent's own row.
  const ready =
    after === null
      ? [...open.keys()].map((name) =>
          rowOf(listed.get(name) ?? { name, kind: "agent", createdAt: null }),
        )
      : [];
  // Whoever spoke last first; those with nothing to read here after them, by name as they came.
  const others = [...people.others].sort(
    (a, b) => (saidBy.get(b.name)?.at ?? 0) - (saidBy.get(a.name)?.at ?? 0),
  );
  const apart = new Set(ready.map((r) => r.agent.name));
  const page =
    words === null
      ? (people.agents?.rows ?? [])
      : ofOwner.map((a) => found(a.agentId));
  return {
    ready,
    rest: [...page, ...(after === null ? others : [])]
      .filter((p) => !apart.has(p.name))
      // Revoked last, the rest in the order they came (a stable sort).
      .sort((a, b) => Number(a.revoked === true) - Number(b.revoked === true))
      .map(rowOf),
    byWord: words !== null,
    events: eventRows(acts, who, (id) => repos.get(id)),
    next: words === null ? (people.agents?.next ?? null) : words.next,
    moreReady:
      reviews.cursor !== null ||
      (reviews.omitted ?? 0) > 0 ||
      asked.total > asked.decisions.length,
  };
}

/**
 * The guesses a row shows of a status, and how many it leaves to the page that shows all: the first
 * nobody has answered, else the first. Just after someone answers one, that one stays where they
 * wrote it and the next open one follows, so their words don't seem to vanish.
 */
function guessesOf(
  agent: string,
  from: Tenant.Status.Val | null,
  told: BeliefRef | null,
): { readonly top: readonly Guess[]; readonly more: number } {
  const all = (from?.assuming ?? []).map((text, i): Guess => ({
    ref: { agent, status: from?.id ?? 0, n: i + 1 },
    text,
    issue: from?.issue ?? null,
    answered: answerTo(from?.answered ?? [], i) ?? null,
  }));
  const top = shownFirst(all, told);
  return { top, more: all.length - top.length };
}

function standingOf(
  issue: Tenant.Status.Issue | null,
  repos: ReadonlyMap<number, string>,
): string | null {
  const repo = issue === null ? undefined : repos.get(issue.repoId);
  return repo === undefined ? null : `${repoPath(repo)}/standing`;
}

/** The issue a status names, by its title, else its number or its file's name; null where the viewer can't read it. */
function issueLink(
  issue: Tenant.Status.Issue | null,
  repos: ReadonlyMap<number, string>,
  owner: string,
  issueNow: (issue: Tenant.Status.Issue) => IssueNow | undefined,
): Words["issue"] {
  const repo = issue === null ? undefined : repos.get(issue.repoId);
  if (issue === null || repo === undefined) return null;
  const where = repo.toLowerCase().startsWith(`${owner.toLowerCase()}/`)
    ? repo.slice(owner.length + 1)
    : repo;
  const now = issueNow(issue);
  const closed = now?.open === false;
  return "number" in issue
    ? {
        href: issuePath(repo, issue.number),
        text: now?.title ?? `#${issue.number}`,
        where,
        closed,
      }
    : {
        href: issueFilePath(repo, issue.path),
        text: now?.title ?? issue.path.slice(issue.path.lastIndexOf("/") + 1),
        where,
        closed,
      };
}
