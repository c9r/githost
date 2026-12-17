/**
 * A project folder's board: its issues as a board or a list, at every scope (/projects/board for
 * every project folder, /projects/<path> for one; the Projects tab itself lists the linked Projects), read once and drawn many ways (projects/design/projects-ux/
 * DIRECTION.md on the program repository). Everything a view changes (board or list, swimlanes,
 * grouping, sorting, filters) is in its URL and is drawn from the one board read, so none of it costs
 * a subrequest. The page reads the repository (2), the board and the projects for the picker (2),
 * then the people they name (1) and either, with no board, the record (to tell an empty one from no
 * project) or the board's description rendered (1): at most 6. A failed read of the picker's projects
 * fails the page, where main drew it without the picker: the page doesn't hide a broken read.
 *
 * Steering posts back here: the Move menu (`to` or `column`), a drop (`into` and `after`, from a
 * drag or the keyboard's Space), Add and Rename column, and Start a project. Each move reads the
 * board afresh, works out the card's place on that board, and has the repository write it
 * (PATCH /record/cards: the card, and up to 4 neighbors renumbered, one commit as the person on the
 * card's branch, each against the blob it reads). So what the move is checked
 * against is the board at the post, not the page the person saw, as on main: a card that moved since
 * the page was drawn moves again from where it is now. A drop also names the neighbor it was dropped
 * after: when that neighbor moved since, nothing is written and the page says so, as an expected
 * outcome (attention), with the board as it stands. A file changed between the read and the commit
 * is refused (409), and the page says the card stayed where it was.
 */
import type { AstroGlobal } from "astro";
import { HttpError } from "@githost/lib/http-error";
import * as RecordClient from "@githost/repo/record-client";
import { ApiError, type Readme } from "./api";
import {
  assigneeNames,
  assigneesOf,
  namedAssignees,
  place,
  placeAt,
  firstOf,
  rankNumber,
  reassigned,
  titleOf,
  unread,
  withAssignees,
  withWritten,
  writtenOf,
  writtenParams,
  type AssigneeNames,
  type Move,
  type Placed,
  type Written,
} from "./board-order";
import { viewerCan } from "./can";
import { isDate, ZOOMS, type Zoom } from "./roadmap";
import { failure } from "./collab-forms";
import type { SavedView, ViewOp } from "@githost/repo/record-views-file";
import {
  hasQualifier,
  matcher,
  setQualifier,
  valuesFor,
  type Context,
  type Item,
  type Query,
} from "@githost/lib/view-query";
import {
  changes,
  currentView,
  mergedParams,
  savedParams,
  settingsOf,
  settingsToSave,
  viewQuery,
  viewSaid,
  type Change,
} from "./views-page";
import { pullPath, repoParam } from "./format";
import {
  defaultFields,
  fieldsOf,
  sameFields,
  sortOf,
  sortParam,
  type FieldKey,
  type SortBy,
} from "./table-fields";
import { load } from "./page";
import {
  boardPath,
  COLUMN_COLORS,
  shortRef,
  type Board,
  type Card,
  type ColumnColor,
  type RecordProject,
} from "./record";
import { boardOf } from "./repo/board";
import { onRepo, peopleAndNames } from "./repo/collab";
import { repoPage, type FoundRepo } from "./repo/page";
import { projectOf, projectPeople } from "./repo/record-summary";

/** Waits (ms) before each retry of a column write the repo refused while catching up: four tries in
 * about two seconds, a fixed number of subrequests however long the lag. */
const CATCH_UP_WAITS = [250, 600, 1200] as const;

/** The repo's 409 while its record hasn't indexed the branch's tip yet (record-writes' changeColumns). */
function catchingUp(e: unknown): boolean {
  return (
    (e instanceof ApiError || e instanceof HttpError) &&
    e.status === 409 &&
    e.message.includes("hasn't caught up")
  );
}

export type View = "board" | "list" | "roadmap";
export type Lanes = "none" | "assignee" | "project" | "parent";
export type Group = "state" | "assignee" | "project" | "parent" | "none";
/** What a board card shows, each on unless the view hides it (`cardhide=`). */
export type CardField =
  | "parent"
  | "project"
  | "due"
  | "progress"
  | "labels"
  | "assignees";
export const CARD_FIELDS: readonly [CardField, string][] = [
  ["parent", "Goal"],
  ["project", "Project"],
  ["due", "Due"],
  ["progress", "Progress"],
  ["labels", "Labels"],
  ["assignees", "Assignees"],
];
export type { SortBy as Sort } from "./table-fields";
/** The roadmap's order within a group: by start, by due, or the board's own. */
export type RoadmapOrder = "start" | "due" | "priority";
/** The filters: the filter box's written query (packages/lib/src/view-query.ts). */
export type Filters = { q: string };

/**
 * How the page is arranged, as its URL says. `view` is the layout ("list" is the table). `hide`:
 * the board's columns left out, by state value (`hide=done,review`), a view's choice and not the
 * schema's: anyone may hide one, and a saved view keeps it (projects/design/views-ux/DIRECTION.md
 * §1 on the program repository).
 */
export type Arrangement = {
  view: View;
  lanes: Lanes;
  group: Group;
  sort: SortBy;
  /** The table's columns as chosen; null: the defaults for its grouping (shownFields). */
  fields: FieldKey[] | null;
  /** The board's card fields hidden (`cardhide=`), in CARD_FIELDS' order. */
  cardHide: CardField[];
  filters: Filters;
  hide: string[];
  /** The roadmap's: order within a group, zoom, and the day the window opens on (never saved). */
  order: RoadmapOrder;
  zoom: Zoom;
  at: string | undefined;
};

const pick = <T extends string>(v: string | null, all: readonly T[], d: T): T =>
  (all as readonly string[]).includes(v ?? "") ? (v as T) : d;
const validDay = (s: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);
/** The longest query the page reads; longer is cut. */
export const QUERY_MAX = 500;

/**
 * The arrangement in a URL (views-ux DIRECTION §1): `layout` (board, table), `group` (the board's
 * swimlanes, the table's groups), `sort`, `fields`, `hide`, and `q`, the written query. The keys
 * before saved views still answer, so links in status files keep working: `view=list` is the
 * table, `lanes=` and `by=assignees` are the board's group, and `assignee`, `label`, `project` and
 * `due` fold into `q`.
 */
