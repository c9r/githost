/**
 * The Projects page: a project's issues as a board or a list, at every scope (/projects for every
 * project, /projects/<path> for one), read once and drawn many ways (projects/design/projects-ux/
 * DIRECTION.md on the program repository). Everything a view changes (board or list, swimlanes,
 * grouping, sorting, filters) is in its URL and is drawn from the one board read, so none of it costs
 * a subrequest. The page reads the repository, the board, and the projects for the picker.
 *
 * Steering posts back here: the Move menu (`to` or `column`), a drop (`into` and `after`, from a
 * drag or the keyboard's Space), Add and Rename column, and Start a project. Each move reads the
 * board afresh and commits one file (or a few renumbered neighbors) as the person, on the card's
 * branch. A drop depends on its card and on the neighbor it was dropped after, and nothing else:
 * when either changed since the page was drawn, nothing is written and the page says so, as an
 * expected outcome (attention), with the board as it stands.
 */
import type { AstroGlobal } from "astro";
import { ApiError, type Readme } from "./api";
import {
  place,
  placeAt,
  reassigned,
  titleOf,
  unread,
  withAssignees,
  withWritten,
  writtenOf,
  writtenParams,
  type Move,
  type Placed,
  type Written,
} from "./board-order";
import { viewerCan } from "./can";
import { failure } from "./collab-forms";
import { withKeys } from "../../../gateway/src/repo/front-matter";
import { repoParam } from "./format";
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
  holdsProjects,
  loadRecord,
  shortRef,
  type Board,
  type Card,
  type ColumnColor,
  type RecordProject,
} from "./record";

export type View = "board" | "list";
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
export type Filters = {
  assignee: string | null;
  label: string | null;
  project: string | null;
  q: string;
  due: string | undefined;
};

/**
 * How the page is arranged, as its URL says. `hide`: the board's columns left out, by state value
 * (`hide=done,review`), a view's choice and not the schema's: anyone may hide one, and a saved view
 * keeps it (projects/design/views-ux/DIRECTION.md §1 on the program repository).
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
};

const pick = <T extends string>(v: string | null, all: readonly T[], d: T): T =>
  (all as readonly string[]).includes(v ?? "") ? (v as T) : d;

export function arrangementOf(
  params: URLSearchParams,
  me: string | undefined,
): Arrangement {
  const dueRaw = params.get("due") ?? "";
  const due =
    /^\d{4}-\d{2}-\d{2}$/.test(dueRaw) &&
    new Date(`${dueRaw}T00:00:00Z`).toISOString().startsWith(dueRaw)
      ? dueRaw
      : undefined;
  const who = params.get("assignee");
  const assignee =
    who === "@me"
      ? (me ?? null)
      : who !== null && /^@?[\w.-]{1,60}$|^none$/.test(who)
        ? who.replace(/^@/, "")
        : null;
  const label = params.get("label");
  const project = params.get("project");
  return {
    view: pick(params.get("view"), ["board", "list"], "board"),
    // The old board by assignee (`by=assignees`) is lanes by assignee now.
    lanes:
      params.get("by") === "assignees"
        ? "assignee"
        : pick(
            params.get("lanes"),
            ["none", "assignee", "project", "parent"],
            "none",
          ),
    group: pick(
      params.get("group"),
      ["state", "assignee", "project", "parent", "none"],
      "state",
    ),
    sort: sortOf(params.get("sort")),
    fields: fieldsOf(params.get("fields")),
    hide: [
      ...new Set(
        (params.get("hide") ?? "")
          .split(",")
          .map((v) => v.trim())
          .filter((v) => v !== "" && v.length <= 64),
      ),
    ].slice(0, 50),
    cardHide: cardHideOf(params.get("cardhide")),
    filters: {
      assignee,
      label: label !== null && label.length <= 100 ? label : null,
      project: project !== null && project.length <= 500 ? project : null,
      q: (params.get("q") ?? "").trim().slice(0, 100),
      due,
    },
  };
}

/** `cardhide=`: known card fields, each once, in their own order. */
function cardHideOf(raw: string | null): CardField[] {
  const asked = new Set((raw ?? "").split(",").map((k) => k.trim()));
  return CARD_FIELDS.map(([k]) => k).filter((k) => asked.has(k));
}

