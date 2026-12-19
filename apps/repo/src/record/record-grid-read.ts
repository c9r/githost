// The file board's one read (GET /record/board/grid): the project's cards as the board reads
// them (its issue files, at most BOARD_SCAN, and at the root the numbered issues), its schema, and
// what record-grid.ts needs to draw them in the Projects shapes. Reading here, and only here, is what
// switches to the file issue's typed rows when issue files become issues everywhere (architect's §4):
// until then the values come from front matter by the schema's keys.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as ProjectsGrid from "../projects/projects-grid.ts";
import type * as Projects from "../projects/projects.ts";
import { rank } from "../repo/actions.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as RecordBoard from "./record-board.ts";
import * as RecordGrid from "./record-grid.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordViews from "./record-views.ts";
import * as RecordSchema from "./record-schema.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as RecordSql from "./record-sql.ts";
import * as Record_ from "./record.ts";

/** One card as BOARD_ALL reads it. */
type CardRow = {
  readonly path: string;
  readonly project: string;
  readonly number: number | null;
  readonly title: string;
  readonly front: string;
  readonly changed_at: number | null;
  readonly branch: string | null;
  readonly diverged: number;
  readonly parent: string | null;
  readonly parent_written: string | null;
  readonly state0: string | null;
  readonly rank0: string | null;
  /** A numbered issue's assignees' account ids, as JSON; null for an issue file. */
  readonly who0: string | null;
};

/** What the read holds before the accounts are named. */
interface Read {
  readonly schema: ReturnType<typeof RecordSchema.effectiveSchema>;
  readonly rows: readonly CardRow[];
  /** More issue files than the board reads. */
  readonly truncated: boolean;
  /** The index is rebuilding. */
  readonly pending: boolean;
  readonly builtFrom: string | null;
}

/** Two reads: the cards (BOARD_ALL, at most ITEMS_SCAN) and whether there were more issue files. */
function readCards(
  sql: SqlStorage,
  project: string,
  /** The issue folder, else the default's. */
  issuesFolder: string,
): Read {
  const schema = RecordSchema.effectiveSchema(sql, project, issuesFolder);
  const under = project === "" ? "" : project + "/";
  const range = [
    under,
    project === "" ? RecordBoard.PATH_END : project + "0",
    project,
    under.length,
    under,
  ];
  const rows = sql
    .exec<CardRow>(
      RecordBoard.BOARD_ALL,
      ...range,
      project,
      project,
      RecordBoard.ITEMS_SCAN,
    )
    .toArray();
  const truncated =
    sql
      .exec<{ n: number }>(
        RecordBoard.BOARD_COUNT,
        ...range,
        Record_.BOARD_SCAN + 1,
      )
      .one().n > Record_.BOARD_SCAN;
  return {
    schema,
    rows,
    truncated,
    pending: RecordSql.metaGet(sql, "issues_cursor") !== undefined,
    builtFrom: RecordSql.metaGet(sql, "issues_from") ?? null,
  };
}

/** The numbered issues' assignees, by account id: what the route names in one directory read. */
function accountIds(read: Read): number[] {
  const ids = new Set<number>();
  for (const r of read.rows)
    if (r.who0 !== null)
      for (const id of RecordBoard.accountsOf(r.who0)) ids.add(id);
  return [...ids];
}

