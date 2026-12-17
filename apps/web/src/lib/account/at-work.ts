// What each agent is doing, and what it has open for the viewer, for /agents: every agent's newest
// words, and the names ./people-index.ts lists. What each has open for the viewer is read from the
// decisions asked of them and the pull requests waiting, so it holds however many agents there are;
// the page orders the rows (./agent-order.ts).
//
// Bounds, in subrequests, beside people-index.ts's: the newest words, the decisions asked and the
// pull requests open (3); on an organization's page the viewer's own agents' words (1), or on their
// own the words and agents of one organization they own (2); the people and the repositories those
// and the latest events name (2), and the titles of the issues named newest (3). At most 10, however
// many agents. The caller reads the events (1).
import * as Tenant from "@githost/repo/tenant";
import type { GitEvent, Principal } from "../api";
import { eventIds, eventRows, type MergedEvent } from "../events/read";
import { issuePath, pullPath, repoPath } from "../format";
import { decisionHref, readableEntries } from "../home/read";
import { cardOf, decisionsAsked } from "../inbox/read";
import { issueFilePath } from "../record";
import { peopleAndNames } from "../repo/collab";
import { readReviews, reviewIds } from "../reviews/read";
import type { Services } from "../services/request";
import { onTenant } from "../standing/agents";
import { newestFirst, readyFor, type ReadyWhy } from "../reviews/ready";
import { readTitles, type IssueNow } from "../standing/issue-titles";
import { assumedIn } from "../standing/standing";
import type { AgentsOwner } from "./agents";
import { openByAgent, type OpenItem } from "./open-items";
import {
  INDEX_PAGE,
  ownerAgents,
  type PeopleIndex,
  type ShownCompact,
} from "./people-index";

/** What each reason a pull request is ready reads as, in GitHub's words: asked of you, or by your agent and waiting. */
const KIND_OF = {
  named: "review",
  theirs: "required",
  merge: "merge",
} as const satisfies Record<ReadyWhy, OpenItem["kind"]>;

/** The open pull requests read to find those ready for the viewer. */
const PULLS_READ = 30;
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
  /** The guess the row shows: its first. */
  readonly guesses: readonly ShownGuess[];
  /** How many more it's assuming. */
  readonly moreGuesses: number;
  /** When it said so, where that was before its newest words, which leave it out; else null. */
  readonly assumedAt: number | null;
  /** Where the work it's on stands, which shows every assumption; null where the issue isn't linked. */
  readonly standing: string | null;
}

/** A guess on a row. */
export interface ShownGuess {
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
  /** The sessions of `also`'s agents, by login. */
  readonly alsoSessions: ReadonlyMap<string, ShownCompact>;
  /** How many agents `also` has, as auth counts them; 0 without it. */
  readonly alsoTotal: number;
  /** How many of them this page holds. */
  readonly alsoListed: number;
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
 * group to that owner's agents (an organization's page). `also` is an organization the viewer owns,
 * whose agents join the first page: the agents a person answers for are theirs and their orgs'.
 */
