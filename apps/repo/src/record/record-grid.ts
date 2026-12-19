// A repository's file board in the Projects shapes: its issue files as items, its schema's state and keys
// as fields, its views.yaml as views, so the same pure grid (projects/projects-grid.ts) draws it and the web
// shows one kind of board whatever it's built from (projects/design/views-work/notebooks/file-board.md).
//
// Pure: the caller hands it the files the record's board read holds (record_files, through the one read
// function, which switches to issue rows when issue files become issues everywhere). Nothing here reads
// or writes; a write from the page stays the record's own commit by its author.

import type * as Projects from "../projects/projects";
import type { ColumnLook } from "./record-schema";
import { BUILT_IN, type SavedView } from "./record-views-file";
import * as Record_ from "./record.ts";

/** One issue file, as the board read holds it. */
interface FileFacts {
  readonly path: string;
  /** Its project folder ("" for the root). */
  readonly project: string;
  /** The number reserved for it: its issue page's. Null until the index gives it one. */
  readonly number: number | null;
  readonly title: string;
  /** Its state as written; null without one. */
  readonly state: string | null;
  readonly rank: string | null;
  readonly assignees: readonly string[];
  readonly labels: readonly string[];
  /** When the file last changed; null when unknown. */
  readonly changedAt: number | null;
  readonly start: string | null;
  readonly due: string | null;
  /** Its summed number fields that hold a number. */
  readonly numbers: Readonly<Record<string, number>>;
  readonly parent: {
    readonly number: number | null;
    readonly title: string | null;
  } | null;
  readonly children: { readonly total: number; readonly closed: number } | null;
}

/** What a file board is drawn from. */
interface FileBoardInput {
  readonly repoId: number;
  readonly owner: string;
  readonly ownerId: number;
  readonly ownerType: "User" | "Organization";
  readonly repo: string;
  /** The project folder the board is of ("" for the whole repository). */
  readonly project: string;
  readonly schema: {
    readonly values: readonly string[];
    readonly closed: string | null;
    readonly looks: ReadonlyMap<string, ColumnLook>;
    readonly sums: readonly string[];
  };
  readonly views: readonly SavedView[];
  readonly files: readonly FileFacts[];
  /** The accounts the files' assignees name, by login, as the board's people read finds them; a login it
   * doesn't is a person all the same, with an id of its own below zero so the board's lanes keep them apart. */
  readonly people?: ReadonlyMap<string, Projects.ProjectPerson> | undefined;
  readonly now: number;
}

const FIELD = Record_.FILE_FIELD;

const NOBODY: Projects.ProjectPerson = { id: 0, login: "", type: "User" };

