// /agents: the team of agents a person answers for, read for what they need from it, in the order
// they act on it (projects/design/notebooks/agents-pages.md on the program's design branch):
//   1. what is ready for them from an agent: a review or merge of its pull request,
//      an open issue or pull request of its that mentions them;
//   2. what's going wrong: a stop and its cause, a failed session, a spent budget, failing required
//      checks or changes requested on its pull request;
//   3. what it landed since they looked: merged pull requests, with their size;
//   4. the team as context, who started whom, each with its state, its newest words and its spend.
//
// Read from what githost has today. MECHANISMS.md §1 and §6 (program repository) design one listing
// row per agent and an owner's feed of their agents' events; when those routes land, `readTeam`
// switches to them and the page keeps its shape (TeamView is the seam).
//
// Bounds, in subrequests: the tree (1, again from the top for a refused cursor), the owner's newest
// statuses (1), which of their issues' repositories the viewer reads (1), the open pull requests asking the viewer's review (1), those mentioning them (1), the
// open (1) and recently closed (1) pull requests they read, and the
// repositories these name (1), and the viewer's unread notifications with their directory names (2),
// for what a mention said: at most 11, however many agents.

import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";
import { onTenant } from "./on-tenant";
import { threads, THREADS_LISTED, type Thread } from "../inbox/read";
import { readReviews, repoNames, type Listed } from "../reviews/read";
import type { AgentsOwner } from "./agents";
import { issuePath, pullPath } from "../format";
import { goalsRead } from "./tree";
import { compactOf, type ShownCompact } from "./people-index";
import { UNHEARD } from "./agent-state";

/** Agents the page reads of the tree: auth's most. */
export const TEAM_READ = 100;
/** The pull requests each of the page's lists reads. */
const PULLS_READ = 50;
/** How deep the tree reads. */
const TEAM_DEPTH = 8;

/** An agent's newest words, and the issue they name. */
export interface Said {
  readonly text: string;
  readonly at: number;
  /** `owner/name#12`, or an issue file's repository and name. */
  readonly issue:
    | { readonly repo: string; readonly number: number }
    | { readonly repo: string; readonly path: string }
    | null;
}

/** How an agent stands, in one word, and whether that's something to look at. */
export interface Condition {
  /** The session state StateLabel shows, or "stopped" for an agent that can't act. */
  readonly state: ShownCompact["state"] | "stopped";
  /** The word, where it isn't StateLabel's own. */
  readonly label: string | null;
  /** Why, in a sentence, where it's gone wrong or someone stopped it; null otherwise. */
  readonly why: string | null;
  /** Someone stopped it: a state they chose, with who and why, and nothing gone wrong. */
  readonly chosen: boolean;
  readonly since: number | null;
  /** Its newest session, live or not; null for none. */
  readonly session: string | null;
}

export interface TeamAgent {
  readonly id: number;
  readonly login: string;
  readonly depth: number;
  /** How many agents it started. */
  readonly started: number;
  readonly condition: Condition;
  readonly said: Said | null;
  /** Notional dollars spent, all told; null before it has a budget or spends. */
  readonly spent: number | null;
  /** Its budget in dollars; null for none. */
  readonly budget: number | null;
  readonly revoked: boolean;
}

/** An agent and those it started, nested: the tree as a list inside a list. */
export interface TeamNode {
  readonly agent: TeamAgent;
  readonly below: readonly TeamNode[];
}

/** A page in tree order (depth first) nested: each under the nearest before it that's shallower. */
export function nestTeam(agents: readonly TeamAgent[]): TeamNode[] {
  const roots: TeamNode[] = [];
  const open: { agent: TeamAgent; below: TeamNode[] }[] = [];
  for (const agent of agents) {
    while (open.length > 0 && open.at(-1)!.agent.depth >= agent.depth)
      open.pop();
    const node = { agent, below: [] as TeamNode[] };
    (open.at(-1)?.below ?? roots).push(node);
    open.push(node);
  }
  return roots;
}

