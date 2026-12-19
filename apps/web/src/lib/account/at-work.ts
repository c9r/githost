// What each agent is doing, and what it has open for the viewer, for /agents: every agent's newest
// words, and the names ./people-index.ts lists. Whoever has something open for the viewer is in
// a group of its own, read from the decisions asked of them and the pull requests waiting, so it holds
// however many agents there are; the rest are in the order they last spoke.
//
// Bounds, in subrequests, beside people-index.ts's: the newest words, the decisions asked and the
// pull requests open (3), the viewer's own agents' words in an organization (1), the people and the
// repositories those and the latest events name (2), and what their words point to (1).
// At most 7, however many agents. The caller reads the events (1).
import * as Tenant from "@githost/repo/tenant";
import type { GitEvent, Principal } from "../api";
import { eventIds, eventRows, type MergedEvent } from "../events/read";
import { pullPath } from "../format";
import { decisionHref, readableRepos } from "../home/read";
import { cardOf, decisionsAsked } from "../inbox/read";
import { peopleAndNames } from "../repo/collab";
import { readReviews, reviewIds, type Listed } from "../reviews/read";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import type { RefsNow, SaidStatus } from "../status-refs";
import type { AgentsOwner } from "./agents";
import { onTenant } from "./on-tenant";
import { openByAgent, type OpenItem } from "./open-items";
import { INDEX_PAGE, type PeopleIndex } from "./people-index";

/** Ready for this viewer's review: theirs to review, nothing in the way, and no verdict on it yet. */
function isReady(e: Listed, viewer: number | null): boolean {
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

/** The open pull requests read to find those ready for the viewer. */
const PULLS_READ = 30;

/** The newest thing an agent said, and the issue it's indexed by where the viewer may read it. */
export interface Words extends SaidStatus {
  readonly at: number;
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
  /** What these agents' words point to (lib/status-links.ts). */
  readonly links: RefsNow;
  /** The next page's key; null on the last. */
  readonly next: string | null;
  /** More is ready for the viewer than was read, so `ready` may not hold everyone. */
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
  opts: { readonly ofOwnerOnly: boolean },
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
      ],
      [],
      "",
    ),
    readableRepos(s, [
      ...new Set([
        ...cards.map(({ entry }) => entry.repoId),
        ...pulls.map((e) => e.repoId),
        ...spoken.flatMap((a) => a.status?.issue?.repoId ?? []),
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
              href: decisionHref(repo, card.subject),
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

  const saidBy = new Map<string, Words>();
  for (const { agentId, status } of spoken.toSorted(
    (a, b) => (b.status?.at ?? 0) - (a.status?.at ?? 0),
  ))
    if (status !== null && status.removed === null) {
      const on = status.issue;
      const repo = on === null ? undefined : repos.get(on.repoId);
      saidBy.set(who(agentId).login, {
        text: status.text,
        at: status.at,
        issue:
          on === null || repo === undefined
            ? null
            : "number" in on
              ? { repo, number: on.number }
              : { repo, path: on.path },
      });
    }
  const links = await readStatusLinks(s, [...saidBy.values()]);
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
    links,
    events: eventRows(acts, who, (id) => repos.get(id)),
    next: words === null ? (people.agents?.next ?? null) : words.next,
    moreReady:
      reviews.cursor !== null ||
      (reviews.omitted ?? 0) > 0 ||
      asked.total > asked.decisions.length,
  };
}