/** A summed key's field id: from its name, above the fixed ones, so adding a key renumbers nothing. */
function sumFieldId(key: string): number {
  let h = 2166136261;
  for (const c of key.toLowerCase()) {
    h ^= c.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return 1000 + (h % 1_000_000);
}

const COLOR: Readonly<Record<string, Projects.OptionColor>> = {
  gray: "GRAY",
  blue: "BLUE",
  green: "GREEN",
  yellow: "YELLOW",
  orange: "ORANGE",
  red: "RED",
  pink: "PINK",
  purple: "PURPLE",
};

function field(
  fieldId: number,
  name: string,
  dataType: Projects.FieldType,
  position: number,
  options: readonly Projects.FieldOption[] = [],
): Projects.FieldVal {
  return {
    fieldId,
    name,
    dataType,
    position,
    options,
    iteration: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** The schema's states in its order, the closed one last: an option's id is the state value itself. */
function statusOptions(input: FileBoardInput): Projects.FieldOption[] {
  const { values, closed, looks } = input.schema;
  const ordered = [
    ...values.filter((v) => v !== closed),
    ...(closed === null ? [] : [closed]),
  ];
  // A state a file holds that the schema doesn't list still gets its column, after the listed ones.
  const extra = [
    ...new Set(
      input.files
        .map((f) => f.state)
        .filter((s): s is string => s !== null && !values.includes(s)),
    ),
  ].sort();
  return [...ordered, ...extra].map((v) => {
    const look = looks.get(v);
    return {
      id: v,
      name: v,
      // Without a color in the schema, the closed state is purple, as a closed issue's icon is, so
      // what's finished is told from what isn't.
      color: COLOR[look?.color ?? ""] ?? (v === closed ? "PURPLE" : "GRAY"),
      description: look?.description ?? "",
    };
  });
}

function projectOptions(input: FileBoardInput): Projects.FieldOption[] {
  const names = [...new Set(input.files.map((f) => f.project))].sort();
  return names.map((p) => ({
    id: p,
    name: p === "" ? "(top)" : p,
    color: "GRAY",
    description: "",
  }));
}

function fieldsOf(input: FileBoardInput): Projects.FieldVal[] {
  const fixed = [
    field(FIELD.title, "Title", "TITLE", 0),
    field(FIELD.status, "Status", "SINGLE_SELECT", 1, statusOptions(input)),
    field(FIELD.assignees, "Assignees", "ASSIGNEES", 2),
    field(FIELD.labels, "Labels", "LABELS", 3),
    field(FIELD.project, "Project", "SINGLE_SELECT", 4, projectOptions(input)),
    field(FIELD.parent, "Parent issue", "PARENT_ISSUE", 5),
    field(FIELD.subIssues, "Sub-issues progress", "SUB_ISSUES_PROGRESS", 6),
    field(FIELD.start, "Start", "DATE", 7),
    field(FIELD.due, "Due", "DATE", 8),
  ];
  const sums = input.schema.sums.map((k, i) =>
    field(sumFieldId(k), k, "NUMBER", 9 + i),
  );
  return [...fixed, ...sums];
}

/** An id below zero from a login, for one no account answers to: never a real account's. */
function standInId(login: string): number {
  let h = 2166136261;
  for (const c of login.toLowerCase()) {
    h ^= c.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return -1 - (h % 1_000_000_000);
}

const personOf =
  (input: FileBoardInput) =>
  (login: string): Projects.ProjectPerson =>
    input.people?.get(login.toLowerCase()) ?? {
      id: standInId(login),
      login,
      type: "User",
    };

/** The items: each numbered issue file, in rank order (then path), as the old board ordered its cards. */
function itemsOf(input: FileBoardInput): Projects.ItemVal[] {
  const closed = input.schema.closed;
  const files = input.files
    .filter((f): f is FileFacts & { number: number } => f.number !== null)
    .sort((a, b) =>
      (a.rank ?? "\uffff").localeCompare(b.rank ?? "\uffff") !== 0
        ? (a.rank ?? "\uffff").localeCompare(b.rank ?? "\uffff")
        : a.path.localeCompare(b.path),
    );
  return files.map((f, position) => {
    const at = f.changedAt ?? 0;
    const values: Projects.ItemValue[] = [];
    if (f.state !== null)
      values.push({ fieldId: FIELD.status, kind: "option", optionId: f.state });
    values.push({
      fieldId: FIELD.project,
      kind: "option",
      optionId: f.project,
    });
    if (f.start !== null)
      values.push({ fieldId: FIELD.start, kind: "date", date: f.start });
    if (f.due !== null)
      values.push({ fieldId: FIELD.due, kind: "date", date: f.due });
    for (const k of input.schema.sums) {
      const n = f.numbers[k];
      if (n !== undefined)
        values.push({ fieldId: sumFieldId(k), kind: "number", number: n });
    }
    const facts: Projects.ContentFacts = {
      repoId: input.repoId,
      owner: input.owner,
      repo: input.repo,
      number: f.number,
      isPull: false,
      title: f.title,
      state: closed !== null && f.state === closed ? "closed" : "open",
      stateReason: null,
      merged: false,
      type: null,
      author: null,
      assignees: f.assignees.map(personOf(input)),
      labels: f.labels.map((name) => ({
        name,
        color: "ededed",
        description: null,
      })),
      milestone: null,
      parent: f.parent?.number ?? null,
      parentTitle: f.parent?.title ?? null,
      subIssues: {
        total: f.children?.total ?? 0,
        completed: f.children?.closed ?? 0,
      },
      createdAt: at,
      updatedAt: at,
      closedAt: null,
    };
    return {
      itemId: f.number,
      content: { type: "Issue", facts },
      creator: NOBODY,
      position,
      archivedAt: null,
      createdAt: at,
      updatedAt: at,
      values,
    };
  });
}

/** A field named as views.yaml names it (`assignee`, `-due`, `estimate`): its id, or undefined. */
function fieldNamed(input: FileBoardInput, name: string): number | undefined {
  const n = name.trim().toLowerCase();
  const fixed: Readonly<Record<string, number>> = {
    title: FIELD.title,
    state: FIELD.status,
    status: FIELD.status,
    column: FIELD.status,
    assignee: FIELD.assignees,
    assignees: FIELD.assignees,
    label: FIELD.labels,
    labels: FIELD.labels,
    project: FIELD.project,
    parent: FIELD.parent,
    progress: FIELD.subIssues,
    start: FIELD.start,
    due: FIELD.due,
  };
  if (fixed[n] !== undefined) return fixed[n];
  const sum = input.schema.sums.find((k) => k.toLowerCase() === n);
  return sum === undefined ? undefined : sumFieldId(sum);
}

const ZOOMS: readonly Projects.RoadmapZoom[] = ["month", "quarter", "year"];

function viewOf(
  input: FileBoardInput,
  v: SavedView,
  number: number,
): Projects.ViewVal {
  const group = v.group === undefined ? undefined : fieldNamed(input, v.group);
  // `-due, title`: the sort, then what orders its ties.
  const sortBy = (v.sort ?? "").split(",").flatMap((part) => {
    const name = part.trim();
    const fieldId = fieldNamed(input, name.replace(/^-/, ""));
    return fieldId === undefined
      ? []
      : [
          {
            fieldId,
            direction: name.startsWith("-")
              ? ("desc" as const)
              : ("asc" as const),
          },
        ];
  });
  const named = (name: string | undefined): number | undefined =>
    name === undefined ? undefined : fieldNamed(input, name);
  const columns = named(v.columns) ?? FIELD.status;
  const visible = (v.fields ?? []).flatMap((f) => {
    const id = fieldNamed(input, f);
    return id === undefined ||
      (v.hide ?? []).some((h) => fieldNamed(input, h) === id)
      ? []
      : [id];
  });
  const board = v.layout === "board";
  const zoom = ZOOMS.find((z) => z === v.zoom) ?? "month";
  return {
    viewId: number,
    number,
    name: v.name,
    layout: v.layout,
    filter: v.query === "" ? null : v.query,
    visibleFields:
      visible.length > 0
        ? [FIELD.title, ...visible.filter((id) => id !== FIELD.title)]
        : [],
    sortBy,
    // A board's columns are its states; its group is the lanes. A table's or roadmap's group is its groups.
    groupBy: group === undefined || (board && group === columns) ? [] : [group],
    verticalGroupBy: board ? [columns] : [],
    sliceBy: named(v.slice) ?? null,
    // The schema's number fields, unless the view says which.
    fieldSums:
      v.sums === undefined
        ? { fields: input.schema.sums.map(sumFieldId), count: false }
        : {
            fields: input.schema.sums
              .filter((k) =>
                v.sums?.some((s) => s.toLowerCase() === k.toLowerCase()),
              )
              .map(sumFieldId),
            count: v.sums.includes("count"),
          },
    roadmap: {
      startField: named(v.start) ?? FIELD.start,
      targetField: named(v.target) ?? FIELD.due,
      zoom,
      markers: (v.markers ?? []).flatMap((m): Projects.RoadmapMarker[] => {
        if (m.toLowerCase() === "milestone") return [{ kind: "milestone" }];
        const fieldId = named(m);
        return fieldId === undefined ? [] : [{ kind: "date", fieldId }];
      }),
    },
    columns: {
      limits: Object.fromEntries(
        [...input.schema.looks].flatMap(([k, look]) =>
          look.limit === null ? [] : [[k, look.limit]],
        ),
      ),
      hidden: v.colhide ?? [],
    },
    position: number,
    creator: NOBODY,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** The views: views.yaml's, in its order, numbered from 1; a board by Status when it has none. */
function viewsOf(input: FileBoardInput): Projects.ViewVal[] {
  const saved: readonly SavedView[] =
    input.views.length > 0 ? input.views : [BUILT_IN];
  return saved.map((v, i) => viewOf(input, v, i + 1));
}

/** The board as a Project, for the grid's `project`: the repository's owner owns it, and it's never public by itself. */
function projectOf(input: FileBoardInput): Projects.ProjectVal {
  return {
    id: 0,
    ownerId: input.ownerId,
    ownerLogin: input.owner,
    ownerType: input.ownerType,
    number: 0,
    title: input.project === "" ? input.repo : input.project,
    shortDescription: null,
    readme: null,
    public: false,
    closedAt: null,
    creator: NOBODY,
    baseRole: "none",
    folder: `${String(input.repoId)}:${input.project}`,
    template: false,
    createdAt: 0,
    updatedAt: input.now,
  };
}

export type { FileBoardInput, FileFacts };
export { FIELD, fieldNamed, fieldsOf, itemsOf, projectOf, sumFieldId, viewsOf };