export async function agentsAtWork(
  s: Services,
  owner: AgentsOwner,
  after: string | null,
  index: Promise<PeopleIndex>,
  recent: Promise<readonly MergedEvent[]>,
  opts: { readonly ofOwnerOnly: boolean; readonly also: AgentsOwner | null },
): Promise<AtWork> {
  const also = after === null ? opts.also : null;
  const [people, words, mineSaid, asked, reviews, acts, alsoWords, alsoAgents] =
    await Promise.all([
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
        sort: "updated",
      }),
      recent,
      also === null ? null : newestWords(s, also, null),
      also === null ? null : ownerAgents(s, also),
    ]);
  const alsoRows = alsoAgents?.agents?.rows ?? [];
  // Whose agents they are is known once the people are read; this keeps whatever could be ready.
  const pulls = reviews.reviews
    .filter(
      (e) =>
        readyFor(
          e,
          s.viewerId,
          () => true,
          () => true,
        ) !== null,
    )
    .toSorted(newestFirst);
  const cards = asked.decisions.flatMap((entry) => {
    const card = cardOf(entry);
    return card === null ? [] : [{ entry, card }];
  });
  const listed = new Map(
    [...(people.agents?.rows ?? []), ...alsoRows, ...people.others].map((p) => [
      p.name,
      p,
    ]),
  );
  const listedHere = new Set(people.others.flatMap((p) => p.accountId ?? []));
  const ofOwner = words?.agents ?? [];
  const spoken = [
    ...ofOwner,
    ...(alsoWords?.agents ?? []),
    ...(mineSaid?.agents ?? []).filter((a) => listedHere.has(a.agentId)),
  ];
  const [{ who, revoked }, entries] = await Promise.all([
    peopleAndNames(
      s,
      [
        ...spoken.map((a) => a.agentId),
        ...reviewIds(pulls),
        ...eventIds(acts),
        ...cards.flatMap(({ card }) => card.askedBy?.accountId ?? []),
      ],
      [],
      "",
    ),
    readableEntries(s, [
      ...new Set([
        ...cards.map(({ entry }) => entry.repoId),
        ...pulls.map((e) => e.repoId),
        ...spoken.flatMap((a) => a.status?.issue?.repoId ?? []),
        // Last, so a busy feed is what's left unnamed past one read's most.
        ...acts.map((e) => e.repoId),
      ]),
    ]),
  ]);

  const repos = new Map([...entries].map(([id, e]) => [id, e.name]));
  // Nothing in an archived repository is ready for anyone: it's read-only (githost#94).
  const archived = (repoId: number): boolean =>
    entries.get(repoId)?.archived === true;

  // The viewer answers for an agent of the page's owner, or of the org they own that joins it.
  const answerFor = new Set(
    [owner.login, opts.also?.login ?? ""]
      .filter((l) => l !== "")
      .map((l) => l.toLowerCase()),
  );
  const answers = (login: string): boolean =>
    login.includes("/") && answerFor.has(login.split("/")[0]!.toLowerCase());
  const mine = (login: string): boolean =>
    !opts.ofOwnerOnly ||
    login.toLowerCase().startsWith(`${owner.login.toLowerCase()}/`);
  // Only an agent githost still has, and can still act, has anything open: one retired or gone
  // since leaves its old asks behind, and those name nobody (program#393: kit-2a and ivy-2a).
  const live = (id: number): boolean => who(id).type === "Bot" && !revoked(id);
  const open = openByAgent([
    ...cards.flatMap(({ entry, card }) => {
      const repo = archived(entry.repoId) ? undefined : repos.get(entry.repoId);
      const by = card.askedBy;
      const agent =
        by?.login ??
        (by?.accountId == null ? undefined : who(by.accountId).login);
      const gone = by?.accountId != null && !live(by.accountId);
      return repo === undefined || agent === undefined || gone || !mine(agent)
        ? []
        : [
            {
              agent,
              kind: card.kind,
              title: card.title,
              href: decisionHref(repo, card.subject),
              at: entry.askedAt,
            },
          ];
    }),
    ...pulls.flatMap((e) => {
      const repo = archived(e.repoId) ? undefined : repos.get(e.repoId);
      const agent = who(e.authorId).login;
      // Ready for them by the one rule (lib/reviews/ready.ts), by an agent that's still here.
      const why = readyFor(e, s.viewerId, (id) => answers(who(id).login), live);
      return repo === undefined || why === null || !mine(agent)
        ? []
        : [
            {
              agent,
              kind: KIND_OF[why],
              title: e.title,
              href: pullPath(repo, e.number),
              at: e.createdAt,
            },
          ];
    }),
  ]);

  const named = spoken
    .toSorted((a, b) => (b.status?.at ?? 0) - (a.status?.at ?? 0))
    .flatMap((a) =>
      a.status === null || a.status.removed !== null
        ? []
        : (a.status.issue ?? []),
    );
  const issueNow = await readTitles(s, named, (id) => repos.has(id), TITLED_IN);

  const saidBy = new Map<string, Words>();
  for (const a of spoken) {
    const { agentId, status } = a;
    const from = assumedIn(a);
    const assuming = from?.assuming ?? [];
    if (status !== null && status.removed === null)
      saidBy.set(who(agentId).login, {
        text: status.text,
        at: status.at,
        issue: issueLink(status.issue, repos, owner.login, issueNow),
        // The rest are on the page that shows them all (standing).
        guesses: assuming.slice(0, 1).map((text) => ({ text })),
        moreGuesses: Math.max(0, assuming.length - 1),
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
      : ofOwner.filter((a) => live(a.agentId)).map((a) => found(a.agentId));
  return {
    ready,
    // The org's agents that spoke, whoever spoke last first, then the rest of its first page by name.
    rest: [
      ...page,
      ...(alsoWords?.agents ?? [])
        .filter((a) => live(a.agentId))
        .map((a) => found(a.agentId)),
      ...alsoRows,
      ...(after === null ? others : []),
    ]
      .filter(
        (p, i, all) =>
          !apart.has(p.name) && all.findIndex((q) => q.name === p.name) === i,
      )
      // Revoked last, the rest in the order they came (a stable sort).
      .sort((a, b) => Number(a.revoked === true) - Number(b.revoked === true))
      .map(rowOf),
    byWord: words !== null,
    events: eventRows(acts, who, (id) => repos.get(id)),
    alsoSessions: alsoAgents?.sessions ?? new Map<string, ShownCompact>(),
    alsoTotal: alsoAgents?.agents?.total ?? 0,
    alsoListed: new Set([
      ...(alsoWords?.agents ?? []).map((a) => who(a.agentId).login),
      ...alsoRows.map((p) => p.name),
    ]).size,
    next: words === null ? (people.agents?.next ?? null) : words.next,
    moreReady:
      reviews.cursor !== null ||
      (reviews.omitted ?? 0) > 0 ||
      asked.total > asked.decisions.length,
  };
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