/**
 * The team as /agents' column shows it: the agents with something going on (`keep`), under the
 * agents that started them, so a team of a hundred where nobody's working reads in a few lines. The
 * rest are counted, and Who started whom has them all.
 */
export function busyTeam(
  agents: readonly TeamAgent[],
  keep: (a: TeamAgent) => boolean,
): { nodes: TeamNode[]; shown: number; quiet: number } {
  // In tree order, an agent's ancestors come before it: keep each kept agent's chain.
  const chain: TeamAgent[] = [];
  const kept = new Set<number>();
  for (const a of agents) {
    while (chain.length > 0 && chain.at(-1)!.depth >= a.depth) chain.pop();
    chain.push(a);
    if (keep(a)) for (const up of chain) kept.add(up.id);
  }
  const shown = agents.filter((a) => kept.has(a.id));
  return {
    nodes: nestTeam(shown),
    shown: shown.length,
    quiet: agents.length - shown.length,
  };
}

/** A pull request or issue, as the page names it. */
export interface Item {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly href: string;
  readonly pull: boolean;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly files: number | null;
  /** A pull request's base branch, for "rebase onto"; null for an issue. */
  readonly base: string | null;
}

/** Something ready for the viewer from an agent. */
export interface Need {
  readonly kind: "review" | "merge" | "mention";
  readonly agent: TeamAgent;
  readonly item: Item;
  /** What a mention said: the passage naming the viewer, where their notification still has it. */
  readonly quote: string | null;
  /** Since when it has waited. */
  readonly since: number;
}

/** Something going wrong with an agent. */
export interface Wrong {
  readonly kind:
    | "stopped"
    | "unheard"
    | "budget"
    | "failed"
    | "checks"
    | "changes"
    | "conflict";
  readonly agent: TeamAgent;
  /** The fact, in a sentence after the agent's name. */
  readonly text: string;
  readonly item: Item | null;
  /** The failing checks, by name. */
  readonly checks: readonly string[];
  readonly since: number | null;
}

/** A pull request an agent merged. */
export interface Landing {
  readonly agent: TeamAgent;
  readonly item: Item;
  readonly at: number;
}

export interface TeamView {
  /** The team in tree order (depth first), each with its depth. */
  readonly agents: readonly TeamAgent[];
  /** The tree holds more than the page read. */
  readonly more: boolean;
  /** Null where the viewer may not read the owner's agents. */
  readonly refused: boolean;
  readonly needs: readonly Need[];
  readonly wrong: readonly Wrong[];
  readonly landed: readonly Landing[];
  /** More pull requests were open or closed than the page read: a list may not hold every one. */
  readonly partial: boolean;
  /** A read of pull requests failed: what's ready, going wrong and landed may be missing some (#135). */
  readonly failed: boolean;
}

const micro = (n: number): number => Math.max(0, n) / 1_000_000;

/**
 * Which count an agent falls in, for the lede and the tree's header: one of each. "stopped" is a stop
 * nobody chose; one someone stopped is "chosen". One that hasn't heard you is running and wants
 * attention; one out of budget wants funding. Neither is stopped.
 */
export type Tally =
  | "working"
  | "asleep"
  | "unheard"
  | "budget"
  | "stopped"
  | "chosen"
  | "idle";
export function tallyOf(a: TeamAgent): Tally {
  const s = a.condition;
  if (s.state === "running" || s.state === "starting") return "working";
  if (s.state === "asleep") return "asleep";
  if (s.state === "unheard") return "unheard";
  if (s.state === "exhausted") return "budget";
  if (s.chosen) return "chosen";
  if (s.state === "stopped" || s.why !== null) return "stopped";
  return "idle";
}