export function arrangementOf(
  params: URLSearchParams,
  _me?: string,
): Arrangement {
  const layout =
    params.get("layout") ?? (params.get("view") === "list" ? "table" : null);
  const view: View =
    layout === "table" ? "list" : layout === "roadmap" ? "roadmap" : "board";
  const g = params.get("group");
  const lanes: Lanes =
    view === "board" && g !== null
      ? pick(g, ["none", "assignee", "project", "parent"], "none")
      : params.get("by") === "assignees"
        ? "assignee"
        : pick(
            params.get("lanes"),
            ["none", "assignee", "project", "parent"],
            "none",
          );
  // The table groups by state unless told otherwise, the roadmap by goal.
  const group: Group =
    view === "list"
      ? pick(g, ["state", "assignee", "project", "parent", "none"], "state")
      : view === "roadmap"
        ? pick(g, ["state", "assignee", "project", "parent", "none"], "parent")
        : "state";
  let q = (params.get("q") ?? "").trim().slice(0, QUERY_MAX);
  const who = params.get("assignee");
  if (who !== null && /^@?[\w.-]{1,60}$/.test(who))
    q =
      who === "none"
        ? addToken(q, "no:assignee")
        : setQualifier(q, "assignee", who);
  const label = params.get("label");
  if (label !== null && label.length <= 100)
    q = setQualifier(q, "label", label);
  const project = params.get("project");
  if (project !== null && project.length <= 500)
    q = setQualifier(q, "project", project);
  const due = params.get("due") ?? "";
  if (validDay(due)) q = setQualifier(q, "due", `<=${due}`);
  // The table's defaults for its grouping are no choice at all, so a view keeps none.
  const fields = fieldsOf(params.get("fields"));
  return {
    view,
    lanes,
    group,
    sort: sortOf(view === "list" ? params.get("sort") : null),
    fields:
      fields !== null && !sameFields(fields, defaultFields(group))
        ? fields
        : null,
    hide: [
      ...new Set(
        (params.get("hide") ?? "")
          .split(",")
          .map((v) => v.trim())
          .filter((v) => v !== "" && v.length <= 64),
      ),
    ].slice(0, 50),
    cardHide: cardHideOf(params.get("cardhide")),
    filters: { q },
    order:
      view === "roadmap"
        ? pick(params.get("sort"), ["start", "due", "priority"], "start")
        : "start",
    zoom: pick(params.get("zoom"), ZOOMS, "month"),
    at: isDate(params.get("at")) ? (params.get("at") ?? undefined) : undefined,
  };
}

/** `cardhide=`: known card fields, each once, in their own order. */
function cardHideOf(raw: string | null): CardField[] {
  const asked = new Set((raw ?? "").split(",").map((k) => k.trim()));
  return CARD_FIELDS.map(([k]) => k).filter((k) => asked.has(k));
}

const addToken = (q: string, token: string) =>
  q.split(/\s+/).includes(token) ? q : `${q}${q !== "" ? " " : ""}${token}`;
const dropToken = (q: string, token: string) =>
  q
    .split(/\s+/)
    .filter((t) => t !== "" && t !== token)
    .join(" ");

/** The arrangement as query pairs, each only where it isn't the default. */
export function arrangementParams(a: Arrangement): [string, string][] {
  const q: [string, string][] = [];
  if (a.view !== "board")
    q.push(["layout", a.view === "list" ? "table" : "roadmap"]);
  if (a.view === "board" && a.lanes !== "none") q.push(["group", a.lanes]);
  if (a.view === "board" && a.cardHide.length > 0)
    q.push(["cardhide", a.cardHide.join(",")]);
  if (a.view === "list" && a.group !== "state") q.push(["group", a.group]);
  const sort = sortParam(a.sort);
  if (a.view === "list" && sort !== null) q.push(["sort", sort]);
  if (a.view === "list" && a.fields !== null)
    q.push(["fields", a.fields.join(",")]);
  if (a.view === "roadmap" && a.group !== "parent") q.push(["group", a.group]);
  if (a.view === "roadmap" && a.order !== "start") q.push(["sort", a.order]);
  if (a.view === "roadmap" && a.zoom !== "month") q.push(["zoom", a.zoom]);
  if (a.view === "roadmap" && a.at !== undefined) q.push(["at", a.at]);
  if (a.hide.length > 0) q.push(["hide", a.hide.join(",")]);
  if (a.filters.q !== "") q.push(["q", a.filters.q]);
  return q;
}

/** The table's columns: as chosen, else the defaults for its grouping. */
export const shownFields = (a: Arrangement): FieldKey[] =>
  a.fields ?? defaultFields(a.group);

/** What the shortcuts read from the query: the one value each sets, if any. */
export type Shortcuts = {
  assignee: string | null;
  mine: boolean;
  label: string | null;
  project: string | null;
};
export function shortcutsOf(q: string): Shortcuts {
  const one = (k: string) =>
    valuesFor(q, k).length === 1 ? valuesFor(q, k)[0]! : null;
  const assignee = q.split(/\s+/).includes("no:assignee")
    ? "none"
    : one("assignee");
  return {
    assignee,
    mine: hasQualifier(q, "assignee", "@me"),
    label: one("label"),
    project: one("project"),
  };
}

/** A shortcut's edit of the query: set (or, with null, clear) one of assignee, label, project. */
export type Edit = {
  assignee?: string | null;
  label?: string | null;
  project?: string | null;
  q?: string;
};
export function queryEdited(q: string, e: Edit): string {
  let next = e.q ?? q;
  if (e.assignee !== undefined) {
    next = setQualifier(dropToken(next, "no:assignee"), "assignee", null);
    if (e.assignee === "none") next = addToken(next, "no:assignee");
    else if (e.assignee !== null)
      next = setQualifier(next, "assignee", e.assignee);
  }
  if (e.label !== undefined) next = setQualifier(next, "label", e.label);
  if (e.project !== undefined) next = setQualifier(next, "project", e.project);
  return next;
}

export const filtering = (f: Filters) => f.q.trim() !== "";

/** A card as the query sees it; `closed` by the board's closed column. */
export function itemOf(
  card: Card,
  closed: string | null,
  names?: AssigneeNames,
): Item {
  const start = (card as Card & { start?: string | null }).start ?? null;
  return {
    title: card.title,
    path: card.path,
    project: card.project,
    state: card.state,
    closed: closed !== null && card.column === closed,
    assignees:
      names === undefined
        ? card.assignees
        : card.assignees.flatMap((a) => names.forms(a)),
    labels: card.labels,
    parent: card.parent,
    due: card.due,
    start,
    updated: card.updated,
    fields: {},
  };
}

/**
 * The board with only the cards that pass. Each column keeps its true size as `total`, and says
 * whether it's `partial`: more cards than the read returned, so a filter only saw the first ones.
 */
