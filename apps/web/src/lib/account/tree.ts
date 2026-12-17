// Who started whom (pages/agents/tree.astro): the owner's agents as auth keeps their tree, nested,
// each with its state and the issue it's on, a page at a time. What an agent is on names a
// repository; the viewer sees it only where they may read that repository (auth doesn't filter it:
// whoever shows it does, as mcp's `agents` does).
import * as AgentsClient from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import { HttpError } from "@githost/lib/http-error";
import * as ReadsClient from "@githost/repo/reads";
import { goalOfKey } from "../goal";
import type { Goal } from "../sessions";
import type { Services } from "../services/request";
import type { AgentsOwner } from "./agents";
import { compactOf, type ShownCompact } from "./people-index";

/** How many agents a page of the tree holds. */
export const TREE_PAGE = 50;
/** How far down the tree reads: auth's most. Below it a row says how many it started. */
export const TREE_DEPTH = 8;

/** One agent in the tree, and those it started that this page holds. */
export interface TreeNode {
  readonly login: string;
  readonly depth: number;
  /** How many it started, all told; `below` holds those on this page and this deep. */
  readonly started: number;
  readonly session: ShownCompact;
  /** Its access is revoked. */
  readonly revoked: boolean;
  /** Its organization's person left, so it's stopped. */
  readonly creatorLeft: boolean;
  /** The issue it's on, where the viewer may read its repository. */
  readonly on: Goal | null;
  readonly below: readonly TreeNode[];
}

export interface TreePage {
  /** The page's agents whose starter isn't on it, each with those below it. */
  readonly roots: readonly TreeNode[];
  /** How many agents the page holds. */
  readonly count: number;
  /** The cursor for the next page; null: the last. */
  readonly next: string | null;
}

/**
 * `owner/name#12` or `owner/name:path` as a goal; null for anything else, a goal in words included:
 * a list shows what its repository's readers may see, and the words are for those who answer for the
 * agent (its session page shows them).
 */
export function goalOf(key: string): Extract<Goal, { repo: string }> | null {
  const n = /^([^/\s#:]+\/[^/\s#:]+)#(\d+)$/.exec(key);
  if (n !== null) return { repo: n[1]!, number: Number(n[2]) };
  const p = /^([^/\s#:]+\/[^/\s#:]+):(.+)$/.exec(key);
  return p === null ? null : { repo: p[1]!, path: p[2]! };
}

/**
 * A list's goal, as the viewer may see it: an issue's or file's when they read its repository (`reads`,
 * lower-cased); one in words when they answer for the agent (`mayStart`: its owner, the organization's
 * owner, or one in its chain, who read its transcript too), never to an organization's other members.
 */
export function shownGoal(
  goal: string | null,
  reads: ReadonlySet<string>,
  mayStart: boolean,
): Goal | null {
  if (goal === null) return null;
  if (goal.startsWith('"')) return mayStart ? (goalOfKey(goal) ?? null) : null;
  const g = goalOf(goal);
  return g !== null && reads.has(g.repo.toLowerCase()) ? g : null;
}

/**
 * Nests a page that's depth first: each row goes under the nearest row before it that's shallower,
 * or is a root where there's none (a page that starts partway down a tree).
 */
export function nest<T extends { readonly depth: number }>(
  rows: readonly T[],
  node: (row: T, below: readonly TreeNode[]) => TreeNode,
): TreeNode[] {
  interface Open {
    readonly row: T;
    readonly below: TreeNode[];
  }
  const roots: TreeNode[] = [];
  const open: Open[] = [];
  const close = (o: Open) => {
    const done = node(o.row, o.below);
    (open.at(-1)?.below ?? roots).push(done);
  };
  for (const row of rows) {
    while (open.length > 0 && open.at(-1)!.row.depth >= row.depth)
      close(open.pop()!);
    open.push({ row, below: [] });
  }
  while (open.length > 0) close(open.pop()!);
  return roots;
}

/**
 * A page of `owner`'s tree after `after` (null: from the top), or below `under` (an agent viewer's
 * own). null where auth refuses the viewer (403, 404). A cursor auth refuses (400) reads the first
 * page.
 *
 * Bounds, in subrequests: the tree 1 (again from the top for a refused cursor 1), which of its goals'
 * repositories the viewer reads 1, only when any has one and `goals`: 3 at most, however many agents.
 */
export async function treePage(
  s: Services,
  owner: AgentsOwner,
  under: number | null,
  after: string | null,
  // /agents reads what each said itself, so it skips the goals' repositories (one read fewer).
  opts: { readonly goals: boolean } = { goals: true },
): Promise<TreePage | null> {
  const ask = (cursor: string | null) =>
    s.withSeal(async (on) => {
      s.budget.spend("auth agents tree");
      return AgentsClient.agentTree(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: owner.id },
        { under, depth: TREE_DEPTH, after: cursor, limit: TREE_PAGE },
      );
    });
  const page = await ask(after).catch((e: unknown) => {
    if (!(e instanceof HttpError)) throw e;
    if (after !== null && e.status === 400) return ask(null);
    if (e.status === 403 || e.status === 404) return null;
    throw e;
  });
  if (page === null) return null;
  const reads = opts.goals
    ? await goalsRead(s, page.agents)
    : new Set<string>();
  return {
    roots: nest(page.agents, (a: Agents.InTree, below) => ({
      login: a.key.login,
      depth: a.depth,
      started: a.children,
      session: compactOf(a),
      revoked: a.key.revoked,
      creatorLeft: a.creatorLeft,
      on: shownGoal(a.goal, reads, a.mayStart),
      below,
    })),
    count: page.agents.length,
    next: page.next,
  };
}

/** Which of the page's goals' repositories the viewer reads, lower-cased: one read, or none. */
export async function goalsRead(
  s: Services,
  agents: readonly { readonly goal: string | null }[],
): Promise<ReadonlySet<string>> {
  const repos = [
    ...new Set(
      agents.flatMap((a) => {
        const g = a.goal === null ? null : goalOf(a.goal);
        return g === null ? [] : [g.repo.toLowerCase()];
      }),
    ),
  ].slice(0, ReadsClient.MAX_READABLE);
  if (repos.length === 0) return new Set();
  const found = await s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, {
      names: repos.map((r) => ({
        owner: r.slice(0, r.indexOf("/")),
        name: r.slice(r.indexOf("/") + 1),
      })),
    });
  });
  return new Set(found.found.map((f) => f.asked.toLowerCase()));
}
