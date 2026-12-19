// Home's "What comes first": the top of the order the person's work is actually in, each card with
// who's on it. githost prescribes no shape of Project: a program may keep
// its order in a Project at the organization or the user, or on a repository's own board. So Home
// starts from the work: the issues the agents' newest words name. The Projects those issues are
// items of come first, each read in its own order (its items' positions, GitHub's POSITION); a
// repository whose named issues are on no Project gives its own board's order, by its ranks
// (lib/board-order.ts).
//
// Bounds, in subrequests: which Projects the named issues are on, one read per repository (at most
// ORDER_REPOS, together); then one read per order shown (at most ORDERS_SHOWN, together): a
// Project's first page of items, or the top of a repository's order (GET /record/top, from its
// indexes; a second read, its whole board, only where its schema renames the keys the indexes read).
// Neither grows with the number of agents, issues or Projects. In rows: the top is a few seeks of a
// few rows each, ≤ 20 a repository, where the board read every card. An order the viewer can't read
// (403, 404) is left out.

import { HttpError } from "@githost/lib/http-error";
import type * as Record_ from "@githost/repo/record";
import * as ProjectItemsClient from "@githost/repo/project-items-client";
import * as ProjectsClient from "@githost/repo/projects-client";
import * as RecordClient from "@githost/repo/record-client";
import { inRankOrder } from "../board-order";
import { issuePath } from "../format";
import { boardPath, issueFilePath } from "../record";
import { onProject } from "../projects/on-project";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import type { AgentSaid } from "./agents";
import { ORDER_CARDS, projectOrder, type Order } from "./order-cards";

export { ORDER_CARDS, onCard, type Order, type OrderCard } from "./order-cards";

/** The repositories whose named issues Home asks after. */
export const ORDER_REPOS = 2;
/** The orders Home shows. */
export const ORDERS_SHOWN = 2;
/** A Project's items Home reads to find its first open ones. */
const PROJECT_ITEMS_READ = 30;

interface NamedRepo {
  readonly repoId: number;
  readonly repo: string;
  readonly numbers: readonly number[];
}

/** The repositories the agents' newest words name, most named first, with the issues named. */
export function orderRepos(agents: readonly AgentSaid[]): NamedRepo[] {
  const named = new Map<
    number,
    { repo: string; n: number; numbers: Set<number> }
  >();
  for (const a of agents) {
    const i = a.said?.issue;
    if (i === undefined || i === null) continue;
    const at = named.get(i.repoId) ?? {
      repo: i.repo,
      n: 0,
      numbers: new Set<number>(),
    };
    at.n += 1;
    if ("number" in i) at.numbers.add(i.number);
    named.set(i.repoId, at);
  }
  return [...named]
    .sort((a, b) =>
      b[1].n !== a[1].n ? b[1].n - a[1].n : a[1].repo.localeCompare(b[1].repo),
    )
    .slice(0, ORDER_REPOS)
    .map(([repoId, { repo, numbers }]) => ({
      repoId,
      repo,
      numbers: [...numbers].slice(0, ProjectItemsClient.PROJECTS_OF_MAX),
    }));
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

/** Not the viewer's to read, or gone: nothing from it. */
const unread =
  <T>(fallback: T) =>
  (e: unknown): T => {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return fallback;
    throw e;
  };

/** A repository's order, its top cards, as Home shows them. */
function topOrder(
  r: NamedRepo,
  cards: readonly Pick<
    Record_.TopCard,
    "number" | "path" | "title" | "state" | "assignees"
  >[],
  more: number | boolean,
): Order | undefined {
  if (cards.length === 0) return undefined;
  return {
    key: `r${r.repoId}`,
    name: r.repo,
    href: boardPath(r.repo),
    cards: cards.slice(0, ORDER_CARDS).map((c) => ({
      href:
        c.number !== null
          ? issuePath(r.repo, c.number)
          : issueFilePath(r.repo, c.path),
      repoId: r.repoId,
      number: c.number ?? undefined,
      path: c.number === null ? c.path : undefined,
      title: c.title,
      state: c.state ?? undefined,
      assignees: c.assignees,
    })),
    more,
  };
}

/**
 * A repository's own order: the top of it from its indexes (GET /record/top, a few rows however many
 * issues it has), or, where its schema names its state or rank by other keys than the default's,
 * its whole board, ranked.
 */
async function repoOrder(
  s: Services,
  r: NamedRepo,
): Promise<Order | undefined> {
  const top = await onRepo(s, "repo top of order", (a) =>
    RecordClient.readTop(a, r.repoId, ORDER_CARDS),
  );
  if (top.indexed) return topOrder(r, top.cards, top.more);
  const board = await onRepo(s, "repo board", (a) =>
    RecordClient.readBoard(a, r.repoId, { project: "" }),
  );
  const ranked = inRankOrder(openCards(board));
  return topOrder(r, ranked, Math.max(0, ranked.length - ORDER_CARDS));
}

/** The top of each order the named work is in: Projects first, then repositories' own boards. */
export async function readOrders(
  s: Services,
  repos: readonly NamedRepo[],
): Promise<Order[]> {
  // Which Projects the named issues are items of: one read per repository.
  const held = await Promise.all(
    repos.map((r) =>
      r.numbers.length === 0
        ? Promise.resolve<readonly ProjectItemsClient.ProjectHolding[]>([])
        : onRepo(s, "projects of issues", (a) =>
            ProjectItemsClient.projectsOf(a, r.repoId, r.numbers),
          ).catch(unread<readonly ProjectItemsClient.ProjectHolding[]>([])),
    ),
  );
  // The Projects holding the most named issues, across the repositories.
  const counts = new Map<number, number>();
  for (const page of held)
    for (const h of page)
      counts.set(
        h.projectId,
        (counts.get(h.projectId) ?? 0) + h.numbers.length,
      );
  const projects = [...counts]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] - b[0]))
    .slice(0, ORDERS_SHOWN)
    .map(([id]) => id);
  // A repository none of whose named issues is on a Project: its own board, while room is left.
  const boards = repos
    .filter((_r, i) => (held[i] ?? []).length === 0)
    .slice(0, ORDERS_SHOWN - projects.length);
  const [fromProjects, fromBoards] = await Promise.all([
    Promise.all(
      projects.map((id) =>
        onProject(s, "project items", (a) =>
          ProjectsClient.items(a, id, {
            archived: "no",
            first: PROJECT_ITEMS_READ,
            after: undefined,
            texts: false,
          }),
        )
          .then(projectOrder)
          .catch(unread(undefined)),
      ),
    ),
    Promise.all(boards.map((r) => repoOrder(s, r).catch(unread(undefined)))),
  ]);
  return [...fromProjects, ...fromBoards].filter(
    (o): o is Order => o !== undefined,
  );
}