export type Shown = Omit<Board, "columns"> & {
  columns: (Board["columns"][number] & {
    total: number;
    read: number;
    partial: boolean;
  })[];
  query: Query;
};
export function filtered(
  board: Board,
  f: Filters,
  ctx: Context,
  names?: AssigneeNames,
): Shown {
  const on = filtering(f);
  const m = matcher(f.q, ctx);
  return {
    ...board,
    query: m.query,
    columns: board.columns.map((c) => {
      const cards = on
        ? c.cards.filter((k) => m.test(itemOf(k, board.closed, names)))
        : c.cards;
      return {
        ...c,
        cards,
        count: on ? cards.length : c.count,
        total: c.count,
        read: c.cards.length,
        partial: on && c.count > c.cards.length,
      };
    }),
  };
}

/**
 * The board with a column for each carried move into a state it has no column for yet. A state only
 * some projects use has one only while it holds a card, so the first card moved there had nowhere to
 * be drawn until the index read the move.
 */
function withColumnsOf(board: Board, carried: Written[]): Board {
  const cards = new Map(
    board.columns.flatMap((c) => c.cards).map((k) => [k.path, k]),
  );
  const missing = new Set(
    carried.flatMap((w) =>
      w.column !== null &&
      !board.columns.some((c) => c.value === w.column) &&
      (cards.get(w.path)?.schema?.states.includes(w.column) ?? false)
        ? [w.column]
        : [],
    ),
  );
  if (missing.size === 0) return board;
  const last = board.columns.findIndex(
    (c) => c.value !== null && c.value === board.closed,
  );
  const at = last < 0 ? board.columns.length : last;
  return {
    ...board,
    columns: [
      ...board.columns.slice(0, at),
      ...[...missing].map((value) => ({
        value,
        count: 0,
        cards: [],
        unlisted: true,
        color: null,
        description: null,
        limit: null,
      })),
      ...board.columns.slice(at),
    ],
  };
}

/** A card's place as Undo checks it: `<rank>~<column>`. */
const placeOf = (k: { rank: string | null; column: string | null }): string =>
  `${rankNumber(k.rank) ?? ""}~${k.column ?? ""}`;

/** A move made a card first of every open one: what to say, and what Undo puts back. */
export interface NowFirst {
  text: string;
  column: string | null;
  rank: string | null;
  /** Where the move left it, `<rank>~<column>`: Undo stands only while it's still there. */
  was: string;
}

/** What the picker lists: every project, nested, with its open issues as the board read counts them. */
export type Pick = {
  path: string;
  name: string;
  depth: number;
  line: string | null;
  open: number | null;
};

export function picks(
  projects: RecordProject[],
  board: Board | null,
  rootName: string,
): Pick[] {
  const closed = board?.closed ?? null;
  const open = new Map<string, number>();
  for (const c of board?.columns ?? []) {
    if (c.value !== null && c.value === closed) continue;
    for (const k of c.cards)
      open.set(k.project, (open.get(k.project) ?? 0) + 1);
  }
  // A project's count rolls up the projects below it, as its board does.
  const under = (p: string) =>
    [...open].reduce(
      (n, [q, k]) => (p === "" || q === p || q.startsWith(`${p}/`) ? n + k : n),
      0,
    );
  const counted = board !== null && board.project === "";
  const sorted = [...projects].sort((a, b) =>
    a.path === ""
      ? -1
      : b.path === ""
        ? 1
        : a.path < b.path
          ? -1
          : a.path > b.path
            ? 1
            : 0,
  );
  const paths = new Set(sorted.map((p) => p.path));
  const depthOf = (p: RecordProject): number => {
    let d = 0;
    let at = p.parent;
    while (at !== null && at !== "" && paths.has(at)) {
      d++;
      at = sorted.find((q) => q.path === at)?.parent ?? null;
    }
    return p.path === "" ? 0 : d;
  };
  return sorted.map((p) => ({
    path: p.path,
    name:
      p.path === ""
        ? rootName
        : (p.title ??
          (p.name !== "" ? p.name : (p.path.split("/").at(-1) ?? p.path))),
    depth: depthOf(p),
    line: p.branch?.status_line ?? p.status_line,
    open: counted ? under(p.path) : null,
  }));
}

/** A column form refused, shown again with what was typed: Add, Rename, and the column menu's Edit details, Set limit and Delete. */
export type ColumnForm = {
  op: "add" | "rename" | "details" | "limit" | "delete";
  from: string;
  value: string;
  error: string;
  color?: string;
  description?: string;
  limit?: string;
};
type StartForm = {
  name: string;
  parent: string;
  error: string | null;
  taken: string | null;
};

export type BoardPage = {
  name: string;
  /** The repository's id, for the page's islands (the order's line, what agents spent). */
  repoId: number;
  project: string;
  projectName: string;
  repo: FoundRepo["detail"];
  /** The repository's open pulls, for its Pull requests tab. */
  openPulls: FoundRepo["openPulls"];
  base: string;
  me: string | undefined;
  arrangement: Arrangement;
  /** The board as drawn: recent moves in place, then filtered. Null: no board here (see `unset`). */
  board: Shown | null;
  /** Every card read, before filters: what the filter menus offer. */
  all: Card[];
  unset: { noProject: boolean } | null;
  about: Readme | null;
  description: Board["description"] | null;
  projects: Pick[];
  projectsMore: boolean;
  /** The current project's status line. */
  line: string | null;
  canSteer: boolean;
  /** The viewer can push here: the board offers to file an issue in a column. */
  canFile: boolean;
  canColumns: boolean;
  canStart: boolean;
  /** Where steering forms post (this view, with recent moves carried). */
  action: string;
  /** Just moved: its path, what was said, and where it went. */
  moved:
    | { path: string; said: string; first: NowFirst | undefined }
    | undefined;
  /** Why the last move wasn't made: a fault (danger) or someone else's change first (attention). */
  error: { text: string; kind: "danger" | "attention" } | undefined;
  columnForm: ColumnForm | undefined;
  added: string | null;
  renamed: { from: string; to: string; n: number } | null;
  /** A column's details just written: its color and description, or its limit (null: removed). */
  edited: { value: string; limit?: number | null } | null;
  deleted: string | null;
  start: StartForm | undefined;
  started: { path: string; as: string } | null;
  /** Dates just written (`moved=<path>&ds=&dd=`), ahead of the index. */
  dated: { path: string; start: string | null; due: string | null } | undefined;
  today: string;
  /** This page with another arrangement (filters kept unless replaced). */
  href: (
    change: Partial<Omit<Arrangement, "filters">> & { filters?: Edit },
  ) => string;
  /** Another project's board: it opens on its own first view. */
  scopeHref: (project: string) => string;
  /** Saved views: the tabs, the current one, what the URL changed, and where they're written. */
  views: ViewsState;
  /** The filter form's other keys: the view and its overrides but the query. */
  keep: [string, string][];
};