/** An agent's state, with why where something's wrong or someone stopped it. */
export function conditionOf(a: Agents.Listed): Condition {
  const c = compactOf(a);
  const session = a.session.session;
  if (a.creatorLeft)
    return {
      state: "stopped",
      label: "Stopped",
      why: "the person it worked for left the organization",
      chosen: false,
      since: null,
      session,
    };
  // A stop that stands on it, as the owner's list keeps it (who, when, and why in their words).
  if (a.stop !== null)
    return {
      state: "stopped",
      label: "Stopped",
      why:
        a.stop.why.trim() === ""
          ? `${a.stop.by} stopped it`
          : `${a.stop.by} stopped it: ${a.stop.why.trim()}`,
      chosen: true,
      since: a.stop.at,
      session,
    };
  if (c.state === "exhausted")
    return {
      state: c.state,
      label: null,
      why: "its budget is spent",
      chosen: false,
      since: a.budget?.exhaustedAt ?? c.since,
      session,
    };
  if (c.state === "unheard")
    return {
      state: c.state,
      label: null,
      // The shared word (agent-state.ts), as the agent page and the tree say it.
      why: UNHEARD.charAt(0).toLowerCase() + UNHEARD.slice(1),
      chosen: false,
      since: c.since,
      session,
    };
  return {
    state: c.state,
    label: null,
    why: null,
    chosen: false,
    since: c.since,
    session,
  };
}

/** What its newest session moment says went wrong, where it did: a stop by someone, a failed turn, a lost computer. */
function momentWrong(
  now: Tenant.Status.AgentNow | null,
): { text: string; kind: Wrong["kind"]; at: number } | null {
  if (now === null) return null;
  if (now.moment === "failed")
    return {
      kind: "failed",
      at: now.at,
      text:
        now.why === "wake-refused"
          ? "couldn't be woken"
          : now.why === "start"
            ? "couldn't start"
            : "stopped: a turn failed",
    };
  if (now.moment === "ended") {
    if (now.why === "runner-lost")
      return {
        kind: "stopped",
        at: now.at,
        text: "stopped: its computer stopped answering",
      };
    if (now.why === "budget")
      return {
        kind: "budget",
        at: now.at,
        text: "stopped: its budget is spent",
      };
  }
  return null;
}

/** Where the tree reads from: below one agent, after a cursor (null: from the top). */
export interface TreeAt {
  readonly under: number | null;
  readonly after: string | null;
}

/** A page of the team: its agents in tree order, the next cursor, or null where auth refuses the viewer. */
export interface Members {
  readonly agents: readonly TeamAgent[];
  readonly next: string | null;
}

/** A page of the tree: null where auth refuses the viewer. A cursor auth refuses (400) reads from the top. */
async function treeOf(
  s: Services,
  owner: AgentsOwner,
  at: TreeAt,
): Promise<Agents.TreePage | null> {
  const ask = (after: string | null) =>
    s.withSeal(async (on) => {
      s.budget.spend("auth agents tree");
      return AgentsClient.agentTree(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: owner.id },
        { under: at.under, depth: TEAM_DEPTH, after, limit: TEAM_READ },
      );
    });
  return ask(at.after).catch((e: unknown) => {
    if (!(e instanceof HttpError)) throw e;
    if (at.after !== null && e.status === 400) return ask(null);
    if (e.status === 403 || e.status === 404) return null;
    throw e;
  });
}

/**
 * Whether `owner` has any agent the viewer may see: one read of a one-agent page. A person whose
 * team is all in an organization opens /agents on it, never on an empty "Yours".
 */
export async function hasAgents(
  s: Services,
  owner: AgentsOwner,
): Promise<boolean> {
  const page = await s
    .withSeal(async (on) => {
      s.budget.spend("auth agents tree");
      return AgentsClient.agentTree(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: owner.id },
        { under: null, depth: 1, after: null, limit: 1 },
      );
    })
    .catch((e: unknown) => {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return null;
      throw e;
    });
  return page !== null && page.agents.length > 0;
}