/** The arrangement as query pairs, each only where it isn't the default. */
export function arrangementParams(a: Arrangement): [string, string][] {
  const q: [string, string][] = [];
  if (a.view !== "board") q.push(["view", a.view]);
  if (a.view === "board" && a.lanes !== "none") q.push(["lanes", a.lanes]);
  if (a.view === "board" && a.cardHide.length > 0)
    q.push(["cardhide", a.cardHide.join(",")]);
  if (a.view === "list" && a.group !== "state") q.push(["group", a.group]);
  const sort = sortParam(a.sort);
  if (a.view === "list" && sort !== null) q.push(["sort", sort]);
  if (
    a.view === "list" &&
    a.fields !== null &&
    !sameFields(a.fields, defaultFields(a.group))
  )
    q.push(["fields", a.fields.join(",")]);
  if (a.hide.length > 0) q.push(["hide", a.hide.join(",")]);
  if (a.filters.assignee !== null) q.push(["assignee", a.filters.assignee]);
  if (a.filters.label !== null) q.push(["label", a.filters.label]);
  if (a.filters.project !== null) q.push(["project", a.filters.project]);
  if (a.filters.q !== "") q.push(["q", a.filters.q]);
  if (a.filters.due !== undefined) q.push(["due", a.filters.due]);
  return q;
}

/** The table's columns: as chosen, else the defaults for its grouping. */
export const shownFields = (a: Arrangement): FieldKey[] =>
  a.fields ?? defaultFields(a.group);

export const filtering = (f: Filters) =>
  f.assignee !== null ||
  f.label !== null ||
  f.project !== null ||
  f.q !== "" ||
  f.due !== undefined;

