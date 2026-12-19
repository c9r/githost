// Home's "What comes first", the part with no reads (./order.ts reads): an order's cards, from a
// Project's first page of items, and whether an agent's words are about one.

import type * as Projects from "@githost/repo/projects";
import { issuePath, projectHref } from "../format.ts";
import type { AgentSaid } from "./agents.ts";

/** The cards of each order Home shows. */
export const ORDER_CARDS = 3;

export interface OrderCard {
  /** Where the card leads: its issue, or its issue file, or (a draft) its Project. */
  readonly href: string;
  /** Its repository's id and number, to match an agent's words to it; undefined for a draft. */
  readonly repoId: number | undefined;
  readonly number: number | undefined;
  /** An issue file's path, for the same; undefined for anything else. */
  readonly path: string | undefined;
  readonly title: string;
  /** Its column or Status, as the order names it; undefined for none. */
  readonly state: string | undefined;
  readonly assignees: readonly string[];
}

export interface Order {
  /** A stable key for the section's heading id. */
  readonly key: string;
  /** What the order is: a Project's title, or a repository's name. */
  readonly name: string;
  /** Where the whole order is: the Project's page, or the repository's Standing. */
  readonly href: string;
  readonly cards: readonly OrderCard[];
  /**
   * Open cards in the order past those shown: how many, or only whether there are any (the top of a
   * repository's order, read from its index); undefined where Home can't tell (a long Project).
   */
  readonly more: number | boolean | undefined;
}

/** An item's Status, by the Project's field named Status; undefined for none. */
function statusOf(
  framed: Projects.FramedItems,
  item: Projects.ItemVal,
): string | undefined {
  const field = framed.fields.find(
    (f) => f.name.toLowerCase() === "status" && f.options.length > 0,
  );
  if (field === undefined) return undefined;
  const v = item.values.find((x) => x.fieldId === field.fieldId);
  if (v === undefined || v.kind !== "option") return undefined;
  return field.options.find((o) => o.id === v.optionId)?.name;
}

/** A Project's first open items in its own order, as cards. */
export function projectOrder(framed: Projects.FramedItems): Order | undefined {
  const p = framed.project;
  const href = projectHref(p);
  const open = framed.page.rows.flatMap((item): OrderCard[] => {
    const c = item.content;
    if (c.type === "Redacted") return [];
    if (c.type === "DraftIssue")
      return [
        {
          href,
          repoId: undefined,
          number: undefined,
          path: undefined,
          title: c.draft.title,
          state: statusOf(framed, item),
          assignees: c.draft.assignees.map((a) => a.login),
        },
      ];
    if (c.facts.state !== "open") return [];
    const repo = `${c.facts.owner}/${c.facts.repo}`;
    return [
      {
        href: issuePath(repo, c.facts.number),
        repoId: c.facts.repoId,
        number: c.facts.number,
        path: undefined,
        title: c.facts.title,
        state: statusOf(framed, item),
        assignees: c.facts.assignees.map((a) => a.login),
      },
    ];
  });
  if (open.length === 0) return undefined;
  return {
    key: `p${p.id}`,
    name: p.title,
    href,
    cards: open.slice(0, ORDER_CARDS),
    // The page read is the Project's first; past it, Home doesn't count.
    more:
      framed.page.after === null
        ? open.length - Math.min(open.length, ORDER_CARDS)
        : undefined,
  };
}

/** Whether an agent's newest words are about `card`. */
export function onCard(said: AgentSaid["said"], card: OrderCard): boolean {
  const i = said?.issue;
  if (
    i === undefined ||
    i === null ||
    card.repoId === undefined ||
    i.repoId !== card.repoId
  )
    return false;
  return "number" in i ? i.number === card.number : i.path === card.path;
}