/**
 * A page of `owner`'s team, each agent with its state, its newest words and its spend: the tree (1, or
 * 2 for a refused cursor), the owner's newest statuses (1), and which of the repositories their
 * issues are in the viewer reads (1, when any names one). Words come from the 100 agents that
 * spoke last: one quieter than that reads as having said nothing lately.
 */
export async function readMembers(
  s: Services,
  owner: AgentsOwner,
  at: TreeAt,
): Promise<Members | null> {
  const [tree, latest] = await Promise.all([
    treeOf(s, owner, at),
    onTenant(s, "tenant statuses latest", (a) =>
      Tenant.latestStatuses(
        a,
        { tenantId: owner.id },
        { creatorId: null, repoId: null, after: null, limit: TEAM_READ },
      ),
    ),
  ]);
  if (tree === null) return null;
  const words = new Map<number, Tenant.Status.Latest>();
  for (const x of latest?.agents ?? []) words.set(x.agentId, x);
  // The issue a status names shows only where the viewer reads its repository: one read, or none.
  const reads = await goalsRead(
    s,
    tree.agents.flatMap((a) => {
      const i = words.get(a.key.accountId)?.status?.issue ?? null;
      return i === null ? [] : [{ goal: `${i.repo}#1` }];
    }),
  );
  const agents = tree.agents
    .filter((a) => !a.key.revoked)
    .map((a): TeamAgent => {
      const st = words.get(a.key.accountId)?.status ?? null;
      const condition = conditionOf(a);
      const m =
        condition.why === null && condition.state === "none"
          ? momentWrong(st?.agentNow ?? null)
          : null;
      return {
        id: a.key.accountId,
        login: a.key.login,
        depth: a.depth,
        started: a.children,
        condition:
          m === null ? condition : { ...condition, why: m.text, since: m.at },
        said:
          st === null || st.removed !== null || st.text === ""
            ? null
            : {
                text: st.text,
                at: st.at,
                issue:
                  st.issue === null || !reads.has(st.issue.repo.toLowerCase())
                    ? null
                    : "number" in st.issue
                      ? { repo: st.issue.repo, number: st.issue.number }
                      : { repo: st.issue.repo, path: st.issue.path },
              },
        spent: a.budget === null ? null : micro(a.budget.spent),
        budget:
          a.budget === null || a.budget.budget === null
            ? null
            : micro(a.budget.budget),
        revoked: a.key.revoked,
      };
    });
  return { agents, next: tree.next };
}

const pulls = (
  s: Services,
  state: "open" | "closed",
  narrow: Parameters<typeof readReviews>[1]["narrow"],
  kind: "pull" | null = "pull",
) =>
  readReviews(s, {
    filter: "all",
    state,
    kind,
    repoId: null,
    q: null,
    sort: "updated",
    ...(narrow === undefined ? {} : { narrow }),
    cursor: null,
    limit: PULLS_READ,
  }).then(
    (r) => ({ reviews: r.reviews, cursor: r.cursor, failed: false }),
    // A read that fails says so on the page (#135), rather than failing the team with it.
    (): { reviews: Listed[]; cursor: null; failed: true } => ({
      reviews: [],
      cursor: null,
      failed: true,
    }),
  );

/** A mention's passage: the repository (`owner/name`, lowercased), its number, and what it said. */
interface MentionSaid {
  readonly repo: string;
  readonly number: number;
  readonly quote: string;
}

/**
 * What the viewer's unread mentions said, from their notifications (githost#96 quotes the passage
 * that names the reader). Read threads have no `said`, and an Inbox that can't answer leaves the
 * mentions unquoted rather than failing the page.
 */