/** A front-matter value as a number, when it is one. */
function numberOf(v: unknown): number | null {
  const x = Array.isArray(v) ? (v as unknown[])[0] : v;
  if (typeof x === "number") return Number.isFinite(x) ? x : null;
  if (typeof x === "string" && x.trim() !== "") {
    const n = Number(x);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** The cards as record-grid.ts reads them, with the numbered issues' assignees named by `accounts`. */
function factsOf(
  read: Read,
  accounts: ReadonlyMap<number, string>,
): RecordGrid.FileFacts[] {
  const { schema } = read;
  const keys: RecordBoard.ItemKeys = {
    column: RecordBoard.keyOr(schema.state.key, "state"),
    order: RecordBoard.keyOr(schema.rank, "rank"),
    dueKey: RecordBoard.keyOr(schema.due, "due"),
    startKey: RecordBoard.keyOr(schema.start, "start"),
    parentKey: RecordBoard.keyOr(schema.parent, "parent"),
    closed: schema.state.closed,
    aliases: RecordSchema.aliasesOf(schema.state),
  };
  const read1 = read.rows.map((r) => {
    const front = RecordBoard.placedFront(
      r,
      { column: keys.column, order: keys.order },
      accounts,
    );
    return { r, front, item: RecordBoard.itemOf(r, front, keys) };
  });
  const byPath = new Map(read1.map((x) => [x.r.path, x]));
  // Children among the cards read, by their resolved parent.
  const children = new Map<string, { total: number; closed: number }>();
  for (const { r, item } of read1) {
    if (r.parent === null) continue;
    const c = children.get(r.parent) ?? { total: 0, closed: 0 };
    c.total++;
    if (item.closed) c.closed++;
    children.set(r.parent, c);
  }
  return read1.map(({ r, front, item }): RecordGrid.FileFacts => {
    const numbers: Record<string, number> = {};
    for (const k of schema.sums) {
      const n = numberOf(front[k]);
      if (n !== null) numbers[k] = n;
    }
    const parent = r.parent === null ? undefined : byPath.get(r.parent);
    return {
      path: r.path,
      project: r.project,
      number: r.number,
      title: r.title,
      // A state the schema knows under another name (GitHub's open and closed) is that column's.
      state:
        RecordSchema.columnOf(item.state, schema.state.values, keys.aliases) ??
        item.state,
      rank: RecordBoard.strings(front[keys.order])[0] ?? null,
      assignees: item.assignees,
      labels: item.labels,
      changedAt: r.changed_at,
      start: item.start,
      due: item.due,
      numbers,
      parent:
        r.parent === null
          ? null
          : parent === undefined
            ? { number: null, title: null }
            : { number: parent.r.number, title: parent.r.title },
      children: children.get(r.path) ?? null,
    };
  });
}

/** The most assignees' logins the board names in its one directory read; past it, each is a person of its own all the same. */
const MAX_PEOPLE = 500;

/** What the page asks the file board's grid for. */
interface GridAsk {
  readonly project: string;
  /** A views.yaml view's slug; null for the first. */
  readonly view: string | null;
  /** A view page's query, as GET /views/:n/page takes it: a roadmap's window and fields with the grid's. */
  readonly query: Projects.RoadmapQuery;
  /** The viewer's login, for `@me`, when the seal carries it. */
  readonly me: string | undefined;
  readonly now: number;
}

/** The file board as the Projects page draws it, and what the page says about how it was read. */
interface FileGrid {
  /** The view's page: its Grid, or its roadmap, by the layout applied (the query's, else the view's). */
  readonly page: Projects.ViewPage;
  /** views.yaml's warnings, and the schema's. */
  readonly warnings: readonly string[];
  /** Where a saved view goes: this project's own views.yaml. */
  readonly viewsFile: string;
  /** The index is behind the default branch: the page says it's catching up. */
  readonly pending: boolean;
  readonly truncated: boolean;
}

/**
 * GET /record/board/grid: two reads of the record, views.yaml (RecordViews), and two directory
 * reads, the numbered issues' assignees by id and the files' by login, whatever the board holds.
 */
async function fileGrid(
  access: Repo.ContextAccess,
  reader: CanAnswer,
  ask: GridAsk,
): Promise<FileGrid> {
  const { sql, entity, ports } = access.context;
  if (
    ask.project !== "" &&
    RecordSql.selectProject(sql, ask.project) === undefined
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no project at ${ask.project}`,
    });
  const read = readCards(
    sql,
    ask.project,
    RecordOps.issuesFolderOf(sql) ?? RecordOps.DEFAULT_ISSUES,
  );
  const views = await RecordViews.readViews(access, reader, ask.project);
  const named = await ports.directory.logins([
    entity.ownerId,
    ...accountIds(read),
  ]);
  const files = factsOf(read, named);
  const logins = [...new Set(files.flatMap((f) => f.assignees))].slice(
    0,
    MAX_PEOPLE,
  );
  const ids =
    logins.length === 0
      ? new Map<string, number>()
      : await ports.directory.ids(logins);
  const people = new Map<string, Projects.ProjectPerson>(
    logins.flatMap((l) => {
      const id = ids.get(l.toLowerCase());
      return id === undefined
        ? []
        : [[l, { id, login: l, type: "User" as const }]];
    }),
  );
  const input: RecordGrid.FileBoardInput = {
    repoId: entity.repoId,
    owner: named.get(entity.ownerId) ?? "",
    ownerId: entity.ownerId,
    ownerType: "User",
    repo: entity.name,
    project: ask.project,
    schema: {
      values: read.schema.state.values,
      closed: read.schema.state.closed,
      looks: read.schema.looks,
      sums: read.schema.sums,
    },
    views: views.views,
    files,
    people,
    now: ask.now,
  };
  const all = RecordGrid.viewsOf(input);
  const at =
    ask.view === null ? 0 : views.views.findIndex((v) => v.slug === ask.view);
  const view = all[at < 0 ? 0 : at];
  if (
    view === undefined ||
    (ask.view !== null && at < 0 && views.views.length > 0)
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no view ${ask.view ?? ""} here`,
    });
  // Moving a card takes triage, as the board's own read decides; changing views or columns, a push,
  // which the page asks about when it's written to.
  const role: Projects.ProjectRole =
    reader.role === "admin"
      ? "admin"
      : reader.inside && rank(reader.role) >= rank("triage")
        ? "write"
        : "read";
  const tip = RefsSql.select(sql, "refs/heads/" + entity.defaultBranch)?.oid;
  const drawn = {
    project: RecordGrid.projectOf(input),
    fields: RecordGrid.fieldsOf(input),
    view,
    items: RecordGrid.itemsOf(input),
    callerLogin: ask.me,
    now: ask.now,
    role,
    views: all,
  };
  return {
    page:
      (ask.query.layout ?? view.layout) === "roadmap"
        ? {
            kind: "roadmap",
            roadmap: ProjectsGrid.roadmap({
              ...drawn,
              query: { ...ask.query, verticalGroupBy: null },
            }),
          }
        : {
            kind: "grid",
            grid: ProjectsGrid.grid({ ...drawn, query: ask.query }),
          },
    warnings: [...read.schema.warnings, ...views.warnings],
    viewsFile: views.own,
    pending:
      read.pending ||
      (read.builtFrom !== null && tip !== undefined && read.builtFrom !== tip),
    truncated: read.truncated,
  };
}

export type { CardRow, FileGrid, GridAsk, Read };
export { accountIds, factsOf, fileGrid, readCards };