export type ViewsState = {
  list: SavedView[];
  /** No views.yaml anywhere: one built-in view, the board. */
  builtIn: boolean;
  current: SavedView;
  index: number;
  /** The settings the URL changed from the view's: the tab's dot. */
  changed: Change[];
  /** The file the tabs came from (the project's own, or a project's above it); null: none yet. */
  from: string | null;
  /** The file Save writes: this project's own. */
  path: string;
  warnings: string[];
  /** The URL named a view that isn't here. */
  missing: string | null;
  /** May the viewer write the file? Readers change and share the URL; they don't save. */
  canSave: boolean;
  /** A view's own address (its tab). */
  href: (v: SavedView) => string;
  /** The current view's saved settings, for Save's conflict check. */
  was: string;
  /** What the last write said, from its redirect. */
  said: string | null;
  /** A refused write: what happened to it (its title, "Not saved."), then why, in words. */
  error:
    | { title: string; text: string; kind: "danger" | "attention" }
    | undefined;
  /** The New view and Rename forms' values after a refusal. */
  form: { op: string; name: string } | undefined;
};

/** Read the page (and handle its posts) for the project at `project` ("" for every project). */
export async function boardPage(
  Astro: AstroGlobal,
  project: string,
): Promise<BoardPage | Response> {
  const name = repoParam(Astro.params);
  const me = Astro.locals.me?.name;
  // The board's own filter is the view's query, applied here (views-ux): no ?due= to the read.
  const found = await repoPage(Astro, name);
  if (found instanceof Response) return found;
  const repo = found.detail;
  const s = Astro.locals.services;
  const code = await s.code();
  const repoId = found.repoId;
  // The repository (2); the board, the first page of projects and the saved views (1 each); the
  // people the projects name (1); with no board here, the record, to say whether the path is a
  // project (1); the issue folder's README (1, below). At most 8. A move adds a blob per card it
  // writes and the commit; a view write is one call.
  const data = await load(Astro, async () => {
    const [board, listed, views] = await Promise.all([
      onRepo(s, "repo board", (a) =>
        RecordClient.readBoard(a, repoId, { project }),
      ).catch((e: unknown) => {
        if (e instanceof HttpError && e.status === 404) return null;
        throw e;
      }),
      onRepo(s, "repo projects", (a) =>
        RecordClient.listProjects(a, repoId, "", null),
      ),
      onRepo(s, "repo views", (a) =>
        RecordClient.readViews(a, repoId, project),
      ),
    ]);
    const read = board === null ? null : boardOf(board);
    const [{ who, named }, summary] = await Promise.all([
      peopleAndNames(
        s,
        projectPeople(listed),
        read === null ? [] : assigneesOf(read),
        name.split("/")[0] ?? "",
      ),
      read === null
        ? onRepo(s, "repo record", (a) =>
            RecordClient.readRecord(a, repoId, project),
          ).catch((e: unknown) => {
            if (e instanceof HttpError && e.status === 404) return null;
            throw e;
          })
        : Promise.resolve(null),
    ]);
    return {
      read,
      named,
      listed: {
        projects: listed.projects.map((p) => projectOf(p, who)),
        next: listed.next,
      },
      summary,
      views,
    };
  });
  if (data instanceof Response) return data;
  const { read, named, listed, summary, views: viewsRead } = data;
  // Saved views: this project's views.yaml, else the nearest above it, as the repo reads them
  // (Record.Views): the page no longer reads the file itself.
  const viewsFile = {
    views: [...viewsRead.views],
    warnings: [...viewsRead.warnings],
  };
  const {
    view: cur,
    index: curIndex,
    missing,
  } = currentView(viewsFile.views, Astro.url.searchParams);
  const savedArrangement = arrangementOf(savedParams(cur), me);
  const arrangement = arrangementOf(
    mergedParams(cur, Astro.url.searchParams),
    me,
  );
  // No board: a path that isn't a project is a 404; otherwise the record says which it is.
  if (
    read === null &&
    (summary === null || (project !== "" && summary.project === null))
  )
    return Astro.rewrite("/404");
  const noProject =
    summary !== null &&
    summary.project === null &&
    summary.projects.length === 0;

  const base = shortRef(repo.defaultBranch ?? "main");
  const here = boardPath(name, project);
  const withQuery = (q: [string, string][]) => {
    const s = new URLSearchParams(q).toString();
    return s !== "" ? `${here}?${s}` : here;
  };
  // Where the roadmap's window opens (`at`) is never part of a view, so it rides beside it.
  const atOf = (a: Arrangement): [string, string][] =>
    a.view === "roadmap" && a.at !== undefined ? [["at", a.at]] : [];
  const viewHref = (next: Arrangement) =>
    withQuery([
      ...viewQuery(cur, curIndex === 0, savedArrangement, next),
      ...atOf(next),
    ]);
  const href: BoardPage["href"] = (change) => {
    const { filters: e, ...rest } = change;
    const next: Arrangement = {
      ...arrangement,
      ...rest,
      filters: {
        q:
          e !== undefined
            ? queryEdited(arrangement.filters.q, e)
            : arrangement.filters.q,
      },
    };
    return viewHref(next);
  };
  // Another project has views of its own (or its parent's), so it opens on its first.
  const scopeHref = (p: string) => boardPath(name, p);
  const back = (q: [string, string][]) =>
    withQuery([
      ...viewQuery(cur, curIndex === 0, savedArrangement, arrangement),
      ...atOf(arrangement),
      ...q,
    ]);

  // When the newest carried move was made (`wt`, in seconds): the index reads a commit within a few
  // seconds, and after half a minute someone else's move of the same card may be the newer one.
  const wt = Number(Astro.url.searchParams.get("wt") ?? "0");
  const fresh = Math.abs(Date.now() / 1000 - wt) < 30;
  const carriedIn = writtenOf(Astro.url.searchParams);
  const whole = read !== null ? withColumnsOf(read, carriedIn) : null;
  const written: Written[] =
    whole !== null ? unread(whole, carriedIn, fresh) : [];
  const drawn = whole !== null ? withWritten(whole, written) : null;
  const carried = (ws: Written[], at: number): [string, string][] =>
    ws.length > 0 ? [...writtenParams(ws), ["wt", String(Math.floor(at))]] : [];
  const carry = (now: Written[]) =>
    carried(
      [...written.filter((w) => !now.some((n) => n.path === w.path)), ...now],
      now.length > 0 ? Date.now() / 1000 : wt,
    );
  // Where a card stands is triage's to say, as on any issue: githost commits it for one who can't push.
  const canSteer =
    me !== undefined && read !== null && viewerCan(repo, "issues:triage");
  const canColumns = canSteer && read.columns_editable;
  const canStart =
    viewerCan(repo, "contents:write") && repo.defaultBranch !== null;

  let error: BoardPage["error"];
  let viewError: ViewsState["error"];
  let viewForm: ViewsState["form"];
  const canSave =
    me !== undefined &&
    viewerCan(repo, "contents:write") &&
    repo.defaultBranch !== null;
  const slugHref = (slug: string, first: boolean) =>
    first ? here : `${here}?${new URLSearchParams({ view: slug })}`;

  /**
   * A write from the view menu: one commit to this project's views.yaml, as the viewer. It applies
   * the one change to the file this request read (a save only if that view is as the page read
   * it), and commits with that blob as `base`, so a write racing another is 409 and says so.
   */
  async function writeView(
    op: string,
    form: (k: string) => string,
  ): Promise<
    Response | { error: ViewsState["error"]; form: ViewsState["form"] }
  > {
    // The flash leads with what happened to the write ("Not saved."), then why.
    const NOT: Record<string, string> = {
      "view-save": "Not saved.",
      "view-add": "Not added.",
      "view-rename": "Not renamed.",
      "view-move": "Not moved.",
      "view-delete": "Not deleted.",
    };
    const title = NOT[op] ?? "Views unchanged.";
    const said = (
      text: string,
      kind: "danger" | "attention" = "danger",
      f?: ViewsState["form"],
    ) => ({ error: { title, text, kind }, form: f });
    const keepYours =
      "Your version is still here: Save again to replace theirs, or Discard to see theirs.";
    if (!canSave)
      return said(
        "You can't change this project's views. You can still change the view here and share its link.",
      );
    const target = form("name");
    let change: ViewOp;
    switch (op) {
      case "view-save": {
        let was: Omit<SavedView, "slug" | "name">;
        try {
          was = JSON.parse(form("was")) as Omit<SavedView, "slug" | "name">;
        } catch {
          return said(
            "That save didn't say which version of the view it changed. Save again.",
          );
        }
        change = {
          op: "save",
          name: target,
          was,
          view: settingsToSave(cur, arrangement),
        };
        break;
      }
      case "view-add": {
        const blank = form("from") === "blank";
        const base: SavedView = blank
          ? { name: "", slug: "", layout: "board", query: "" }
          : { ...cur, ...settingsToSave(cur, arrangement) };
        change = {
          op: "add",
          view: { ...settingsOf(base), name: form("to") },
          after: cur.name,
        };
        break;
      }
      case "view-rename":
        change = { op: "rename", name: target, to: form("to") };
        break;
      case "view-move":
        change = { op: "move", name: target, by: form("by") === "-1" ? -1 : 1 };
        break;
      case "view-delete":
        change = { op: "delete", name: target };
        break;
      default:
        return said("That isn't something the view menu does.");
    }
    const formBack =
      op === "view-add" || op === "view-rename"
        ? { op, name: form("to") }
        : undefined;
    // What the person asked for, for the flash's words, whatever the repo is sent.
    const asked = change;
    // No views.yaml anywhere: the tab is the page's built-in view, which no file holds, so the repo
    // can't save or rename it. Either starts the file with that one view, saved (as old main did).
    if (viewsRead.source === null && change.op === "save")
      change = {
        op: "add",
        view: { ...change.view, name: cur.name },
        after: null,
      };
    else if (viewsRead.source === null && change.op === "rename")
      change = {
        op: "add",
        view: { ...settingsOf(cur), name: change.to },
        after: null,
      };
    // One call: the repo applies the change to the views.yaml it reads (a project's first file
    // starts from the views it inherits), commits against that blob, and refuses a save of a view
    // changed since `was` (409) or a change the file can't take (422), saying why.
    let w: { slug: string };
    try {
      w = await onRepo(s, "repo views", (a) =>
        RecordClient.changeViews(a, repoId, project, change),
      );
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      if (e.status !== 409) return said(e.message, "danger", formBack);
      // The repo's 409 says why: the view changed since it was opened (yours is still here), or
      // it's gone or the file changed shape (its own words); else the commit raced another.
      return said(
        e.message.endsWith("since you opened it.")
          ? `Someone else changed ${target} after you opened it. ${keepYours}`
          : e.message.includes("since you looked")
            ? e.message
            : op === "view-save"
              ? `Someone else changed the views as you saved. ${keepYours}`
              : "Someone else changed the views at the same moment. Here they are as they stand now.",
        "attention",
        formBack,
      );
    }
    // The commit's message, as the repo writes it (record-views-file), for the page's flash.
    const message =
      asked.op === "save"
        ? `Save view: ${asked.name}`
        : asked.op === "add"
          ? `Add view: ${asked.view.name}`
          : asked.op === "rename"
            ? `Rename view: ${asked.name} to ${asked.to}`
            : asked.op === "move"
              ? `Move view ${asked.by < 0 ? "left" : "right"}: ${asked.name}`
              : `Delete view: ${asked.name}`;
    const to = slugHref(
      w.slug,
      viewsFile.views[0]?.slug === w.slug &&
        change.op !== "move" &&
        change.op !== "delete",
    );
    return Astro.redirect(
      `${to}${to.includes("?") ? "&" : "?"}${new URLSearchParams({ vsaid: message })}`,
      303,
    );
  }
  let columnForm: ColumnForm | undefined;
  let start: StartForm | undefined;
  // A column write commits over the schema the repo reads at the time, not the one this page drew,
  // so a 409 is never this person's own earlier edit standing in the way. The repo refuses while its
  // record is still indexing the branch's tip, most often the commit this person made a moment ago:
  // that's the host catching up, so the write waits for it, a fixed few times, and goes through.
  // Any other 409 is the branch moving between the repo's read and its commit: someone else's push.
  const columnWrite = async <T>(
    label: string,
    write: (a: Parameters<Parameters<typeof onRepo>[2]>[0]) => Promise<T>,
  ): Promise<T> => {
    for (const wait of CATCH_UP_WAITS) {
      try {
        return await onRepo(s, label, write);
      } catch (e) {
        if (!catchingUp(e)) throw e;
        await new Promise((done) => setTimeout(done, wait));
      }
    }
    return onRepo(s, label, write);
  };
  const columnSaid = (e: ApiError | HttpError): string => {
    if (catchingUp(e))
      return "The board is still catching up with the latest commit. Try again in a moment.";
    if (e.status === 409)
      return "Someone changed the schema just now. Try again.";
    const m = e.message.replace(/^value must/, "A column's name must");
    return `${m.charAt(0).toUpperCase()}${m.slice(1)}${/[.!?]$/.test(m) ? "" : "."}`;
  };

  if (Astro.request.method === "POST") {
    const form = await Astro.request.formData().catch(() => null);
    if (form === null)
      return new Response(
        "Send the board's Move form: application/x-www-form-urlencoded or multipart/form-data.\n",
        {
          status: 400,
          headers: { "content-type": "text/plain; charset=utf-8" },
        },
      );
    const text = (k: string) => {
      const v = form.get(k);
      return typeof v === "string" ? v : "";
    };
    const op = text("op");
    if (op.startsWith("view-")) {
      const outcome = await writeView(op, text);
      if (outcome instanceof Response) return outcome;
      viewError = outcome.error;
      viewForm = outcome.form;
    } else if (op === "start") {
      const values = {
        name: text("name").trim(),
        parent: text("parent").trim(),
      };
      if (values.name === "")
        start = { ...values, error: "Give the project a name.", taken: null };
      else {
        try {
          const made = await onRepo(s, "repo new project", (a) =>
            RecordClient.createProject(a, repoId, {
              name: values.name,
              parent: values.parent,
            }),
          );
          // A default branch that takes only pull requests: the project's pull request, opened.
          if (made.pull !== null)
            return Astro.redirect(
              `${pullPath(name, made.pull)}?${new URLSearchParams({ proposed: `${repo.defaultBranch !== null ? shortRef(repo.defaultBranch) : "The default branch"} takes changes by pull request, so ${values.name} starts here. Merge it to start the project.` })}`,
              303,
            );
          return Astro.redirect(
            `${here}?${new URLSearchParams({ made: made.path, as: values.name })}`,
            303,
          );
        } catch (e) {
          const held =
            (e instanceof ApiError || e instanceof HttpError) &&
            e.status === 409
              ? /already holds a status file \(([^()]+)\)$/.exec(e.message)?.[1]
              : undefined;
          start = { ...values, error: failure(e), taken: held ?? null };
        }
      }
    } else if (op === "add" || op === "rename") {
      const value = text("value").trim();
      const from = text("from");
      let said: string;
      if (read === null || !canColumns)
        said = "You can't change this board's columns.";
      else {
        try {
          const done =
            op === "add"
              ? await columnWrite("repo add column", (a) =>
                  RecordClient.addBoardColumn(a, repoId, project, {
                    value,
                    before: null,
                  }),
                )
              : await columnWrite("repo rename column", (a) =>
                  RecordClient.renameBoardColumn(a, repoId, project, {
                    from,
                    to: value,
                  }),
                );
          return Astro.redirect(
            back(
              op === "add"
                ? [["added", value]]
                : [
                    ["renamed", from],
                    ["to", value],
                    ["n", String(done.moved)],
                  ],
            ),
            303,
          );
        } catch (e) {
          if (!(e instanceof ApiError) && !(e instanceof HttpError)) throw e;
          said = columnSaid(e);
        }
      }
      columnForm = { op, from, value, error: said };
    } else if (op === "details" || op === "limit" || op === "delete") {
      const from = text("from");
      const value = text("value").trim();
      const color = text("color");
      const description = text("description").trim();
      const limitText = text("limit").trim();
      const limit = limitText === "" ? null : Number(limitText);
      let said: string;
      if (read === null || !canColumns)
        said = "You can't change this board's columns.";
      else if (
        op === "limit" &&
        limit !== null &&
        !(Number.isInteger(limit) && limit >= 1 && limit <= 10000)
      )
        said = "A limit is a whole number from 1 to 10000, or empty for none.";
      else if (op === "details" && value === "")
        said = "Give the column a name.";
      else {
        try {
          if (op === "delete") {
            await columnWrite("repo delete column", (a) =>
              RecordClient.deleteBoardColumn(a, repoId, project, from),
            );
            return Astro.redirect(back([["deleted", from]]), 303);
          }
          if (op === "limit") {
            await columnWrite("repo column limit", (a) =>
              RecordClient.editBoardColumn(a, repoId, project, { from, limit }),
            );
            return Astro.redirect(
              back([
                ["edited", from],
                ["limit", limit === null ? "none" : String(limit)],
              ]),
              303,
            );
          }
          const hue: ColumnColor | null =
            COLUMN_COLORS.find((k) => k === color) ?? null;
          const done = await columnWrite("repo edit column", (a) =>
            RecordClient.editBoardColumn(a, repoId, project, {
              from,
              ...(value !== from ? { to: value } : {}),
              color: hue,
              description: description === "" ? null : description,
            }),
          );
          return Astro.redirect(
            back(
              value !== from
                ? [
                    ["renamed", from],
                    ["to", value],
                    ["n", String(done.moved)],
                  ]
                : [["edited", from]],
            ),
            303,
          );
        } catch (e) {
          if (!(e instanceof ApiError) && !(e instanceof HttpError)) throw e;
          said = columnSaid(e);
        }
      }
      columnForm = {
        op,
        from,
        value: op === "details" ? value : from,
        error: said,
        color,
        description,
        limit: limitText,
      };
    } else if (op === "dates") {
      const outcome = await dates(text);
      if (outcome instanceof Response) return outcome;
      error = outcome;
    } else {
      const outcome = await steer({ form: text, drawn, read, canSteer });
      if (outcome instanceof Response) return outcome;
      error = outcome;
    }
  }

  /**
   * New dates for an issue: `start` and `due` (either may be empty, which removes it; `clear`
   * removes both), one commit to its front matter on its branch, conflict-checked against the
   * blob read now.
   */
  async function dates(
    form: (k: string) => string,
  ): Promise<Response | BoardPage["error"]> {
    const path = form("path");
    const card = drawn?.columns
      .flatMap((c) => c.cards)
      .find((k) => k.path === path);
    if (read === null || drawn === null || !canSteer)
      return { text: "You can't change dates on this board.", kind: "danger" };
    if (card === undefined)
      return {
        text: "That issue isn't on this board now. Here it is as it stands.",
        kind: "attention",
      };
    const clear = form("clear") === "1";
    let start = clear ? "" : form("start").trim();
    let due = clear ? "" : form("due").trim();
    if ((start !== "" && !isDate(start)) || (due !== "" && !isDate(due)))
      return { text: "Dates are written YYYY-MM-DD.", kind: "danger" };
    if (start !== "" && due !== "" && due < start) [start, due] = [due, start];
    const said =
      start === "" && due === ""
        ? "Dates cleared"
        : `Dates: ${start !== "" && due !== "" ? `${start} to ${due}` : start !== "" ? `from ${start}` : `due ${due}`}`;
    try {
      await onRepo(s, "repo record move", (a) =>
        RecordClient.moveCards(a, repoId, {
          said,
          cards: [
            {
              path,
              start: start !== "" ? start : null,
              due: due !== "" ? due : null,
            },
          ],
        }),
      );
      return Astro.redirect(
        back([
          ["moved", path],
          ["said", said],
          ["ds", start],
          ["dd", due],
          ...carry([]),
        ]),
        303,
      );
    } catch (e) {
      if (!(e instanceof ApiError) && !(e instanceof HttpError)) throw e;
      return e.status === 409
        ? {
            text: `Someone changed “${card.title}” since you looked, so its dates are as they stand. Here they are.`,
            kind: "attention",
          }
        : { text: e.message, kind: "danger" };
    }
  }

  /** A move: the Move menu's, a reassignment, or a drop. Redirects when committed; else says why. */
  async function steer(m: {
    form: (k: string) => string;
    drawn: Board | null;
    read: Board | null;
    canSteer: boolean;
  }): Promise<Response | BoardPage["error"]> {
    const { form, drawn, read } = m;
    const path = form("path");
    const to = form("to");
    const column = form("column");
    const who = form("assignee");
    const into = form("into");
    const dropped = into !== "" || form("drop") === "1";
    const card = drawn?.columns
      .flatMap((c) => c.cards)
      .find((k) => k.path === path);
    if (read === null || drawn === null || !m.canSteer)
      return { text: "You can't reorder this board.", kind: "danger" };
    if (card === undefined)
      return {
        text: "That card isn't on this board any more, so it wasn't moved. Here's the board as it stands.",
        kind: "attention",
      };
    if (card.held !== null)
      return {
        text: `“${card.title}” can't be moved. ${card.held}`,
        kind: "danger",
      };
    const conflict = {
      text: `Someone changed “${card.title}” since the board loaded, so it stayed where it was. Here's the board as it stands.`,
      kind: "attention" as const,
    };
    if (who !== "") {
      const next = reassigned(
        card.assignees,
        form("from") !== "" ? form("from") : null,
        who,
        assigneeNames(
          drawn.columns.flatMap((c) => c.cards.flatMap((k) => k.assignees)),
        ),
      );
      if (next === undefined)
        return {
          text: `“${card.title}” is already ${who}'s.`,
          kind: "attention",
        };
      try {
        await onRepo(s, "repo record move", (a) =>
          RecordClient.moveCards(a, repoId, {
            said: `Reassigned to ${who}`,
            cards: [{ path, assignees: next }],
          }),
        );
        return Astro.redirect(
          back([
            ["moved", path],
            ["said", `Reassigned to ${who}`],
            ...next.map((a): [string, string] => ["now", a]),
            ...carry([]),
          ]),
          303,
        );
      } catch (e) {
        if (!(e instanceof ApiError) && !(e instanceof HttpError)) throw e;
        return e.status === 409
          ? conflict
          : { text: e.message, kind: "danger" };
      }
    }
    let placed: Placed | undefined;
    const target = into === ":none" ? null : into;
    if (form("undo") === "1") {
      // Only while it's where the move left it: a later move, anyone's, isn't undone with it.
      if (form("was") !== placeOf(card))
        return {
          text: `“${card.title}” moved again since, so it stayed where it is.`,
          kind: "attention",
        };
      const states = card.schema?.states ?? read.states;
      if (column !== ":none" && !states.includes(column))
        return {
          text: `“${card.title}” has no state ${column}.`,
          kind: "danger",
        };
      const rank = form("rank").split(/[\r\n]/)[0] ?? "";
      placed = {
        column: column === ":none" ? null : column,
        rank: rank !== "" ? rank : null,
        renumber: [],
        after: null,
        said: "Moved back",
      };
    } else if (dropped && !(form("keep") === "1" && target !== null)) {
      const after = form("after") !== "" ? form("after") : null;
      const r = placeAt(drawn, path, target, after);
      if ("refused" in r) {
        if (r.refused === "same") return Astro.redirect(back(carry([])), 303);
        const afterTitle = drawn.columns
          .flatMap((c) => c.cards)
          .find((k) => k.path === after)?.title;
        return r.refused === "after"
          ? {
              text: `“${afterTitle ?? after}” moved since you looked, so “${card.title}” stayed put. Drop it again.`,
              kind: "attention",
            }
          : r.refused === "room"
            ? {
                text: `There's no room for “${card.title}” there. Change a neighbor's rank: by hand.`,
                kind: "danger",
              }
            : {
                text: `That column isn't on this board now, so “${card.title}” stayed put.`,
                kind: "attention",
              };
      }
      if (
        r.column !== card.column &&
        r.column !== null &&
        !(card.schema?.states ?? read.states).includes(r.column)
      )
        return {
          text: `“${card.title}” has no state ${titleOf(r.column)}.`,
          kind: "danger",
        };
      placed = r;
    } else {
      const move: Move | undefined =
        dropped && target !== null
          ? // Dropped on a column, not at a place in it: as the menu's "Move to".
            { column: target }
          : column !== ""
            ? { column }
            : to === "top" || to === "up" || to === "down" || to === "bottom"
              ? { to }
              : undefined;
      if (move === undefined)
        return {
          text: `“${card.title}” wasn't moved: the form didn't say where to.`,
          kind: "attention",
        };
      if (
        "column" in move &&
        !(card.schema?.states ?? read.states).includes(move.column)
      )
        return {
          text: `“${card.title}” has no state ${move.column}.`,
          kind: "danger",
        };
      placed = place(drawn, path, move);
      if (placed === undefined)
        return {
          text: `“${card.title}” can't go there from where it is now.`,
          kind: "attention",
        };
    }
    const cards = drawn.columns.flatMap((c) => c.cards);
    const moving = placed.column !== card.column;
    const moves = [
      {
        path,
        ...(placed.rank !== card.rank ? { rank: placed.rank } : {}),
        ...(moving ? { column: placed.column } : {}),
      },
      ...placed.renumber.map((r) => ({ path: r.path, rank: r.rank })),
    ];
    if (
      !placed.renumber.every(
        (r) => cards.find((k) => k.path === r.path)?.branch === card.branch,
      )
    )
      return {
        text: `There's no room for “${card.title}” there without renumbering cards on another branch. Change their rank: by hand.`,
        kind: "danger",
      };
    const now = [
      { path, column: placed.column, rank: placed.rank },
      ...placed.renumber.map((r) => ({
        path: r.path,
        column: cards.find((k) => k.path === r.path)?.column ?? null,
        rank: r.rank,
      })),
    ];
    const becomesFirst = (b: Board, before: Written[]) =>
      firstOf(withWritten(b, before))?.path !== path &&
      firstOf(withWritten(b, [...before, ...now]))?.path === path;
    let first: "here" | "all" | null = null;
    if (placed.said !== "Moved back" && becomesFirst(drawn, [])) {
      first = "here";
      // First in a project may be first in the whole repository too: one more read, then only.
      if (project !== "") {
        const all = await onRepo(s, "repo board", (a) =>
          RecordClient.readBoard(a, repoId, { project: "" }),
        ).catch((e: unknown) => {
          if (e instanceof HttpError && e.status === 404) return null;
          throw e;
        });
        const wide = all !== null ? boardOf(all) : null;
        if (wide !== null && becomesFirst(wide, written)) first = "all";
      }
    }
    try {
      await onRepo(s, "repo record move", (a) =>
        RecordClient.moveCards(a, repoId, { said: placed.said, cards: moves }),
      );
      const undo: [string, string][] =
        first !== null
          ? [
              ["first", first],
              ["uc", card.column ?? ""],
              ["ur", card.rank ?? ""],
            ]
          : [];
      return Astro.redirect(
        back([["moved", path], ["said", placed.said], ...undo, ...carry(now)]),
        303,
      );
    } catch (e) {
      if (!(e instanceof ApiError) && !(e instanceof HttpError)) throw e;
      return e.status === 409 ? conflict : { text: e.message, kind: "danger" };
    }
  }

  const params = Astro.url.searchParams;
  const colName = (v: string | null) =>
    v !== null && /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/.test(v) ? v : null;
  const added = colName(params.get("added"));
  const editedName = colName(params.get("edited"));
  const limitRaw = params.get("limit");
  const edited =
    editedName === null
      ? null
      : limitRaw === null
        ? { value: editedName }
        : {
            value: editedName,
            limit:
              limitRaw === "none"
                ? null
                : /^\d{1,5}$/.test(limitRaw)
                  ? Number(limitRaw)
                  : null,
          };
  const rFrom = colName(params.get("renamed"));
  const rTo = colName(params.get("to"));
  const movedPath = params.get("moved") ?? undefined;
  const saidRaw = params.get("said") ?? "";
  const said =
    /^(Moved (up|down|back|to [^<>]{1,80})|Reassigned to [\w.@-]{1,60}|Dates cleared|Dates: (\d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}|from \d{4}-\d{2}-\d{2}|due \d{4}-\d{2}-\d{2}))$/.test(
      saidRaw,
    )
      ? saidRaw
      : "";
  // Who a just-reassigned card is now with, until the index has read it (`now`, not the assignee filter).
  const assigned = params
    .getAll("now")
    .filter((a) => /^@?[\w.-]{1,60}$/.test(a));
  const movedCard =
    movedPath !== undefined
      ? drawn?.columns.flatMap((c) => c.cards).find((k) => k.path === movedPath)
      : undefined;
  const asRead =
    drawn !== null &&
    movedCard !== undefined &&
    error === undefined &&
    said.startsWith("Reassigned") &&
    assigned.length > 0
      ? withAssignees(drawn, movedCard.path, assigned)
      : drawn;
  // One name for each account the cards name (`builder-7` and `ines/builder-7` are one lane, one
  // entry in Assignee, and `assignee:` takes either), as old main's board drew them.
  const names = assigneeNames(
    asRead?.columns.flatMap((c) => c.cards.flatMap((k) => k.assignees)) ?? [],
  );
  const board = asRead === null ? null : namedAssignees(asRead, names, named);
  const rootName = name.split("/").pop() ?? name;
  const projectName =
    project !== "" ? (project.split("/").at(-1) ?? project) : rootName;
  const description = board?.description ?? null;
  const about: Readme | null =
    description !== null
      ? await code
          .readme(name, {
            ref:
              description.branch !== null ? shortRef(description.branch) : base,
            path: description.path,
          })
          .catch((): Readme | null => null)
      : null;
  const firstRaw = params.get("first");
  const nowFirst: NowFirst | undefined =
    (firstRaw === "here" || firstRaw === "all") &&
    drawn !== null &&
    movedCard !== undefined &&
    firstOf(drawn)?.path === movedCard.path
      ? {
          text:
            project === ""
              ? "Now first on the board"
              : `Now first in ${projectName}${firstRaw === "all" ? ` and in all of ${rootName}` : ""}`,
          column: params.get("uc") !== "" ? params.get("uc") : null,
          rank: params.get("ur") !== "" ? params.get("ur") : null,
          was: placeOf(movedCard),
        }
      : undefined;
  const list = listed.projects;
  const current = list.find((p) => p.path === project);
  const made = params.get("made");

  return {
    name,
    repoId,
    project,
    projectName:
      current !== undefined && current.name !== "" && project !== ""
        ? current.name
        : projectName,
    repo,
    openPulls: found.openPulls,
    base,
    me,
    arrangement,
    board:
      board !== null
        ? filtered(
            board,
            arrangement.filters,
            { me, today: new Date().toISOString().slice(0, 10) },
            names,
          )
        : null,
    all: board?.columns.flatMap((c) => c.cards) ?? [],
    unset: board === null ? { noProject } : null,
    about,
    description,
    projects: picks(
      list,
      read !== null && project === "" ? read : null,
      rootName,
    ),
    projectsMore: listed.next !== null,
    line: current?.branch?.status_line ?? current?.status_line ?? null,
    canSteer,
    canFile: canStart,
    canColumns,
    canStart,
    action: back(carried(written, wt)),
    moved:
      movedCard !== undefined && error === undefined && said !== ""
        ? { path: movedCard.path, said, first: nowFirst }
        : undefined,
    error,
    columnForm,
    added,
    renamed:
      rFrom !== null && rTo !== null
        ? { from: rFrom, to: rTo, n: Number(params.get("n") ?? "0") }
        : null,
    edited,
    deleted: colName(params.get("deleted")),
    start,
    started: made !== null ? { path: made, as: params.get("as") ?? "" } : null,
    dated:
      movedCard !== undefined && said.startsWith("Dates") && error === undefined
        ? {
            path: movedCard.path,
            start: isDate(params.get("ds")) ? params.get("ds") : null,
            due: isDate(params.get("dd")) ? params.get("dd") : null,
          }
        : undefined,
    today: new Date().toISOString().slice(0, 10),
    href,
    scopeHref,
    keep: viewQuery(cur, curIndex === 0, savedArrangement, arrangement).filter(
      ([k]) => k !== "q",
    ),
    views: {
      list: viewsFile.views.length > 0 ? viewsFile.views : [cur],
      builtIn: viewsFile.views.length === 0,
      current: cur,
      index: curIndex,
      changed: changes(savedArrangement, arrangement),
      from: viewsRead.source,
      path: viewsRead.own,
      warnings: viewsFile.warnings,
      missing,
      canSave,
      href: (v) =>
        slugHref(v.slug, (viewsFile.views[0] ?? cur).slug === v.slug),
      was: JSON.stringify(settingsOf(cur)),
      said: viewSaid(params.get("vsaid")),
      error: viewError,
      form: viewForm,
    },
  };
}