async function mentionsSaid(s: Services): Promise<readonly MentionSaid[]> {
  let items: readonly Thread[];
  try {
    ({ items } = await threads(s, {
      all: false,
      participating: false,
      repo: null,
      cursor: undefined,
      limit: THREADS_LISTED,
    }));
  } catch {
    return [];
  }
  return items.flatMap((t) => {
    if (
      t.repository === null ||
      (t.reason !== "mention" && t.reason !== "team_mention")
    )
      return [];
    const number = Number(
      /\/(?:pulls|issues)\/(\d+)$/.exec(t.subject.url ?? "")?.[1],
    );
    const said = (t.said ?? []).filter((w) => w.mentions_you).at(-1);
    return Number.isSafeInteger(number) && said !== undefined
      ? [
          {
            repo: t.repository.full_name.toLowerCase(),
            number,
            quote: said.quote,
          },
        ]
      : [];
  });
}

const passageFor = (
  said: readonly MentionSaid[],
  item: Item,
): string | undefined =>
  said.find(
    (m) => m.number === item.number && m.repo === item.repo.toLowerCase(),
  )?.quote;

/**
 * The team `owner`'s agents make (below `under`, an agent viewer's own, where it's one), and what is ready for the viewer from them, since `since` (ms) for
 * what landed. See the bounds above.
 */
