// What a layout offers someone who may write (VIEWS.md, "Writes"): where its forms post, which
// field its columns and lanes set, and, per card or row, the Move menu's choices. Every drag is one
// of these choices, so the menu reaches all of them without a pointer or JavaScript.

import type {
  FieldVal,
  Grid,
  GridCell,
  GridGroup,
  GridRow,
} from "@githost/repo/projects";
import { settable } from "./moves";
import type { ViewHref } from "./view-href";

/** A column or lane a card can go to. */
export interface Choice {
  readonly key: string;
  readonly name: string;
}

/** The layout's writes, the same for every card. */
export interface Moves {
  /** Where its forms post: the view, its overrides kept. */
  readonly action: string;
  /** No sort applies: items can be reordered (Move to top, drag within a column). */
  readonly manual: boolean;
  /** The field the columns set; undefined for a table's one column. */
  readonly field: FieldVal | undefined;
  /** The field the lanes (a table's groups) set, when a write can set every lane's value. */
  readonly lane: FieldVal | undefined;
  /** The shown columns a card can go to. */
  readonly columns: readonly Choice[];
  /** The lanes a card can go to (when `lane`). */
  readonly lanes: readonly Choice[];
  /** A file board's: no Archive or Delete (ProjectCan.files). */
  readonly files: boolean;
}

export function movesOf(grid: Grid, href: ViewHref, files = false): Moves {
  const byId = (id: number | undefined): FieldVal | undefined =>
    id === undefined ? undefined : grid.fields.find((f) => f.fieldId === id);
  const field = grid.columns.some((c) => c.key === "all")
    ? undefined
    : byId(grid.applied.verticalGroupBy[0]);
  const ungrouped = grid.groups.length === 1 && grid.groups[0]?.key === "all";
  const laneField = ungrouped ? undefined : byId(grid.applied.groupBy[0]);
  // A lane by a value from the issue itself (assignees, labels, repository…) takes no drop.
  const lane =
    laneField !== undefined && grid.groups.every((g) => settable(g.key))
      ? laneField
      : undefined;
  // Every value the lane's field takes, not only the groups drawn: an empty "No <field>" isn't drawn,
  // and a later page's groups are on another page.
  const named =
    lane?.dataType === "SINGLE_SELECT"
      ? lane.options.map((o) => ({ key: o.id, name: o.name }))
      : lane?.dataType === "ITERATION"
        ? (lane.iteration?.iterations ?? []).map((i) => ({
            key: i.id,
            name: i.title,
          }))
        : grid.groups
            .filter((g) => g.key !== "none")
            .map((g) => ({ key: g.key, name: g.name }));
  return {
    action: href.with({}),
    // A file board's order is its files' ranks, which a move doesn't write yet.
    manual: grid.manualOrder && !files,
    files,
    field,
    lane,
    columns:
      field === undefined
        ? []
        : grid.columns
            .filter((c) => !c.hidden)
            .map((c) => ({ key: c.key, name: c.name })),
    lanes:
      lane === undefined
        ? []
        : [{ key: "none", name: "No " + lane.name }, ...named],
  };
}

/** One card's Move menu. */
export interface Steer {
  readonly action: string;
  readonly item: number;
  readonly title: string;
  readonly type: GridRow["type"];
  /** Its repository (`owner/name`); undefined for a draft, and for one the viewer can't read. */
  readonly from: string | undefined;
  /** The item's updatedAt as drawn: a write's `expect`. */
  readonly expect: number;
  readonly field: FieldVal | undefined;
  /** The other columns it can go to (Move to <column>). */
  readonly columns: readonly Choice[];
  /** Move to top: no sort applies and it isn't first already. */
  readonly top: boolean;
  /** Move to bottom, after this item: no sort, its cell fully drawn, and it isn't last already. */
  readonly bottom: number | undefined;
  readonly lane: FieldVal | undefined;
  /** The other lanes it can go to. */
  readonly lanes: readonly Choice[];
  /** As Moves'. */
  readonly files: boolean;
}

export function steerOf(
  m: Moves,
  group: GridGroup,
  cell: GridCell,
  row: GridRow,
): Steer {
  const at = cell.rows.findIndex((r) => r.itemId === row.itemId);
  const last = cell.rows.at(-1);
  return {
    action: m.action,
    item: row.itemId,
    title: row.title,
    type: row.type,
    from: row.repo === null ? undefined : `${row.repo.owner}/${row.repo.name}`,
    expect: row.itemUpdatedAt,
    field: m.field,
    columns: m.columns.filter((c) => c.key !== cell.column),
    top: m.manual && at > 0,
    bottom:
      m.manual &&
      cell.after === null &&
      last !== undefined &&
      last.itemId !== row.itemId
        ? last.itemId
        : undefined,
    lane: m.lane,
    lanes: m.lanes.filter((l) => l.key !== group.key),
    files: m.files,
  };
}
