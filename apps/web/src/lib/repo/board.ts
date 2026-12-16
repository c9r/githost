// A project's board from repo's record (RecordClient.readBoard) mapped onto the Board the board pages
// already draw (lib/record.ts, lib/board-page.ts). A repository without an issue folder has no board
// (repo's `schema` null).

import type * as Record_ from "@githost/repo/record";
import {
  COLUMN_COLORS,
  type Board,
  type Card,
  type ColumnColor,
} from "../record";

const iso = (ms: number): string => new Date(ms).toISOString();

function cardOf(c: Record_.Card): Card {
  return {
    path: c.path,
    project: c.project,
    title: c.title,
    column: c.column,
    state: c.state,
    rank: c.rank,
    assignees: [...c.assignees],
    // No board page draws when each assignee last pushed.
    assignees_active: {},
    labels: [...c.labels],
    updated: c.changedAt === null ? null : iso(c.changedAt),
    branch: c.branch,
    diverged: c.diverged,
    parent:
      c.parent === null ? null : { path: c.parent.path, title: c.parent.title },
    children: c.children === null ? null : { ...c.children },
    due: c.due,
    past_due: c.pastDue,
    start: c.start,
    movable: c.movable,
    held: c.held,
    schema:
      c.schema === null ? null : { ...c.schema, states: [...c.schema.states] },
  };
}

/** The page's board, or null where the repository keeps no issues. */
export function boardOf(b: Record_.Board): Board | null {
  const schema = b.schema;
  if (schema === null) return null;
  return {
    project: b.project,
    columns_editable: b.columnsEditable,
    column: schema.column,
    order: schema.order,
    closed: schema.closed,
    due: b.due,
    states: [...schema.states],
    pending: b.pending,
    built_from: b.builtFrom,
    columns: b.columns.map((c) => ({
      value: c.value,
      count: c.count,
      cards: c.cards.map(cardOf),
      unlisted: c.unlisted,
      // The schema's look for it (Record.Column): an unknown color reads as none.
      color: COLUMN_COLORS.includes(c.color as ColumnColor)
        ? (c.color as ColumnColor)
        : null,
      description: c.description,
      limit: c.limit,
    })),
    description: b.description === null ? null : { ...b.description },
  };
}