export async function readTeam(
  s: Services,
  owner: AgentsOwner,
  under: number | null,
  since: number,
): Promise<TeamView> {
  const viewer = s.viewerId;
  const none = { reviews: [], cursor: null, failed: false } as const;
  const [members, requested, mentioned, open, closed, unread] =
    await Promise.all([
      readMembers(s, owner, { under, after: null }),
      viewer === null ? none : pulls(s, "open", { requestedId: viewer }),
      viewer === null ? none : pulls(s, "open", { mentionedId: viewer }, null),
      pulls(s, "open", undefined),
      pulls(s, "closed", undefined),
      viewer === null ? [] : mentionsSaid(s),
    ]);
  if (members === null)
    return {
      agents: [],
      more: false,
      refused: true,
      needs: [],
      wrong: [],
      landed: [],
      partial: false,
      failed: false,
    };
  const agents = members.agents;
  const byId = new Map(agents.map((a) => [a.id, a]));

  const entries: Listed[] = [
    ...requested.reviews,
    ...mentioned.reviews,
    ...open.reviews,
    ...closed.reviews,
  ];
  const repoOf = await repoNames(
    s,
    entries.map((e) => e.repoId),
  );
  const itemOf = (
    repoId: number,
    number: number,
    title: string,
    pull: boolean,
    p?: Listed["pull"],
  ): Item | null => {
    const repo = repoOf(repoId);
    if (repo === undefined) return null;
    return {
      repo,
      number,
      title,
      pull,
      href: pull ? pullPath(repo, number) : issuePath(repo, number),
      additions: p?.additions ?? null,
      deletions: p?.deletions ?? null,
      files: p?.changedFiles ?? null,
      base: p?.baseRef ?? null,
    };
  };

  // 1. Ready for you. Each pull request once, in the first kind it's found as.
  const needs: Need[] = [];
  const seen = new Set<string>();
  const once = (repoId: number, number: number) => {
    const k = `${repoId}#${number}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };
  for (const e of requested.reviews) {
    const agent = byId.get(e.authorId);
    if (agent === undefined || e.pull === null || e.pull.draft) continue;
    const item = itemOf(e.repoId, e.number, e.title, true, e.pull);
    if (item === null || !once(e.repoId, e.number)) continue;
    const merge =
      e.pull.waitingOn.kind === "merger" &&
      viewer !== null &&
      e.pull.waitingOn.accounts.includes(viewer);
    needs.push({
      kind: merge ? "merge" : "review",
      agent,
      item,
      quote: null,
      since: e.updatedAt,
    });
  }
  for (const e of open.reviews) {
    // Its next move is the viewer's without a request naming them: a review, or approved and ready to merge.
    const agent = byId.get(e.authorId);
    if (
      agent === undefined ||
      e.pull === null ||
      e.pull.draft ||
      viewer === null
    )
      continue;
    // Ready for the viewer (at-work.ts's rule, isReady): they may write there, it isn't a draft, it
    // merges cleanly with its required checks passing, its author isn't the one to move, and they
    // haven't given a verdict on what it is now.
    const p = e.pull;
    const mayWrite =
      e.role === "write" || e.role === "maintain" || e.role === "admin";
    if (
      !mayWrite ||
      p.mergeable === "conflicting" ||
      p.failingRequired.length > 0 ||
      p.waitingOn.kind === "author" ||
      (p.myVerdict !== null && p.myVerdict.current)
    )
      continue;
    const kind = p.waitingOn.kind === "merger" ? "merger" : "reviewers";
    const item = itemOf(e.repoId, e.number, e.title, true, e.pull);
    if (item === null || !once(e.repoId, e.number)) continue;
    needs.push({
      kind: kind === "merger" ? "merge" : "review",
      agent,
      item,
      quote: null,
      since: e.updatedAt,
    });
  }
  for (const e of mentioned.reviews) {
    const agent = byId.get(e.authorId);
    if (agent === undefined) continue;
    const item = itemOf(
      e.repoId,
      e.number,
      e.title,
      e.kind === "pull",
      e.pull ?? undefined,
    );
    if (item === null || !once(e.repoId, e.number)) continue;
    needs.push({
      kind: "mention",
      agent,
      item,
      quote: passageFor(unread, item) ?? null,
      since: e.updatedAt,
    });
  }
  // Newest first: what just became ready is what a person hasn't seen.
  needs.sort((a, b) => b.since - a.since);

  // 2. Going wrong: the agent itself first, then its pull requests. A stop someone chose isn't one:
  // the team column says who stopped it and why.
  const wrong: Wrong[] = [];
  for (const a of agents) {
    if (a.condition.why !== null && !a.condition.chosen) {
      wrong.push({
        kind:
          a.condition.state === "exhausted"
            ? "budget"
            : a.condition.state === "unheard"
              ? "unheard"
              : "stopped",
        agent: a,
        text: a.condition.why,
        item: null,
        checks: [],
        since: a.condition.since,
      });
    }
  }
  for (const e of open.reviews) {
    const agent = byId.get(e.authorId);
    if (agent === undefined || e.pull === null || e.pull.draft) continue;
    const item = itemOf(e.repoId, e.number, e.title, true, e.pull);
    if (item === null) continue;
    if (e.pull.failingRequired.length > 0)
      wrong.push({
        kind: "checks",
        agent,
        text:
          e.pull.failingRequired.length === 1
            ? "a required check is failing on"
            : `${e.pull.failingRequired.length} required checks are failing on`,
        item,
        checks: e.pull.failingRequired,
        since: e.updatedAt,
      });
    else if (e.pull.reviewState === "changes_requested")
      wrong.push({
        kind: "changes",
        agent,
        text: "changes requested on",
        item,
        checks: [],
        since: e.updatedAt,
      });
    else if (e.pull.mergeable === "conflicting")
      wrong.push({
        kind: "conflict",
        agent,
        text: "has conflicts on",
        item,
        checks: [],
        since: e.updatedAt,
      });
  }

  // 3. Landed: merged since `since`, newest first.
  const landed: Landing[] = closed.reviews.flatMap((e) => {
    const agent = byId.get(e.authorId);
    if (
      agent === undefined ||
      e.state !== "merged" ||
      e.closedAt === null ||
      e.closedAt <= since
    )
      return [];
    const item = itemOf(e.repoId, e.number, e.title, true, e.pull ?? undefined);
    return item === null ? [] : [{ agent, item, at: e.closedAt }];
  });
  landed.sort((a, b) => b.at - a.at);
  wrong.sort((a, b) => (b.since ?? 0) - (a.since ?? 0));

  return {
    agents,
    more: members.next !== null,
    refused: false,
    needs,
    wrong,
    landed,
    partial: open.cursor !== null || closed.cursor !== null,
    failed: [requested, mentioned, open, closed].some((r) => r.failed),
  };
}