const norm = (s: string) => s.replace(/^@/, "").toLowerCase();
/** Does a card pass the page's filters (all but `due`, which the board read applies)? */
export function passes(card: Card, f: Filters): boolean {
  if (
    f.assignee === "none"
      ? card.assignees.length > 0
      : f.assignee !== null &&
        !card.assignees.some((a) => norm(a) === norm(f.assignee!))
  )
    return false;
  if (
    f.label !== null &&
    !card.labels.some((l) => l.toLowerCase() === f.label!.toLowerCase())
  )
    return false;
  if (
    f.project !== null &&
    card.project !== f.project &&
    !card.project.startsWith(`${f.project}/`)
  )
    return false;
  if (f.q !== "") {
    const words = f.q.toLowerCase().split(/\s+/);
    const hay = `${card.title} ${card.path}`.toLowerCase();
    if (!words.every((w) => hay.includes(w))) return false;
  }
  return true;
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
};
export function filtered(board: Board, f: Filters): Shown {
  const on = filtering({ ...f, due: undefined });
  return {
    ...board,
    columns: board.columns.map((c) => {
      const cards = on ? c.cards.filter((k) => passes(k, f)) : c.cards;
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
        : p.name !== ""
          ? p.name
          : (p.path.split("/").at(-1) ?? p.path),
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
  project: string;
  projectName: string;
  repo: Awaited<ReturnType<App.Locals["api"]["repo"]>>;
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
  canColumns: boolean;
  canStart: boolean;
  /** Where steering forms post (this view, with recent moves carried). */
  action: string;
  /** Just moved: its path, what was said, and where it went. */
  moved: { path: string; said: string } | undefined;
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
  /** This page with another arrangement (filters kept unless replaced). */
  href: (
    change: Partial<Omit<Arrangement, "filters">> & {
      filters?: Partial<Filters>;
    },
  ) => string;
  /** Another project's board, keeping the view and its arrangement but not the filters. */
  scopeHref: (project: string) => string;
};

/** Read the page (and handle its posts) for the project at `project` ("" for every project). */
export async function boardPage(
  Astro: AstroGlobal,
  project: string,
): Promise<BoardPage | Response> {
  const name = repoParam(Astro.params);
  const { api } = Astro.locals;
  const me = Astro.locals.me?.name;
  const arrangement = arrangementOf(Astro.url.searchParams, me);
  const due = arrangement.filters.due;
  const data = await load(Astro, () =>
    Promise.all([
      api.repo(name),
      api.board(name, project, due).catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      }),
      api.projects(name).catch(() => null),
    ]),
  );
  if (data instanceof Response) return data;
  const [repo, read, listed] = data;
  // No board: a path that isn't a project is a 404; otherwise the record says which it is.
  const rec = read === null ? await loadRecord(api, name, project) : null;
  if (read === null && rec === null) return Astro.rewrite("/404");
  const noProject = rec !== null && !holdsProjects(rec);

  const base = shortRef(repo.defaultBranch ?? "main");
  const here = boardPath(name, project);
  const withQuery = (q: [string, string][]) => {
    const s = new URLSearchParams(q).toString();
    return s !== "" ? `${here}?${s}` : here;
  };
  const href: BoardPage["href"] = (change) => {
    const next: Arrangement = {
      ...arrangement,
      ...change,
      filters: { ...arrangement.filters, ...(change.filters ?? {}) },
    };
    return withQuery(arrangementParams(next));
  };
  const scopeHref = (p: string) => {
    const kept: Arrangement = {
      ...arrangement,
      filters: {
        assignee: null,
        label: null,
        project: null,
        q: "",
        due: undefined,
      },
    };
    const s = new URLSearchParams(arrangementParams(kept)).toString();
    return `${boardPath(name, p)}${s !== "" ? `?${s}` : ""}`;
  };
  const back = (q: [string, string][]) =>
    withQuery([...arrangementParams(arrangement), ...q]);

  const written: Written[] =
    read !== null ? unread(read, writtenOf(Astro.url.searchParams)) : [];
  const drawn = read !== null ? withWritten(read, written) : null;
  const carry = (now: Written[]) =>
    writtenParams([
      ...written.filter((w) => !now.some((n) => n.path === w.path)),
      ...now,
    ]);
  const canSteer =
    me !== undefined && read !== null && viewerCan(repo, "contents:write");
  const canColumns = canSteer && read.columns_editable;
  const canStart =
    viewerCan(repo, "contents:write") && repo.defaultBranch !== null;

  let error: BoardPage["error"];
  let columnForm: ColumnForm | undefined;
  let start: StartForm | undefined;
  const columnSaid = (e: ApiError): string => {
    if (e.status === 409)
      return "Someone changed the schema since the board loaded. Try again.";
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
    if (op === "start") {
      const values = {
        name: text("name").trim(),
        parent: text("parent").trim(),
      };
      if (values.name === "")
        start = { ...values, error: "Give the project a name.", taken: null };
      else {
        try {
          const made = await api.newProject(name, {
            name: values.name,
            ...(values.parent !== "" ? { parent: values.parent } : {}),
          });
          return Astro.redirect(
            `${here}?${new URLSearchParams({ made: made.path, as: values.name })}`,
            303,
          );
        } catch (e) {
          const held =
            e instanceof ApiError && e.status === 409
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
              ? await api.addColumn(name, project, value)
              : await api.editColumn(name, project, from, { value });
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
          if (!(e instanceof ApiError)) throw e;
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
            await api.deleteColumn(name, project, from);
            return Astro.redirect(back([["deleted", from]]), 303);
          }
          if (op === "limit") {
            await api.editColumn(name, project, from, { limit });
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
          const done = await api.editColumn(name, project, from, {
            ...(value !== from ? { value } : {}),
            color: hue,
            description: description === "" ? null : description,
          });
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
          if (!(e instanceof ApiError)) throw e;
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
    } else {
      const outcome = await steer({ form: text, drawn, read, canSteer });
      if (outcome instanceof Response) return outcome;
      error = outcome;
    }
  }

  /** A move: the Move menu's, a reassignment, or a drop. Redirects when committed; else says why. */
  async function steer(s: {
    form: (k: string) => string;
    drawn: Board | null;
    read: Board | null;
    canSteer: boolean;
  }): Promise<Response | BoardPage["error"]> {
    const { form, drawn, read } = s;
    const path = form("path");
    const to = form("to");
    const column = form("column");
    const who = form("assignee");
    const into = form("into");
    const dropped = into !== "" || form("drop") === "1";
    const card = drawn?.columns
      .flatMap((c) => c.cards)
      .find((k) => k.path === path);
    if (read === null || drawn === null || !s.canSteer)
      return { text: "You can't reorder this board.", kind: "danger" };
    if (card === undefined)
      return {
        text: "That card isn't on this board now. Here it is as it stands.",
        kind: "attention",
      };
    const branch = card.branch !== null ? shortRef(card.branch) : base;
    const conflict = {
      text: `Someone changed “${card.title}” since the board loaded, so it stayed where it was. Here's the board as it stands.`,
      kind: "attention" as const,
    };
    if (who !== "") {
      const next = reassigned(
        card.assignees,
        form("from") !== "" ? form("from") : null,
        who,
      );
      if (next === undefined)
        return {
          text: `“${card.title}” is already ${who}'s.`,
          kind: "attention",
        };
      try {
        const blob = await api.blob(name, { ref: branch, path });
        const content =
          blob.content !== null
            ? withKeys(blob.content, { assignees: next })
            : undefined;
        if (content === undefined)
          return {
            text: `${path} has no front matter, so there's nowhere to write who it's for.`,
            kind: "danger",
          };
        await api.commitFiles(name, {
          message: `Reassigned to ${who}: ${card.title}`,
          ...(card.branch !== null ? { branch } : {}),
          edits: [{ path, content, base: blob.oid }],
        });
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
        if (!(e instanceof ApiError)) throw e;
        return e.status === 409
          ? conflict
          : { text: e.message, kind: "danger" };
      }
    }
    let placed: Placed | undefined;
    if (dropped) {
      const target = into === ":none" ? null : into;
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
        column !== ""
          ? { column }
          : to === "top" || to === "up" || to === "down" || to === "bottom"
            ? { to }
            : undefined;
      if (move === undefined)
        return {
          text: "That card isn't on this board now. Here it is as it stands.",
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
    const edits = [
      {
        path,
        keys: {
          [card.schema?.order ?? read.order]: placed.rank,
          ...(moving && placed.column !== null
            ? { [card.schema?.column ?? read.column]: placed.column }
            : {}),
        },
      },
      ...placed.renumber.map((r) => ({
        path: r.path,
        keys: {
          [cards.find((k) => k.path === r.path)?.schema?.order ?? read.order]:
            r.rank,
        },
      })),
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
    try {
      const blobs = await Promise.all(
        edits.map((e) => api.blob(name, { ref: branch, path: e.path })),
      );
      const files = edits.flatMap((e, i) => {
        const blob = blobs[i];
        const content =
          blob !== undefined && blob.content !== null
            ? withKeys(blob.content, e.keys)
            : undefined;
        return blob !== undefined && content !== undefined
          ? [{ path: e.path, content, base: blob.oid }]
          : [];
      });
      if (files.length < edits.length)
        return {
          text: `${path} has no front matter, so there's nowhere to write its place.`,
          kind: "danger",
        };
      await api.commitFiles(name, {
        message: `${placed.said}: ${card.title}`,
        ...(card.branch !== null ? { branch } : {}),
        edits: files,
      });
      const now = [
        { path, column: placed.column, rank: placed.rank },
        ...placed.renumber.map((r) => ({
          path: r.path,
          column: placed.column,
          rank: r.rank,
        })),
      ];
      return Astro.redirect(
        back([["moved", path], ["said", placed.said], ...carry(now)]),
        303,
      );
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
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
    /^(Moved (up|down|to the top|to the bottom|to [^<>]{1,60})|Reassigned to [\w.@-]{1,60})$/.test(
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
  const board =
    drawn !== null &&
    movedCard !== undefined &&
    error === undefined &&
    said.startsWith("Reassigned") &&
    assigned.length > 0
      ? withAssignees(drawn, movedCard.path, assigned)
      : drawn;
  const rootName = name.split("/").pop() ?? name;
  const projectName =
    project !== "" ? (project.split("/").at(-1) ?? project) : rootName;
  const description = board?.description ?? null;
  const about: Readme | null =
    description !== null
      ? await api
          .readme(name, {
            ref:
              description.branch !== null ? shortRef(description.branch) : base,
            path: description.path,
          })
          .catch((): Readme | null => null)
      : null;
  const list = listed?.projects ?? [];
  const current = list.find((p) => p.path === project);
  const made = params.get("made");

  return {
    name,
    project,
    projectName:
      current !== undefined && current.name !== "" && project !== ""
        ? current.name
        : projectName,
    repo,
    base,
    me,
    arrangement,
    board: board !== null ? filtered(board, arrangement.filters) : null,
    all: board?.columns.flatMap((c) => c.cards) ?? [],
    unset: board === null ? { noProject } : null,
    about,
    description,
    projects: picks(
      list,
      read !== null && project === "" ? read : null,
      rootName,
    ),
    projectsMore: listed?.next != null,
    line: current?.branch?.status_line ?? current?.status_line ?? null,
    canSteer,
    canColumns,
    canStart,
    action: back(writtenParams(written)),
    moved:
      movedCard !== undefined && error === undefined && said !== ""
        ? { path: movedCard.path, said }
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
    href,
    scopeHref,
  };
}
