// Home's "What comes first": the top of the order people put the work in, for the repositories the
// viewer's agents are working in (the ones their statuses name most), each card with who's on it.
// The order is the board's ranks, lower first (lib/board-order.ts); Home shows only its top.
//
// Bounds, in subrequests: one board read per repository, at most ORDER_REPOS, together. A board the
// viewer can't read, or one with no order set, is left out.

import { HttpError } from "@githost/lib/http-error";
import type * as Record_ from "@githost/repo/record";
import * as RecordClient from "@githost/repo/record-client";
import { inRankOrder } from "../board-order";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import type { AgentSaid } from "./agents";

/** The repositories whose order Home shows. */
export const ORDER_REPOS = 2;
/** The cards of each order Home shows. */
export const ORDER_CARDS = 3;

export interface OrderCard {
  readonly path: string;
  readonly number: number | null;
  readonly title: string;
  readonly state: string | null;
  readonly assignees: readonly string[];
}

export interface Order {
  readonly repoId: number;
  readonly repo: string;
  readonly cards: readonly OrderCard[];
  /** Open cards in the order past those shown. */
  readonly more: number;
}

/** The repositories the agents' newest words name, most named first: at most ORDER_REPOS. */
export function orderRepos(
  agents: readonly AgentSaid[],
): { repoId: number; repo: string }[] {
  const named = new Map<number, { repo: string; n: number }>();
  for (const a of agents) {
    const i = a.said?.issue;
    if (i === undefined || i === null) continue;
    named.set(i.repoId, { repo: i.repo, n: (named.get(i.repoId)?.n ?? 0) + 1 });
  }
  return [...named]
    .sort((a, b) =>
      b[1].n !== a[1].n ? b[1].n - a[1].n : a[1].repo.localeCompare(b[1].repo),
    )
    .slice(0, ORDER_REPOS)
    .map(([repoId, { repo }]) => ({ repoId, repo }));
}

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

/** The top of each repository's order: one call each. */
export async function readOrders(
  s: Services,
  repos: readonly { repoId: number; repo: string }[],
): Promise<Order[]> {
  const boards = await Promise.all(
    repos.map(({ repoId }) =>
      onRepo(s, "repo board", (a) =>
        RecordClient.readBoard(a, repoId, { project: "" }),
      ).catch((e: unknown) => {
        // Not the viewer's to read, or gone: no order from it.
        if (e instanceof HttpError && (e.status === 403 || e.status === 404))
          return null;
        throw e;
      }),
    ),
  );
  return repos.flatMap(({ repoId, repo }, i) => {
    const ranked = inRankOrder(openCards(boards[i] ?? null));
    if (ranked.length === 0) return [];
    return [
      {
        repoId,
        repo,
        cards: ranked.slice(0, ORDER_CARDS).map((c) => ({
          path: c.path,
          number: c.number,
          title: c.title,
          state: c.state,
          assignees: c.assignees,
        })),
        more: Math.max(0, ranked.length - ORDER_CARDS),
      },
    ];
  });
}

/** Whether an agent's newest words are about `card` of `repoId`. */
export function onCard(
  said: AgentSaid["said"],
  repoId: number,
  card: OrderCard,
): boolean {
  const i = said?.issue;
  if (i === undefined || i === null || i.repoId !== repoId) return false;
  return "number" in i
    ? card.number !== null && i.number === card.number
    : i.path === card.path;
}
