// The Project Domain's tables (migrations/projects): the Project, its fields, items and values. Every
// statement reads or writes one Project's rows by key, or a page of them by an index; nothing here
// reaches beyond the object.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/projects/0001-projects.sql";
import migration0002 from "../../migrations/projects/0002-item-ids.sql";
import migration0003 from "../../migrations/projects/0003-views.sql";
import migration0004 from "../../migrations/projects/0004-collaborators.sql";
import migration0005 from "../../migrations/projects/0005-workflows.sql";
import migration0006 from "../../migrations/projects/0006-template.sql";
import migration0007 from "../../migrations/projects/0007-no-issue-text.sql";
import migration0008 from "../../migrations/projects/0008-charts.sql";
import migration0009 from "../../migrations/projects/0009-automations.sql";
import migration0010 from "../../migrations/projects/0010-archived.sql";
import migration0011 from "../../migrations/projects/0011-item-counts.sql";
import migration0012 from "../../migrations/projects/0012-iteration-start.sql";
import migration0013 from "../../migrations/projects/0013-iteration-title.sql";
import migration0014 from "../../migrations/projects/0014-archived-repos.sql";
import migration0015 from "../../migrations/projects/0015-open-items.sql";
import migration0016 from "../../migrations/projects/0016-archived-order.sql";
import migration0017 from "../../migrations/projects/0017-open-values.sql";
import * as ProjectsFilter from "./projects-filter.ts";
import * as Projects from "./projects.ts";

const projectsMigrations: readonly Migration[] = [
  { aspect: "projects", version: 1, name: "projects", sql: migration0001 },
  { aspect: "projects", version: 2, name: "item-ids", sql: migration0002 },
  { aspect: "projects", version: 3, name: "views", sql: migration0003 },
  {
    aspect: "projects",
    version: 4,
    name: "collaborators",
    sql: migration0004,
  },
  { aspect: "projects", version: 5, name: "workflows", sql: migration0005 },
  { aspect: "projects", version: 6, name: "template", sql: migration0006 },
  {
    aspect: "projects",
    version: 7,
    name: "no-issue-text",
    sql: migration0007,
  },
  { aspect: "projects", version: 8, name: "charts", sql: migration0008 },
  { aspect: "projects", version: 9, name: "automations", sql: migration0009 },
  { aspect: "projects", version: 10, name: "archived", sql: migration0010 },
  { aspect: "projects", version: 11, name: "item-counts", sql: migration0011 },
  {
    aspect: "projects",
    version: 12,
    name: "iteration-start",
    sql: migration0012,
  },
  {
    aspect: "projects",
    version: 13,
    name: "iteration-title",
    sql: migration0013,
  },
  {
    aspect: "projects",
    version: 14,
    name: "archived-repos",
    sql: migration0014,
  },
  { aspect: "projects", version: 15, name: "open-items", sql: migration0015 },
  {
    aspect: "projects",
    version: 16,
    name: "archived-order",
    sql: migration0016,
  },
  {
    aspect: "projects",
    version: 17,
    name: "open-values",
    sql: migration0017,
  },
];

// ---- the Project ----

type ProjectRow = {
  id: number;
  owner_id: number;
  owner_login: string;
  owner_type: "User" | "Organization";
  number: number;
  title: string;
  short_description: string | null;
  readme: string | null;
  public: number;
  closed_at: number | null;
  creator: string;
  base_role: Projects.ProjectRole | "none";
  folder: string | null;
  template: number;
  created_at: number;
  updated_at: number;
};

/** A person as stored: JSON written only by this module from a checked ProjectPerson. */
const person = (s: string): Projects.ProjectPerson =>
  JSON.parse(s) as Projects.ProjectPerson;

const projectOf = (r: ProjectRow): Projects.ProjectVal => ({
  id: r.id,
  ownerId: r.owner_id,
  ownerLogin: r.owner_login,
  ownerType: r.owner_type,
  number: r.number,
  title: r.title,
  shortDescription: r.short_description,
  readme: r.readme,
  public: r.public === 1,
  closedAt: r.closed_at,
  creator: person(r.creator),
  baseRole: r.base_role,
  folder: r.folder,
  template: r.template === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** The Project, or undefined before its construction. */
function selectProject(sql: SqlStorage): Projects.ProjectVal | undefined {
  const [row] = sql.exec<ProjectRow>("SELECT * FROM project").toArray();
  return row === undefined ? undefined : projectOf(row);
}

function insertProject(
  sql: SqlStorage,
  c: Projects.ProjectCreate,
  at: number,
): Projects.ProjectVal {
  sql.exec(
    "INSERT INTO project (id, owner_id, owner_login, owner_type, number, title, creator, base_role, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    c.id,
    c.ownerId,
    c.ownerLogin,
    c.ownerType,
    c.number,
    c.title,
    JSON.stringify(c.creator),
    // An organization's members write, so its people (and their agents) can file (PROJECTS-V2.md).
    c.ownerType === "Organization" ? "write" : "none",
    at,
    at,
  );
  const made = selectProject(sql);
  if (made === undefined) throw new Error("project row missing after insert");
  return made;
}

function updateProject(
  sql: SqlStorage,
  p: Projects.ProjectVal,
  at: number,
): void {
  sql.exec(
    "UPDATE project SET title = ?, short_description = ?, readme = ?, public = ?, closed_at = ?, folder = ?, template = ?, updated_at = ?",
    p.title,
    p.shortDescription,
    p.readme,
    p.public ? 1 : 0,
    p.closedAt,
    p.folder,
    p.template ? 1 : 0,
    at,
  );
}

function setBaseRole(
  sql: SqlStorage,
  role: Projects.ProjectRole | "none",
  at: number,
): void {
  sql.exec("UPDATE project SET base_role = ?, updated_at = ?", role, at);
}

function touchProject(sql: SqlStorage, at: number): void {
  sql.exec("UPDATE project SET updated_at = ?", at);
}

// ---- fields ----

type FieldRow = {
  field_id: number;
  name: string;
  data_type: Projects.FieldType;
  position: number;
  config: string | null;
  created_at: number;
  updated_at: number;
};

type OptionRow = {
  field_id: number;
  option_id: string;
  name: string;
  color: Projects.OptionColor;
  description: string;
  position: number;
};

type IterationRow = {
  field_id: number;
  iteration_id: string;
  title: string;
  start_date: string;
  duration: number;
};

const iterationOfRow = (i: IterationRow): Projects.FieldIteration => ({
  id: i.iteration_id,
  title: i.title,
  startDate: i.start_date,
  duration: i.duration,
});

/** The most upcoming iterations a field keeps while the object is awake, the earliest first. */
const KEPT_UPCOMING = 50;
/** The most completed iterations a field keeps while the object is awake, the latest ones. */
const KEPT_COMPLETED = 3;

/** Today as the iterations' window reads it: a UTC calendar day, `YYYY-MM-DD`. */
const today = (): string => new Date().toISOString().slice(0, 10);

/** The day after an iteration's last: it's completed from then on. */
const endOf = (it: Projects.FieldIteration): string =>
  new Date(Date.parse(it.startDate + "T00:00:00Z") + it.duration * 86_400_000)
    .toISOString()
    .slice(0, 10);

const byStart = (
  a: Projects.FieldIteration,
  b: Projects.FieldIteration,
): number =>
  a.startDate < b.startDate
    ? -1
    : a.startDate > b.startDate
      ? 1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0;

/**
 * The iterations a field keeps while the object is awake, of `all` (in startDate order) on `day`:
 * the active one (`day` within [startDate, startDate + duration)), the next KEPT_UPCOMING to start,
 * and the last KEPT_COMPLETED to end; in startDate order. The rest are read by id when an item
 * names one (fieldsNaming) or a write gives one (hasIteration).
 */
function iterationWindow(
  all: readonly Projects.FieldIteration[],
  day: string,
): Projects.FieldIteration[] {
  const keep = new Set([
    ...all.filter((i) => i.startDate <= day && day < endOf(i)),
    ...all.filter((i) => i.startDate > day).slice(0, KEPT_UPCOMING),
    ...all.filter((i) => endOf(i) <= day).slice(-KEPT_COMPLETED),
  ]);
  return all.filter((i) => keep.has(i));
}

/** The longest an iteration runs (projects-ops.ts iterationOf): one active on a day started within this many days of it. */
const MAX_ITERATION_DAYS = 98;
/**
 * The most iterations started within MAX_ITERATION_DAYS of a day that are read for its active ones:
 * iterations that don't overlap, each a day at least, number at most 98 there. Only overlapping
 * ones, which nothing refuses, could reach past it.
 */
const READ_RECENT = 100;

/** `day` less `days` days, `YYYY-MM-DD`. */
const daysBefore = (day: string, days: number): string =>
  new Date(Date.parse(day + "T00:00:00Z") - days * 86_400_000)
    .toISOString()
    .slice(0, 10);

const ITERATION_COLUMNS =
  "SELECT field_id, iteration_id, title, start_date, duration FROM field_iterations ";

/**
 * A field's window on `day` (iterationWindow's), read on field_iterations_start in its order with a
 * LIMIT, so it doesn't grow with the iterations the field has had: the next KEPT_UPCOMING to start;
 * those started in the MAX_ITERATION_DAYS up to `day` (at most READ_RECENT), which hold every one
 * active on `day`, as no iteration runs longer; and, when fewer than KEPT_COMPLETED of those have
 * ended, the latest KEPT_COMPLETED started before them (each of which has ended). Two or three reads,
 * each at most its LIMIT's rows.
 */
function keptIterationsOf(
  sql: SqlStorage,
  fieldId: number,
  day: string,
): Projects.FieldIteration[] {
  const upcoming = sql
    .exec<IterationRow>(
      ITERATION_COLUMNS +
        "WHERE field_id = ? AND start_date > ? ORDER BY start_date, iteration_id LIMIT ?",
      fieldId,
      day,
      KEPT_UPCOMING,
    )
    .toArray()
    .map(iterationOfRow);
  const since = daysBefore(day, MAX_ITERATION_DAYS);
  const recent = sql
    .exec<IterationRow>(
      ITERATION_COLUMNS +
        "WHERE field_id = ? AND start_date > ? AND start_date <= ? ORDER BY start_date, iteration_id LIMIT ?",
      fieldId,
      since,
      day,
      READ_RECENT,
    )
    .toArray()
    .map(iterationOfRow);
  const recentlyEnded = recent.filter((i) => endOf(i) <= day).length;
  const older =
    recentlyEnded >= KEPT_COMPLETED
      ? []
      : sql
          .exec<IterationRow>(
            ITERATION_COLUMNS +
              "WHERE field_id = ? AND start_date <= ? ORDER BY start_date DESC, iteration_id DESC LIMIT ?",
            fieldId,
            since,
            KEPT_COMPLETED - recentlyEnded,
          )
          .toArray()
          .map(iterationOfRow);
  return iterationWindow([...older, ...recent, ...upcoming].sort(byStart), day);
}

/**
 * The fields `rows` name, with their options (one read, whatever the count) and each iteration
 * field's kept window of iterations on `day` (two or three bounded reads per iteration field, keptIterationsOf): every
 * field's (the wake's fill, which reads every option) or one field's (fieldChanged), on the tables'
 * primary keys. A list of ids would read each id as a row besides (json_each), and an ORDER BY no
 * index gives would read each row twice (its sort's), so they're put in order here.
 */
function fieldsOf(
  sql: SqlStorage,
  rows: readonly FieldRow[],
  day: string,
): Projects.FieldVal[] {
  const [one] = rows;
  if (one === undefined) return [];
  const where = rows.length === 1 ? "WHERE field_id = ? " : "";
  const ids = rows.length === 1 ? [one.field_id] : [];
  const options = sql
    .exec<OptionRow>(
      "SELECT field_id, option_id, name, color, description, position FROM field_options " +
        where,
      ...ids,
    )
    .toArray()
    .sort((a, b) =>
      a.field_id === b.field_id
        ? a.position - b.position
        : a.field_id - b.field_id,
    );
  return rows.map((r) => {
    // Written only by insertField and setIteration, from checked numbers.
    const config =
      r.config === null
        ? null
        : (JSON.parse(r.config) as { startDay: number; duration: number });
    return {
      fieldId: r.field_id,
      name: r.name,
      dataType: r.data_type,
      position: r.position,
      options: options
        .filter((o) => o.field_id === r.field_id)
        .map((o) => ({
          id: o.option_id,
          name: o.name,
          color: o.color,
          description: o.description,
        })),
      iteration:
        config === null
          ? null
          : {
              startDay: config.startDay,
              duration: config.duration,
              iterations: keptIterationsOf(sql, r.field_id, day),
            },
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
}

/**
 * `fields` (selectFields') with the iterations `items` name that aren't in their field's kept
 * window, read in one statement on the primary key, each put in its field in startDate order. No
 * read when every one named is kept.
 */
function fieldsNaming(
  sql: SqlStorage,
  fields: readonly Projects.FieldVal[],
  items: readonly Projects.ItemVal[],
): Projects.FieldVal[] {
  const keptIds = new Map(
    fields.flatMap((f): [number, Set<string>][] =>
      f.iteration === null
        ? []
        : [[f.fieldId, new Set(f.iteration.iterations.map((i) => i.id))]],
    ),
  );
  const missing = new Map<string, readonly [number, string]>();
  for (const item of items)
    for (const v of item.values) {
      if (v.kind !== "iteration") continue;
      const ids = keptIds.get(v.fieldId);
      if (ids === undefined || ids.has(v.iterationId)) continue;
      missing.set(String(v.fieldId) + ":" + v.iterationId, [
        v.fieldId,
        v.iterationId,
      ]);
    }
  if (missing.size === 0) return [...fields];
  const found = sql
    .exec<IterationRow>(
      "SELECT fi.field_id, fi.iteration_id, fi.title, fi.start_date, fi.duration FROM json_each(?) j " +
        "JOIN field_iterations fi ON fi.field_id = json_extract(j.value, '$[0]') AND fi.iteration_id = json_extract(j.value, '$[1]')",
      JSON.stringify([...missing.values()]),
    )
    .toArray();
  return fields.map((f) => {
    const more = found.filter((r) => r.field_id === f.fieldId);
    return f.iteration === null || more.length === 0
      ? f
      : {
          ...f,
          iteration: {
            ...f.iteration,
            iterations: [
              ...f.iteration.iterations,
              ...more.map(iterationOfRow),
            ].sort(byStart),
          },
        };
  });
}

/**
 * `fields` with the iterations `filters` name by title that aren't in their field's kept window:
 * for each value of a qualifier naming an ITERATION field that isn't `@current` and the like and
 * matches no kept iteration's title (case aside), one point read on field_iterations_title. What's
 * found is put in its field in startDate order. No read when every title named is kept.
 */
function fieldsTitled(
  sql: SqlStorage,
  fields: readonly Projects.FieldVal[],
  filters: readonly (string | null)[],
): Projects.FieldVal[] {
  const missing = new Map<string, readonly [number, string]>();
  for (const filter of filters) {
    if (filter === null) continue;
    for (const t of ProjectsFilter.parse(filter)) {
      if (t.kind !== "qualifier" || t.name === "has" || t.name === "no")
        continue;
      const f = ProjectsFilter.fieldNamed(fields, t.name);
      if (f === undefined || f.iteration === null) continue;
      const kept = f.iteration.iterations;
      for (const v of t.values) {
        if (v.startsWith("@")) continue;
        const want = v.toLowerCase();
        if (kept.some((i) => i.title.toLowerCase() === want)) continue;
        missing.set(String(f.fieldId) + ":" + want, [f.fieldId, v]);
      }
    }
  }
  if (missing.size === 0) return [...fields];
  const found = [...missing.values()].flatMap(([fieldId, title]) =>
    sql
      .exec<IterationRow>(
        ITERATION_COLUMNS + "WHERE field_id = ? AND title = ? COLLATE NOCASE",
        fieldId,
        title,
      )
      .toArray()
      .map((r) => [r.field_id, iterationOfRow(r)] as const),
  );
  return fields.map((f) => {
    if (f.iteration === null) return f;
    const ids = new Set(f.iteration.iterations.map((i) => i.id));
    const more = found
      .filter(([fieldId, i]) => fieldId === f.fieldId && !ids.has(i.id))
      .map(([, i]) => i);
    return more.length === 0
      ? f
      : {
          ...f,
          iteration: {
            ...f.iteration,
            iterations: [...f.iteration.iterations, ...more].sort(byStart),
          },
        };
  });
}

/** Whether field `fieldId` holds iteration `iterationId`, kept or not: one row on the primary key. */
const hasIteration = (
  sql: SqlStorage,
  fieldId: number,
  iterationId: string,
): boolean =>
  sql
    .exec(
      "SELECT 1 FROM field_iterations WHERE field_id = ? AND iteration_id = ?",
      fieldId,
      iterationId,
    )
    .toArray().length > 0;

// ---- what the object keeps while it's awake ----
//
// Nearly every request reads the Project's fields (with their options and iterations) and its
// views: about 100 to 250 rows, before it does anything. They change only through this file's
// writes, in this object, so the object keeps them in memory from the first read until a write
// here changes them, and that write drops them, to be read again when next asked. A view
// depends on the fields (it names only those still here), so a field's change drops the views
// too. Nothing rolls back a write to these tables (no transaction holds one), so a dropped copy
// can't outlive what the table holds. Keyed by the SqlStorage the Domain holds for its life
// (projects-domain.ts): a new one, as after a restart, starts with nothing kept.

interface Kept {
  fields: readonly Projects.FieldVal[] | undefined;
  /** The day `fields` were filled on: their iterations' window is that day's (iterationWindow). */
  day: string | undefined;
  views: readonly Projects.ViewVal[] | undefined;
  /**
   * The open items with their values, by id (selectLiveItems): read whole on first ask, then kept
   * current by this file's writes to one item (insertItem, setValue, setArchived and the rest), which
   * change the copy as they change the row. A write to many items' rows at once (a field's values
   * cleared, every position renumbered) drops it, to be read again when next asked.
   */
  live: Map<number, Projects.ItemVal> | undefined;
  /** `live` in the Project's order (position, then id): sorted in memory when next asked after a change. */
  order: readonly Projects.ItemVal[] | undefined;
}

const kept = new WeakMap<SqlStorage, Kept>();

function keptOf(sql: SqlStorage): Kept {
  const k = kept.get(sql);
  if (k !== undefined) return k;
  const made: Kept = {
    fields: undefined,
    day: undefined,
    views: undefined,
    live: undefined,
    order: undefined,
  };
  kept.set(sql, made);
  return made;
}

/** A field's removal: the fields, and the views that name them, are read again. */
const fieldsChanged = (sql: SqlStorage): void => {
  kept.delete(sql);
};

/**
 * Field `fieldId` made or changed: what's kept takes it as the table now holds it (one field's
 * rows, not every field's), last if it's new. The views are read again: they name fields.
 */
function fieldChanged(sql: SqlStorage, fieldId: number): void {
  const k = kept.get(sql);
  if (k === undefined) return;
  k.views = undefined;
  if (k.fields === undefined || k.day === undefined) return;
  if (k.day !== today()) {
    // Another day's window: the fields are read again, whole, when next asked.
    k.fields = undefined;
    return;
  }
  const [now] = fieldsOf(
    sql,
    sql
      .exec<FieldRow>("SELECT * FROM fields WHERE field_id = ?", fieldId)
      .toArray(),
    k.day,
  );
  if (now === undefined) {
    k.fields = undefined;
    return;
  }
  const at = k.fields.findIndex((f) => f.fieldId === fieldId);
  k.fields =
    at === -1
      ? [...k.fields, now]
      : k.fields.map((f, i) => (i === at ? now : f));
}

/** A view changed: the views are read again. */
const viewsChanged = (sql: SqlStorage): void => {
  const k = kept.get(sql);
  if (k !== undefined) k.views = undefined;
};

/** Many items' rows or values changed at once: the open items are read again, whole, when next asked. */
const liveDropped = (sql: SqlStorage): void => {
  const k = kept.get(sql);
  if (k === undefined) return;
  k.live = undefined;
  k.order = undefined;
};

/**
 * One item as it now stands, or undefined when it's gone or archived, into the kept open items (if
 * they're kept): `change` takes the kept item, if it's there, and gives its new value.
 */
function liveChanged(
  sql: SqlStorage,
  itemId: number,
  change: (was: Projects.ItemVal | undefined) => Projects.ItemVal | undefined,
): void {
  const live = kept.get(sql)?.live;
  if (live === undefined) return;
  const was = live.get(itemId);
  const now = change(was);
  if (now === was) return;
  if (now === undefined) live.delete(itemId);
  else live.set(itemId, now);
  const k = keptOf(sql);
  // Its order changes only when it comes, goes or moves.
  if (was === undefined || now === undefined || was.position !== now.position)
    k.order = undefined;
  else if (k.order !== undefined)
    k.order = k.order.map((i) => (i.itemId === itemId ? now : i));
}

/** The Project's storage is gone (deleteAll): nothing of it is kept. */
const forget = (sql: SqlStorage): void => {
  kept.delete(sql);
};

/**
 * The fields, read once a day while the object is awake (see Kept): a new day moves each iteration
 * field's window (iterationWindow), so an object awake past midnight (UTC) reads them again.
 */
function keptFields(sql: SqlStorage): readonly Projects.FieldVal[] {
  const k = keptOf(sql);
  const day = today();
  if (k.fields !== undefined && k.day === day) return k.fields;
  const fields = fieldsOf(
    sql,
    sql
      .exec<FieldRow>("SELECT * FROM fields")
      .toArray()
      .sort((a, b) => a.position - b.position),
    day,
  );
  k.fields = fields;
  k.day = day;
  return fields;
}

/** Every field, in their order (at most MAX_FIELDS). */
function selectFields(sql: SqlStorage): Projects.FieldVal[] {
  return [...keptFields(sql)];
}

function selectField(
  sql: SqlStorage,
  fieldId: number,
): Projects.FieldVal | undefined {
  return keptFields(sql).find((f) => f.fieldId === fieldId);
}

function countFields(sql: SqlStorage): number {
  return keptFields(sql).length;
}

function fieldNamed(sql: SqlStorage, name: string): number | undefined {
  const lc = name.toLowerCase();
  return keptFields(sql).find((f) => f.name.toLowerCase() === lc)?.fieldId;
}

/** A new field, last in the list; its options and iterations as given (ids already chosen). */
function insertField(
  sql: SqlStorage,
  f: {
    readonly name: string;
    readonly dataType: Projects.FieldType;
    readonly options: readonly Projects.FieldOption[];
    readonly iteration: Projects.IterationConfig | null;
  },
  at: number,
): number {
  // Last, after the kept fields: a max over the table would read every field (fields.position has
  // no index), and a field's own read is what the kept copy is for.
  const position = Math.max(0, ...keptFields(sql).map((k) => k.position)) + 1;
  const [row] = sql
    .exec<{ field_id: number }>(
      "INSERT INTO fields (name, name_lc, data_type, position, config, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING field_id",
      f.name,
      f.name.toLowerCase(),
      f.dataType,
      position,
      f.iteration === null
        ? null
        : JSON.stringify({
            startDay: f.iteration.startDay,
            duration: f.iteration.duration,
          }),
      at,
      at,
    )
    .toArray();
  if (row === undefined) throw new Error("field insert returned no row");
  writeOptions(sql, row.field_id, f.options);
  if (f.iteration !== null) writeIterations(sql, row.field_id, f.iteration);
  fieldChanged(sql, row.field_id);
  return row.field_id;
}

function renameField(
  sql: SqlStorage,
  fieldId: number,
  name: string,
  at: number,
): void {
  sql.exec(
    "UPDATE fields SET name = ?, name_lc = ?, updated_at = ? WHERE field_id = ?",
    name,
    name.toLowerCase(),
    at,
    fieldId,
  );
  fieldChanged(sql, fieldId);
}

/** A single select's options, replaced: values naming an option no longer there are cleared. */
function setOptions(
  sql: SqlStorage,
  fieldId: number,
  options: readonly Projects.FieldOption[],
): void {
  writeOptions(sql, fieldId, options);
  fieldChanged(sql, fieldId);
}

/**
 * When one of `had`, a field's options or iterations before a write, is gone after it: the values
 * naming it go a page an alarm (fillOpenValues), and no read gives them meanwhile (valueGone).
 */
function valuesStale(
  sql: SqlStorage,
  fieldId: number,
  had: ReadonlySet<string>,
): void {
  if (had.size === 0) return;
  const has = choicesOf(sql, fieldId);
  if ([...had].every((id) => has.has(id))) return;
  sql.exec(
    "UPDATE open_fields SET stale_after = 0 WHERE field_id = ?",
    fieldId,
  );
  liveDropped(sql);
}

const PENDING = "state != 'filled' OR stale_after IS NOT NULL";

/**
 * Whether a stored value is on its way out: its field is deleted, or the option or iteration it names
 * is. Undefined when none is, nearly always: one look at open_fields' pending index.
 */
function valueGone(
  sql: SqlStorage,
): ((v: { field_id: number; text: string | null }) => boolean) | undefined {
  const stale = sql
    .exec<{ field_id: number; state: string; stale_after: number | null }>(
      "SELECT field_id, state, stale_after FROM open_fields WHERE " + PENDING,
    )
    .toArray()
    .filter((f) => f.stale_after !== null);
  if (stale.length === 0) return undefined;
  const has = new Map(
    stale.map((f) => [
      f.field_id,
      f.state === "clearing" ? new Set<string>() : choicesOf(sql, f.field_id),
    ]),
  );
  return (v) => has.get(v.field_id)?.has(v.text ?? "") === false;
}

/** The ids of a field's options or iterations, every one it holds. */
const choicesOf = (sql: SqlStorage, fieldId: number): Set<string> =>
  new Set(
    sql
      .exec<{ id: string }>(
        "SELECT option_id AS id FROM field_options WHERE field_id = ? " +
          "UNION ALL SELECT iteration_id FROM field_iterations WHERE field_id = ?",
        fieldId,
        fieldId,
      )
      .toArray()
      .map((r) => r.id),
  );

function writeOptions(
  sql: SqlStorage,
  fieldId: number,
  options: readonly Projects.FieldOption[],
): void {
  const had = choicesOf(sql, fieldId);
  sql.exec("DELETE FROM field_options WHERE field_id = ?", fieldId);
  options.forEach((o, i) =>
    sql.exec(
      "INSERT INTO field_options (field_id, option_id, name, color, description, position) VALUES (?, ?, ?, ?, ?, ?)",
      fieldId,
      o.id,
      o.name,
      o.color,
      o.description,
      i + 1,
    ),
  );
  valuesStale(sql, fieldId, had);
}

/**
 * An iteration field's settings, and its iterations as the client saw them replaced: those in the
 * kept window today (iterationWindow) and those `c` names by id go, then `c`'s are written. Any
 * other stored iteration (an older completed one the client couldn't see) stays as it is. Values
 * naming one no longer there are cleared.
 */
function setIterations(
  sql: SqlStorage,
  fieldId: number,
  c: Projects.IterationConfig,
): void {
  writeIterations(sql, fieldId, c);
  fieldChanged(sql, fieldId);
}

function writeIterations(
  sql: SqlStorage,
  fieldId: number,
  c: Projects.IterationConfig,
): void {
  sql.exec(
    "UPDATE fields SET config = ? WHERE field_id = ?",
    JSON.stringify({ startDay: c.startDay, duration: c.duration }),
    fieldId,
  );
  // What a client was shown of the field today (its kept window): only those, and the ones the patch
  // names, are replaced; every older one stays.
  const had = choicesOf(sql, fieldId);
  const seen = [
    ...new Set([
      ...keptIterationsOf(sql, fieldId, today()).map((i) => i.id),
      ...c.iterations.map((i) => i.id),
    ]),
  ];
  if (seen.length > 0)
    sql.exec(
      "DELETE FROM field_iterations WHERE field_id = ? AND iteration_id IN (SELECT value FROM json_each(?))",
      fieldId,
      JSON.stringify(seen),
    );
  for (const it of c.iterations)
    sql.exec(
      "INSERT INTO field_iterations (field_id, iteration_id, title, start_date, duration) VALUES (?, ?, ?, ?, ?)",
      fieldId,
      it.id,
      it.title,
      it.startDate,
      it.duration,
    );
  valuesStale(sql, fieldId, had);
}

function touchField(sql: SqlStorage, fieldId: number, at: number): void {
  sql.exec("UPDATE fields SET updated_at = ? WHERE field_id = ?", at, fieldId);
  fieldChanged(sql, fieldId);
}

/** How many items have a value in a field, and how many have each of its options or iterations. */
function fieldUse(sql: SqlStorage, fieldId: number): Projects.FieldUse {
  // Counted here rather than with GROUP BY, whose sort would read the rows a second time.
  let used = 0;
  const usedBy: Record<string, number> = {};
  const gone = valueGone(sql);
  for (const r of sql.exec<{ value: string | null }>(
    "SELECT CASE WHEN kind IN ('option', 'iteration') THEN text END AS value FROM item_values WHERE field_id = ? LIMIT ?",
    fieldId,
    Projects.FIELD_USE_COUNTED,
  )) {
    if (gone?.({ field_id: fieldId, text: r.value }) === true) continue;
    used += 1;
    if (r.value !== null) usedBy[r.value] = (usedBy[r.value] ?? 0) + 1;
  }
  return { used, usedBy };
}

/**
 * A field goes, and the fields after it move up. Its values go a page an alarm (fillOpenValues), and
 * no read gives them meanwhile (valueGone).
 */
function deleteField(sql: SqlStorage, fieldId: number): void {
  fieldsChanged(sql);
  const [row] = sql
    .exec<{ position: number }>(
      "DELETE FROM fields WHERE field_id = ? RETURNING position",
      fieldId,
    )
    .toArray();
  if (row === undefined) return;
  sql.exec(
    "UPDATE fields SET position = position - 1 WHERE position > ?",
    row.position,
  );
  sql.exec("DELETE FROM field_options WHERE field_id = ?", fieldId);
  sql.exec("DELETE FROM field_iterations WHERE field_id = ?", fieldId);
}

// ---- items ----

type ItemRow = {
  item_id: number;
  content_type: "Issue" | "PullRequest" | "DraftIssue";
  facts: string;
  position: number;
  archived_at: number | null;
  creator: string;
  created_at: number;
  updated_at: number;
};

type ValueRow = {
  item_id: number;
  field_id: number;
  kind: Projects.ItemValue["kind"];
  text: string | null;
  number: number | null;
};

const valueOf = (v: ValueRow): Projects.ItemValue => {
  switch (v.kind) {
    case "number":
      return { fieldId: v.field_id, kind: "number", number: v.number ?? 0 };
    case "text":
      return { fieldId: v.field_id, kind: "text", text: v.text ?? "" };
    case "date":
      return { fieldId: v.field_id, kind: "date", date: v.text ?? "" };
    case "option":
      return { fieldId: v.field_id, kind: "option", optionId: v.text ?? "" };
    case "iteration":
      return {
        fieldId: v.field_id,
        kind: "iteration",
        iterationId: v.text ?? "",
      };
  }
};

/** Items with their values (one more read, whatever the count). */
function itemsOf(
  sql: SqlStorage,
  rows: readonly ItemRow[],
): Projects.ItemVal[] {
  if (rows.length === 0) return [];
  const gone = valueGone(sql);
  const values = sql
    .exec<ValueRow>(
      "SELECT item_id, field_id, kind, text, number FROM item_values WHERE item_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(rows.map((r) => r.item_id)),
    )
    .toArray()
    .filter((v) => gone?.(v) !== true);
  return rows.map((r) => ({
    ...itemOfRow(r),
    values: values.filter((v) => v.item_id === r.item_id).map(valueOf),
  }));
}

/** An item's row as its value, less its values. */
function itemOfRow(r: ItemRow): Omit<Projects.ItemVal, "values"> {
  return {
    itemId: r.item_id,
    // Written only by insertItem and setFacts/setDraft, from checked values.
    content:
      r.content_type === "DraftIssue"
        ? {
            type: "DraftIssue",
            draft: JSON.parse(r.facts) as Projects.DraftFacts,
          }
        : {
            type: r.content_type,
            facts: JSON.parse(r.facts) as Projects.ContentFacts,
          },
    creator: person(r.creator),
    position: r.position,
    archivedAt: r.archived_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const ITEM_COLUMNS =
  "item_id, content_type, facts, position, archived_at, creator, created_at, updated_at";

const archivedWhere = (a: Projects.Archived): string =>
  a === "all"
    ? "1"
    : a === "yes"
      ? "archived_at IS NOT NULL"
      : "archived_at IS NULL";

/**
 * Every item not archived, with its values, in order: a view's grid filters, groups, sorts and sums
 * them in the object (projects-grid.ts). Read whole once while the object is awake (see Kept), at
 * open items × (1 + values set) rows, then kept current by the writes; after that, no rows.
 */
function selectLiveItems(sql: SqlStorage): Projects.ItemVal[] {
  const k = keptOf(sql);
  if (k.live === undefined) {
    k.live = new Map(readLiveItems(sql).map((i) => [i.itemId, i]));
    k.order = undefined;
  }
  if (k.order === undefined) k.order = [...k.live.values()].sort(inOrder);
  return [...k.order];
}

/** The Project's order: position, then id. */
const inOrder = (a: Projects.ItemVal, b: Projects.ItemVal): number =>
  a.position === b.position ? a.itemId - b.itemId : a.position - b.position;

/**
 * The read behind the kept open items: each open item down items_open, in order, with its values on
 * item_values' key. Rows: 2 an item (its row, and the key's step past its last value) plus 1 a value.
 * Two reads, items then values, would read each item a third time.
 */
function readLiveItems(sql: SqlStorage): Projects.ItemVal[] {
  const items: Projects.ItemVal[] = [];
  const gone = valueGone(sql);
  let at: { row: ItemRow; values: Projects.ItemValue[] } | undefined;
  const done = (): void => {
    if (at !== undefined)
      items.push({ ...itemOfRow(at.row), values: at.values });
  };
  for (const r of sql.exec<
    ItemRow & {
      field_id: number | null;
      kind: ValueRow["kind"] | null;
      text: string | null;
      number: number | null;
    }
  >(
    "SELECT i.item_id, i.content_type, i.facts, i.position, i.archived_at, i.creator, i.created_at, i.updated_at, " +
      "v.field_id, v.kind, v.text, v.number " +
      "FROM items i LEFT JOIN item_values v ON v.item_id = i.item_id " +
      "WHERE i.archived_at IS NULL ORDER BY i.position, i.item_id",
  )) {
    if (at?.row.item_id !== r.item_id) {
      done();
      at = { row: r, values: [] };
    }
    if (
      r.field_id !== null &&
      r.kind !== null &&
      gone?.({ field_id: r.field_id, text: r.text }) !== true
    )
      at.values.push(
        valueOf({
          item_id: r.item_id,
          field_id: r.field_id,
          kind: r.kind,
          text: r.text,
          number: r.number,
        }),
      );
  }
  done();
  return items;
}

/** A page of items in their order, after the cursor (`<position>:<itemId>`). */
function selectItems(
  sql: SqlStorage,
  q: {
    readonly archived: Projects.Archived;
    readonly first: number;
    readonly after:
      | { readonly position: number; readonly itemId: number }
      | undefined;
  },
): {
  readonly items: Projects.ItemVal[];
  readonly total: number;
  readonly more: boolean;
} {
  const where = archivedWhere(q.archived);
  // Down items_open, items_archived_order or items_position, from the cursor's place: a range seek,
  // so a later page reads no more than the first.
  const rows = (
    q.after === undefined
      ? sql.exec<ItemRow>(
          "SELECT " +
            ITEM_COLUMNS +
            " FROM items WHERE " +
            where +
            " ORDER BY position, item_id LIMIT ?",
          q.first + 1,
        )
      : sql.exec<ItemRow>(
          "SELECT " +
            ITEM_COLUMNS +
            " FROM items WHERE " +
            where +
            " AND (position, item_id) > (?, ?) ORDER BY position, item_id LIMIT ?",
          q.after.position,
          q.after.itemId,
          q.first + 1,
        )
  ).toArray();
  // Kept on the Project's row (migration 0011): counting here would read every item.
  const total =
    q.archived === "no"
      ? countOpenItems(sql)
      : q.archived === "all"
        ? countItems(sql)
        : countItems(sql) - countOpenItems(sql);
  return {
    items: itemsOf(sql, rows.slice(0, q.first)),
    total,
    more: rows.length > q.first,
  };
}

/** Which issue or pull request each of `itemIds` is; a draft, or no item, is left out. */
function selectContentRefs(
  sql: SqlStorage,
  itemIds: readonly number[],
): {
  readonly itemId: number;
  readonly repoId: number;
  readonly number: number;
}[] {
  return sql
    .exec<{ itemId: number; repoId: number; number: number }>(
      "SELECT item_id AS itemId, repo_id AS repoId, number FROM items " +
        "WHERE item_id IN (SELECT value FROM json_each(?)) AND repo_id IS NOT NULL",
      JSON.stringify(itemIds),
    )
    .toArray();
}

/**
 * Which of one repository's `numbers` are items here, archived or not, ascending: each found on
 * items_content, so only the ones that are items are read. `numbers` is at most a batch's (the caller
 * bounds it), bound one placeholder each: json_each would read every number asked as a row.
 */
function selectContained(
  sql: SqlStorage,
  repoId: number,
  numbers: readonly number[],
): number[] {
  if (numbers.length === 0) return [];
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM items WHERE repo_id = ? AND number IN (" +
        numbers.map(() => "?").join(", ") +
        ")",
      repoId,
      ...numbers,
    )
    .toArray()
    .map((r) => r.number)
    .sort((a, b) => a - b);
}

/**
 * The repositories of the archived items (drafts have none), at most as many as one standing call
 * takes: which of them a caller reads is asked before a search. A skip down items_archived_repo, one
 * entry a repository, in repository order: grouping every archived item would read them all, and
 * sort them besides.
 */
function selectArchivedRepos(sql: SqlStorage): number[] {
  return sql
    .exec<{ repo_id: number }>(
      "WITH RECURSIVE r(repo_id) AS (" +
        "SELECT min(repo_id) FROM items WHERE archived_at IS NOT NULL AND repo_id IS NOT NULL " +
        "UNION ALL SELECT (SELECT min(repo_id) FROM items WHERE archived_at IS NOT NULL AND repo_id IS NOT NULL AND repo_id > r.repo_id) " +
        "FROM r WHERE r.repo_id IS NOT NULL LIMIT ?" +
        ") SELECT repo_id FROM r WHERE repo_id IS NOT NULL",
      Projects.MAX_STANDING_REPOS + 1,
    )
    .toArray()
    .map((r) => r.repo_id)
    .slice(0, Projects.MAX_STANDING_REPOS);
}

/**
 * A page of the archived items, the latest archived first, after the cursor
 * (`<archivedAt>:<itemId>`). With words, only titles holding every one, and only of drafts and of
 * items in `readable`: a search, and its count, never says what an item the caller can't read is called.
 */
function selectArchived(
  sql: SqlStorage,
  q: {
    readonly words: readonly string[];
    readonly readable: readonly number[];
    readonly first: number;
    readonly after:
      | { readonly position: number; readonly itemId: number }
      | undefined;
  },
): {
  readonly items: Projects.ItemVal[];
  readonly total: number;
  readonly more: boolean;
} {
  const where =
    q.words.length === 0
      ? "archived_at IS NOT NULL"
      : "archived_at IS NOT NULL" +
        " AND (repo_id IS NULL OR repo_id IN (SELECT value FROM json_each(?)))" +
        " AND NOT EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(lower(items.title), lower(w.value)) = 0)";
  const bound =
    q.words.length === 0
      ? []
      : [JSON.stringify(q.readable), JSON.stringify(q.words)];
  const rows = sql
    .exec<ItemRow>(
      "SELECT " +
        ITEM_COLUMNS +
        " FROM items WHERE " +
        where +
        " AND (? IS NULL OR archived_at < ? OR (archived_at = ? AND item_id < ?)) ORDER BY archived_at DESC, item_id DESC LIMIT ?",
      ...bound,
      q.after === undefined ? null : 1,
      q.after?.position ?? 0,
      q.after?.position ?? 0,
      q.after?.itemId ?? 0,
      q.first + 1,
    )
    .toArray();
  const total =
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM items WHERE " + where,
        ...bound,
      )
      .toArray()[0]?.n ?? 0;
  return {
    items: itemsOf(sql, rows.slice(0, q.first)),
    total,
    more: rows.length > q.first,
  };
}

/** The items of these ids that are here, with their values. */
function selectItemsById(
  sql: SqlStorage,
  ids: readonly number[],
): Projects.ItemVal[] {
  return itemsOf(
    sql,
    sql
      .exec<ItemRow>(
        "SELECT " +
          ITEM_COLUMNS +
          " FROM items WHERE item_id IN (SELECT value FROM json_each(?))",
        JSON.stringify(ids),
      )
      .toArray()
      // In order here: no index gives these rows in it, and a sort's would read each twice.
      .sort((a, b) =>
        a.position === b.position
          ? a.item_id - b.item_id
          : a.position - b.position,
      ),
  );
}

/** An item's own row, less its values: one row, where selectItem reads its values too. */
function selectItemRow(
  sql: SqlStorage,
  itemId: number,
): Omit<Projects.ItemVal, "values"> | undefined {
  const [row] = sql
    .exec<ItemRow>(
      "SELECT " + ITEM_COLUMNS + " FROM items WHERE item_id = ?",
      itemId,
    )
    .toArray();
  return row === undefined ? undefined : itemOfRow(row);
}

/** A value as setValue stores it, as selectItem reads it back. */
function storedValue(
  fieldId: number,
  stored:
    | { readonly kind: "number"; readonly number: number }
    | {
        readonly kind: "text" | "date" | "option" | "iteration";
        readonly text: string;
      },
): Projects.ItemValue {
  return stored.kind === "number"
    ? valueOf({
        item_id: 0,
        field_id: fieldId,
        kind: "number",
        text: null,
        number: stored.number,
      })
    : valueOf({
        item_id: 0,
        field_id: fieldId,
        kind: stored.kind,
        text: stored.text,
        number: null,
      });
}

function selectItem(
  sql: SqlStorage,
  itemId: number,
): Projects.ItemVal | undefined {
  return itemsOf(
    sql,
    sql
      .exec<ItemRow>(
        "SELECT " + ITEM_COLUMNS + " FROM items WHERE item_id = ?",
        itemId,
      )
      .toArray(),
  )[0];
}

/** The first `limit` drafts not archived, in their order: what a copy takes. */
function selectDrafts(sql: SqlStorage, limit: number): Projects.ItemVal[] {
  return itemsOf(
    sql,
    sql
      .exec<ItemRow>(
        "SELECT " +
          ITEM_COLUMNS +
          " FROM items WHERE content_type = 'DraftIssue' AND archived_at IS NULL ORDER BY position, item_id LIMIT ?",
        limit,
      )
      .toArray(),
  );
}

/** The item an issue or pull request already is here, if any. */
function itemOfContent(
  sql: SqlStorage,
  repoId: number,
  number: number,
): number | undefined {
  return sql
    .exec<{ item_id: number }>(
      "SELECT item_id FROM items WHERE repo_id = ? AND number = ?",
      repoId,
      number,
    )
    .toArray()[0]?.item_id;
}

/**
 * The items of one repository's `numbers`, by number: one read, on items_content, of the ones that
 * are items. `numbers` is at most a batch's (the caller bounds it), one placeholder each.
 */
function itemsOfContent(
  sql: SqlStorage,
  repoId: number,
  numbers: readonly number[],
): Map<number, number> {
  if (numbers.length === 0) return new Map();
  return new Map(
    sql
      .exec<{ number: number; item_id: number }>(
        "SELECT number, item_id FROM items WHERE repo_id = ? AND number IN (" +
          numbers.map(() => "?").join(", ") +
          ")",
        repoId,
        ...numbers,
      )
      .toArray()
      .map((r) => [r.number, r.item_id]),
  );
}

/**
 * Its counts set from its items, every one read: for a restore, whose rows went in with counts of
 * their own as well as the triggers' (projects-restore.ts commit). Nothing else needs it.
 */
function recountItems(sql: SqlStorage): void {
  sql.exec(
    "UPDATE project SET items_all = (SELECT count(*) FROM items), " +
      "items_open = (SELECT count(*) FROM items WHERE archived_at IS NULL)",
  );
}

/**
 * Values that name a field, option or iteration that isn't here deleted, every value read: for a
 * restore, whose export may have been taken while they were going a page at a time.
 */
function dropGoneValues(sql: SqlStorage): void {
  sql.exec(
    "DELETE FROM item_values WHERE field_id NOT IN (SELECT field_id FROM fields) " +
      "OR (kind = 'option' AND (field_id, text) NOT IN (SELECT field_id, option_id FROM field_options)) " +
      "OR (kind = 'iteration' AND (field_id, text) NOT IN (SELECT field_id, iteration_id FROM field_iterations))",
  );
}

/** Its items, archived or not: kept on its row (migration 0011's triggers), one row read. */
function countItems(sql: SqlStorage): number {
  return (
    sql.exec<{ n: number }>("SELECT items_all AS n FROM project").toArray()[0]
      ?.n ?? 0
  );
}

/** Its items not archived (GitHub's items totalCount by default): kept on its row, one row read. */
function countOpenItems(sql: SqlStorage): number {
  return (
    sql.exec<{ n: number }>("SELECT items_open AS n FROM project").toArray()[0]
      ?.n ?? 0
  );
}

/** The next item id, given out once (migration 0002). */
/** `count` new items' ids at once, in order: one write, however many a batch adds. */
function takeItemIds(sql: SqlStorage, count: number): number[] {
  if (count === 0) return [];
  const [row] = sql
    .exec<{ last: number }>(
      "UPDATE item_ids SET last = last + ? WHERE one = 1 RETURNING last",
      count,
    )
    .toArray();
  if (row === undefined) throw new Error("item_ids has no row");
  return Array.from({ length: count }, (_, i) => row.last - count + 1 + i);
}

function takeItemId(sql: SqlStorage): number {
  const [row] = sql
    .exec<{ last: number }>(
      "UPDATE item_ids SET last = last + 1 WHERE one = 1 RETURNING last",
    )
    .toArray();
  if (row === undefined) throw new Error("item_ids has no row");
  return row.last;
}

/** A new item, last in order: `itemId` from takeItemId. */
function insertItem(
  sql: SqlStorage,
  itemId: number,
  c: Projects.StoredContent,
  creator: Projects.ProjectPerson,
  at: number,
): number {
  const facts = c.type === "DraftIssue" ? c.draft : c.facts;
  const [row] = sql
    .exec<{ item_id: number; position: number }>(
      "INSERT INTO items (item_id, content_type, repo_id, number, facts, title, position, creator, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, (SELECT coalesce(max(position), 0) + 1 FROM items), ?, ?, ?) RETURNING item_id, position",
      itemId,
      c.type,
      c.type === "DraftIssue" ? null : c.facts.repoId,
      c.type === "DraftIssue" ? null : c.facts.number,
      JSON.stringify(facts),
      facts.title,
      JSON.stringify(creator),
      at,
      at,
    )
    .toArray();
  if (row === undefined) throw new Error("item insert returned no row");
  const stored: ItemRow = {
    item_id: row.item_id,
    content_type: c.type,
    facts: JSON.stringify(facts),
    position: row.position,
    archived_at: null,
    creator: JSON.stringify(creator),
    created_at: at,
    updated_at: at,
  };
  liveChanged(sql, row.item_id, () => ({ ...itemOfRow(stored), values: [] }));
  return row.item_id;
}

/** A kept item as its row reads after an UPDATE of its type, facts and time: as itemOfRow would give it. */
function restated(
  was: Projects.ItemVal,
  type: ItemRow["content_type"],
  facts: Projects.ContentFacts | Projects.DraftFacts,
  at: number,
): Projects.ItemVal {
  return {
    ...itemOfRow({
      item_id: was.itemId,
      content_type: type,
      facts: JSON.stringify(facts),
      position: was.position,
      archived_at: was.archivedAt,
      creator: JSON.stringify(was.creator),
      created_at: was.createdAt,
      updated_at: at,
    }),
    values: was.values,
  };
}

/** A draft become its issue (convert): the same item, its place and values kept, now the issue's. */
function convertItem(
  sql: SqlStorage,
  itemId: number,
  f: Projects.ContentFacts,
  at: number,
): void {
  sql.exec(
    "UPDATE items SET content_type = 'Issue', repo_id = ?, number = ?, facts = ?, title = ?, updated_at = ? " +
      "WHERE item_id = ? AND content_type = 'DraftIssue'",
    f.repoId,
    f.number,
    JSON.stringify(f),
    f.title,
    at,
    itemId,
  );
  liveChanged(sql, itemId, (was) =>
    was?.content.type === "DraftIssue" ? restated(was, "Issue", f, at) : was,
  );
}

/** An issue's or pull request's facts, as told again. */
function setFacts(
  sql: SqlStorage,
  itemId: number,
  f: Projects.ContentFacts,
  at: number,
): void {
  sql.exec(
    "UPDATE items SET facts = ?, title = ?, updated_at = ? WHERE item_id = ?",
    JSON.stringify(f),
    f.title,
    at,
    itemId,
  );
  liveChanged(sql, itemId, (was) =>
    was === undefined || was.content.type === "Redacted"
      ? was
      : restated(was, was.content.type, f, at),
  );
}

function setDraft(
  sql: SqlStorage,
  itemId: number,
  d: Projects.DraftFacts,
  at: number,
): void {
  sql.exec(
    "UPDATE items SET facts = ?, title = ?, updated_at = ? WHERE item_id = ? AND content_type = 'DraftIssue'",
    JSON.stringify(d),
    d.title,
    at,
    itemId,
  );
  liveChanged(sql, itemId, (was) =>
    was?.content.type === "DraftIssue"
      ? restated(was, "DraftIssue", d, at)
      : was,
  );
}

function setArchived(
  sql: SqlStorage,
  itemId: number,
  archivedAt: number | null,
  at: number,
): void {
  sql.exec(
    "UPDATE items SET archived_at = ?, updated_at = ? WHERE item_id = ?",
    archivedAt,
    at,
    itemId,
  );
  liveChanged(sql, itemId, (was) => {
    if (archivedAt !== null) return undefined;
    if (was !== undefined) return { ...was, updatedAt: at };
    // Back from the archive: its row and values, read by its id (only while the copy is kept).
    const [back] = itemsOf(
      sql,
      sql
        .exec<ItemRow>(
          "SELECT " + ITEM_COLUMNS + " FROM items WHERE item_id = ?",
          itemId,
        )
        .toArray(),
    );
    return back;
  });
}

function touchItem(sql: SqlStorage, itemId: number, at: number): void {
  sql.exec("UPDATE items SET updated_at = ? WHERE item_id = ?", at, itemId);
  liveChanged(sql, itemId, (was) =>
    was === undefined ? was : { ...was, updatedAt: at },
  );
}

/** The least room between two items that a move halves. */
const MIN_GAP = 1e-9;
/** The items a respread takes first; each wider window is twice the last. */
const RESPREAD_ITEMS = 128;
/** The room each item must get in the first window; it rises to 1 as the window reaches them all. */
const RESPREAD_ROOM = 2 ** -20;

/**
 * Makes room around position `at`, where `moving` is about to go: the items nearest it are spread
 * evenly over the span they hold, in the same order. The window doubles until each item in it gets
 * enough room, and wider windows must give more, so a spot that keeps filling is spread wider and
 * less often (list labeling). The last window is every item, numbered from 1.
 */
function respread(sql: SqlStorage, moving: number, at: number): void {
  type Place = { item_id: number; position: number };
  const levels = Math.max(
    1,
    Math.ceil(Math.log2(Math.max(1, countItems(sql)) / RESPREAD_ITEMS)),
  );
  for (let level = 0; ; level++) {
    const side = (RESPREAD_ITEMS * 2 ** level) / 2;
    // One past the window on each side: the neighbor that bounds its span, if there is one.
    const below = sql
      .exec<Place>(
        "SELECT item_id, position FROM items WHERE position <= ? AND item_id != ? ORDER BY position DESC, item_id DESC LIMIT ?",
        at,
        moving,
        side + 1,
      )
      .toArray();
    const above = sql
      .exec<Place>(
        "SELECT item_id, position FROM items WHERE position > ? AND item_id != ? ORDER BY position, item_id LIMIT ?",
        at,
        moving,
        side + 1,
      )
      .toArray();
    const from = below.length > side ? below.pop()?.position : undefined;
    const to = above.length > side ? above.pop()?.position : undefined;
    const window = [...below.reverse(), ...above];
    const whole = from === undefined && to === undefined;
    // With an open end there's always room: a whole step for each item.
    const room =
      from !== undefined && to !== undefined
        ? (to - from) / (window.length + 1)
        : 1;
    if (!whole && room < RESPREAD_ROOM ** Math.max(0, 1 - level / levels))
      continue;
    const start =
      from ?? (to === undefined ? 0 : to - room * (window.length + 1));
    window.forEach((w, i) => {
      const position = start + room * (i + 1);
      if (position === w.position) return;
      sql.exec(
        "UPDATE items SET position = ? WHERE item_id = ?",
        position,
        w.item_id,
      );
      liveChanged(sql, w.item_id, (was) =>
        was === undefined ? was : { ...was, position },
      );
    });
    return;
  }
}

/** The most items a fill, or rows a clear, takes at a time. */
const OPEN_VALUES_PAGE = 500;

/** Whether anything is left to fill or clear: at most one row read. */
const openValuesPending = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM open_fields WHERE " + PENDING + " LIMIT 1").toArray()
    .length > 0;

/** A page of a deleted field's open_values deleted; whether it was a full one. */
function clearRows(sql: SqlStorage, fieldId: number): boolean {
  const rows = sql
    .exec<{ value: string; position: number; item_id: number }>(
      "SELECT value, position, item_id FROM open_values WHERE field_id = ? LIMIT ?",
      fieldId,
      OPEN_VALUES_PAGE,
    )
    .toArray();
  for (const r of rows)
    sql.exec(
      "DELETE FROM open_values WHERE field_id = ? AND value = ? AND position = ? AND item_id = ?",
      fieldId,
      r.value,
      r.position,
      r.item_id,
    );
  return rows.length === OPEN_VALUES_PAGE;
}

/**
 * A page of a field's item_values past rowid `after`, those not naming one of `has` deleted; whether
 * it was a full one, and then `stale_after` is its end. A value set meanwhile names one of `has`.
 */
function clearValues(
  sql: SqlStorage,
  fieldId: number,
  after: number,
  has: ReadonlySet<string>,
): boolean {
  const rows = sql
    .exec<{ id: number; text: string | null }>(
      "SELECT rowid AS id, text FROM item_values WHERE field_id = ? AND rowid > ? ORDER BY rowid LIMIT ?",
      fieldId,
      after,
      OPEN_VALUES_PAGE,
    )
    .toArray();
  for (const r of rows)
    if (!has.has(r.text ?? ""))
      sql.exec("DELETE FROM item_values WHERE rowid = ?", r.id);
  const last = rows.at(-1)?.id;
  if (rows.length < OPEN_VALUES_PAGE || last === undefined) return false;
  sql.exec(
    "UPDATE open_fields SET stale_after = ? WHERE field_id = ?",
    last,
    fieldId,
  );
  return true;
}

/**
 * One page of what one field has left: its open_values filled in from the items, the values naming a
 * removed option or iteration deleted, or, for a deleted field, all it had. A write between pages
 * keeps the rows already there (migration 0017's triggers), and the fill adds only those missing,
 * from the values as they now stand.
 */
function fillOpenValues(sql: SqlStorage): void {
  const [f] = sql
    .exec<{
      field_id: number;
      state: "filling" | "filled" | "clearing";
      after: number;
      stale_after: number | null;
    }>(
      "SELECT field_id, state, after, stale_after FROM open_fields WHERE " +
        PENDING +
        " ORDER BY field_id LIMIT 1",
    )
    .toArray();
  if (f === undefined) return;
  if (f.state === "clearing") {
    // Its rows here first: a value deleted after them has none to move.
    if (clearRows(sql, f.field_id)) return;
    if (clearValues(sql, f.field_id, f.stale_after ?? 0, new Set())) return;
    sql.exec("DELETE FROM open_value_counts WHERE field_id = ?", f.field_id);
    sql.exec("DELETE FROM open_fields WHERE field_id = ?", f.field_id);
    return;
  }
  if (f.stale_after !== null) {
    const has = choicesOf(sql, f.field_id);
    if (!clearValues(sql, f.field_id, f.stale_after, has)) {
      sql.exec(
        "UPDATE open_fields SET stale_after = NULL WHERE field_id = ?",
        f.field_id,
      );
      // The removed choices' counts, at 0 now.
      sql.exec(
        "DELETE FROM open_value_counts WHERE field_id = ? AND n = 0",
        f.field_id,
      );
    }
    return;
  }
  const ids = sql
    .exec<{ item_id: number }>(
      "SELECT item_id FROM items WHERE item_id > ? ORDER BY item_id LIMIT ?",
      f.after,
      OPEN_VALUES_PAGE,
    )
    .toArray();
  const last = ids.at(-1)?.item_id;
  if (last !== undefined)
    sql.exec(
      "INSERT OR IGNORE INTO open_values (field_id, value, position, item_id) " +
        "SELECT ?, coalesce(v.text, ''), i.position, i.item_id FROM items i " +
        "LEFT JOIN item_values v ON v.item_id = i.item_id AND v.field_id = ? " +
        "WHERE i.item_id > ? AND i.item_id <= ? AND i.archived_at IS NULL",
      f.field_id,
      f.field_id,
      f.after,
      last,
    );
  sql.exec(
    "UPDATE open_fields SET state = ?, after = ? WHERE field_id = ?",
    ids.length < OPEN_VALUES_PAGE ? "filled" : "filling",
    last ?? f.after,
    f.field_id,
  );
}

/**
 * The item moves to just after `afterId`, or to the top for undefined: halfway between its new
 * neighbors. When the gap is gone (after some thirty halvings in one place), the items around it are
 * spread out first (respread).
 */
function moveItem(
  sql: SqlStorage,
  itemId: number,
  afterId: number | undefined,
): void {
  const neighbors = (): { lo: number; hi: number } => {
    if (afterId === undefined) {
      const first =
        sql
          .exec<{ p: number | null }>(
            "SELECT min(position) AS p FROM items WHERE item_id != ?",
            itemId,
          )
          .toArray()[0]?.p ?? null;
      return { lo: (first ?? 1) - 1, hi: first ?? 1 };
    }
    const lo =
      sql
        .exec<{ position: number }>(
          "SELECT position FROM items WHERE item_id = ?",
          afterId,
        )
        .toArray()[0]?.position ?? 0;
    const hi =
      sql
        .exec<{ position: number }>(
          "SELECT position FROM items WHERE (position, item_id) > (?, ?) AND item_id != ? ORDER BY position, item_id LIMIT 1",
          lo,
          afterId,
          itemId,
        )
        .toArray()[0]?.position ?? lo + 2;
    return { lo, hi };
  };
  let { lo, hi } = neighbors();
  if (!(hi - lo > MIN_GAP)) {
    respread(sql, itemId, lo);
    ({ lo, hi } = neighbors());
  }
  const position = (lo + hi) / 2;
  sql.exec("UPDATE items SET position = ? WHERE item_id = ?", position, itemId);
  liveChanged(sql, itemId, (was) =>
    was === undefined ? was : { ...was, position },
  );
}

/**
 * The item just before `item` (at its position) in the Project's order; null when it's first. One
 * step back down items_position from the item's own place: a join comparing every item with it read
 * them all.
 */
function itemBefore(
  sql: SqlStorage,
  item: { readonly itemId: number; readonly position: number },
): number | null {
  return (
    sql
      .exec<{ item_id: number }>(
        "SELECT item_id FROM items WHERE (position, item_id) < (?, ?) ORDER BY position DESC, item_id DESC LIMIT 1",
        item.position,
        item.itemId,
      )
      .toArray()[0]?.item_id ?? null
  );
}

function deleteItem(sql: SqlStorage, itemId: number): boolean {
  const gone =
    sql
      .exec<{ item_id: number }>(
        "DELETE FROM items WHERE item_id = ? RETURNING item_id",
        itemId,
      )
      .toArray().length > 0;
  sql.exec("DELETE FROM item_values WHERE item_id = ?", itemId);
  liveChanged(sql, itemId, () => undefined);
  return gone;
}

/** One value set, or cleared (`value` undefined). */
function setValue(
  sql: SqlStorage,
  itemId: number,
  fieldId: number,
  value:
    | { readonly kind: "number"; readonly number: number }
    | {
        readonly kind: "text" | "date" | "option" | "iteration";
        readonly text: string;
      }
    | undefined,
  at: number,
): void {
  if (value === undefined) {
    sql.exec(
      "DELETE FROM item_values WHERE item_id = ? AND field_id = ?",
      itemId,
      fieldId,
    );
    liveChanged(sql, itemId, (was) =>
      was === undefined
        ? was
        : { ...was, values: was.values.filter((v) => v.fieldId !== fieldId) },
    );
    return;
  }
  sql.exec(
    "INSERT INTO item_values (item_id, field_id, kind, text, number, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (item_id, field_id) DO UPDATE SET kind = excluded.kind, text = excluded.text, number = excluded.number, updated_at = excluded.updated_at",
    itemId,
    fieldId,
    value.kind,
    value.kind === "number" ? null : value.text,
    value.kind === "number" ? value.number : null,
    at,
  );
  const stored = valueOf({
    item_id: itemId,
    field_id: fieldId,
    kind: value.kind,
    text: value.kind === "number" ? null : value.text,
    number: value.kind === "number" ? value.number : null,
  });
  liveChanged(sql, itemId, (was) => {
    if (was === undefined) return was;
    const had = was.values.findIndex((v) => v.fieldId === fieldId);
    return {
      ...was,
      values:
        had === -1
          ? [...was.values, stored]
          : was.values.map((v, i) => (i === had ? stored : v)),
    };
  });
}

// ---- views ----

type ViewRow = {
  view_id: number;
  number: number;
  name: string;
  layout: Projects.ViewLayout;
  filter: string | null;
  visible_fields: string;
  sort_by: string;
  group_by: string;
  vertical_group_by: string;
  slice_by: number | null;
  field_sums: string | null;
  roadmap: string | null;
  columns: string | null;
  position: number;
  creator: string;
  created_at: number;
  updated_at: number;
};

/**
 * A view as stored (its JSON written only by this module from checked values), less any field
 * deleted since: `fieldIds` are the Project's fields now.
 */
function viewOf(r: ViewRow, fieldIds: ReadonlySet<number>): Projects.ViewVal {
  const ids = (json: string): number[] =>
    (JSON.parse(json) as number[]).filter((id) => fieldIds.has(id));
  const roadmap =
    r.roadmap === null
      ? Projects.ROADMAP_DEFAULT
      : (JSON.parse(r.roadmap) as Projects.RoadmapSettings);
  const kept = (id: number | null): number | null =>
    id !== null && fieldIds.has(id) ? id : null;
  return {
    viewId: r.view_id,
    number: r.number,
    name: r.name,
    layout: r.layout,
    filter: r.filter,
    visibleFields: ids(r.visible_fields),
    sortBy: (JSON.parse(r.sort_by) as Projects.ViewSort[]).filter((s) =>
      fieldIds.has(s.fieldId),
    ),
    groupBy: ids(r.group_by),
    verticalGroupBy: ids(r.vertical_group_by),
    sliceBy: kept(r.slice_by),
    fieldSums: ((sums: Projects.FieldSums) => ({
      ...sums,
      fields: sums.fields.filter((id) => fieldIds.has(id)),
    }))(
      r.field_sums === null
        ? Projects.SUMS_DEFAULT
        : (JSON.parse(r.field_sums) as Projects.FieldSums),
    ),
    roadmap: {
      ...roadmap,
      startField: kept(roadmap.startField),
      targetField: kept(roadmap.targetField),
      markers: roadmap.markers.filter(
        (m) => m.kind === "milestone" || fieldIds.has(m.fieldId),
      ),
    },
    columns:
      r.columns === null
        ? Projects.COLUMNS_DEFAULT
        : (JSON.parse(r.columns) as Projects.ColumnSettings),
    position: r.position,
    creator: person(r.creator),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** The views, read once while the object is awake (see Kept). */
function keptViews(sql: SqlStorage): readonly Projects.ViewVal[] {
  const k = keptOf(sql);
  if (k.views === undefined) {
    const ids = new Set(keptFields(sql).map((f) => f.fieldId));
    k.views = sql
      .exec<ViewRow>("SELECT * FROM views ORDER BY position, view_id")
      .toArray()
      .map((r) => viewOf(r, ids));
  }
  return k.views;
}

/** Every view, in order (≤ MAX_VIEWS). */
function selectViews(sql: SqlStorage): Projects.ViewVal[] {
  return [...keptViews(sql)];
}

function selectView(
  sql: SqlStorage,
  number: number,
): Projects.ViewVal | undefined {
  return keptViews(sql).find((v) => v.number === number);
}

function countViews(sql: SqlStorage): number {
  return keptViews(sql).length;
}

/** A new view, last, numbered after every view the Project has had. */
function insertView(
  sql: SqlStorage,
  v: Omit<
    Projects.ViewVal,
    "viewId" | "number" | "position" | "createdAt" | "updatedAt"
  >,
  at: number,
): Projects.ViewVal {
  const next = sql
    .exec<{ number: number; position: number }>(
      "SELECT coalesce(max(number), 0) + 1 AS number, coalesce(max(position), 0) + 1 AS position FROM views",
    )
    .one();
  // A number is never reused: the highest a deleted view held is kept in sqlite_sequence's view_id,
  // so the number follows the larger of the two.
  const seq =
    sql
      .exec<{ seq: number }>(
        "SELECT seq FROM sqlite_sequence WHERE name = 'views'",
      )
      .toArray()[0]?.seq ?? 0;
  const number = Math.max(next.number, seq + 1);
  sql.exec(
    "INSERT INTO views (view_id, number, name, layout, filter, visible_fields, sort_by, group_by, vertical_group_by, slice_by, field_sums, roadmap, columns, position, creator, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    number,
    number,
    v.name,
    v.layout,
    v.filter,
    JSON.stringify(v.visibleFields),
    JSON.stringify(v.sortBy),
    JSON.stringify(v.groupBy),
    JSON.stringify(v.verticalGroupBy),
    v.sliceBy,
    JSON.stringify(v.fieldSums),
    JSON.stringify(v.roadmap),
    JSON.stringify(v.columns),
    next.position,
    JSON.stringify(v.creator),
    at,
    at,
  );
  viewsChanged(sql);
  const made = selectView(sql, number);
  if (made === undefined) throw new Error("view row missing after insert");
  return made;
}

function updateView(sql: SqlStorage, v: Projects.ViewVal, at: number): void {
  sql.exec(
    "UPDATE views SET name = ?, layout = ?, filter = ?, visible_fields = ?, sort_by = ?, group_by = ?, vertical_group_by = ?, slice_by = ?, field_sums = ?, roadmap = ?, columns = ?, updated_at = ? WHERE number = ?",
    v.name,
    v.layout,
    v.filter,
    JSON.stringify(v.visibleFields),
    JSON.stringify(v.sortBy),
    JSON.stringify(v.groupBy),
    JSON.stringify(v.verticalGroupBy),
    v.sliceBy,
    JSON.stringify(v.fieldSums),
    JSON.stringify(v.roadmap),
    JSON.stringify(v.columns),
    at,
    v.number,
  );
  viewsChanged(sql);
}

/**
 * Places view `number` after view `after` (first for null), numbering every view's position 1..n
 * in its new order: a Project has at most MAX_VIEWS, so the rows this touches are bounded.
 */
function moveView(sql: SqlStorage, number: number, after: number | null): void {
  const order = keptViews(sql)
    .filter((v) => v.number !== number)
    .map((v) => v.number);
  order.splice(after === null ? 0 : order.indexOf(after) + 1, 0, number);
  sql.exec(
    "UPDATE views SET position = (SELECT key + 1 FROM json_each(?) WHERE value = views.number)",
    JSON.stringify(order),
  );
  viewsChanged(sql);
}

function deleteView(sql: SqlStorage, number: number): boolean {
  viewsChanged(sql);
  return (
    sql
      .exec<{ number: number }>(
        "DELETE FROM views WHERE number = ? RETURNING number",
        number,
      )
      .toArray().length > 0
  );
}

// ---- collaborators ----

type CollaboratorRow = {
  account_id: number;
  login: string;
  type: string;
  role: string;
};

function collaboratorOf(r: CollaboratorRow): Projects.Collaborator {
  return {
    person: {
      id: r.account_id,
      login: r.login,
      type: r.type === "Bot" ? "Bot" : "User",
    },
    role: r.role === "admin" ? "admin" : r.role === "write" ? "write" : "read",
  };
}

/** The caller's own role here, if they're a collaborator. */
function selectCollaboratorRole(
  sql: SqlStorage,
  accountId: number,
): Projects.ProjectRole | undefined {
  const r = sql
    .exec<CollaboratorRow>(
      "SELECT account_id, login, type, role FROM collaborators WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  return r === undefined ? undefined : collaboratorOf(r).role;
}

/** Every collaborator, by login. */
function selectCollaborators(sql: SqlStorage): Projects.Collaborator[] {
  return (
    sql
      .exec<CollaboratorRow>(
        "SELECT account_id, login, type, role FROM collaborators",
      )
      .toArray()
      // By login here: no index gives lower(login)'s order, and a sort's would read each row twice.
      .sort((a, b) => {
        const x = a.login.toLowerCase();
        const y = b.login.toLowerCase();
        return x < y ? -1 : x > y ? 1 : 0;
      })
      .map(collaboratorOf)
  );
}

// ---- charts ----

type ChartRow = {
  number: number;
  name: string;
  layout: Projects.ChartLayout;
  x_field: number;
  group_field: number | null;
  sum_field: number | null;
  filter: string | null;
};

const chartOf = (r: ChartRow): Projects.ChartVal => ({
  number: r.number,
  name: r.name,
  layout: r.layout,
  xField: r.x_field,
  groupField: r.group_field,
  sumField: r.sum_field,
  filter: r.filter,
});

function selectCharts(sql: SqlStorage): Projects.ChartVal[] {
  return sql
    .exec<ChartRow>(
      "SELECT number, name, layout, x_field, group_field, sum_field, filter FROM charts ORDER BY number",
    )
    .toArray()
    .map(chartOf);
}

function insertChart(
  sql: SqlStorage,
  c: Projects.ChartSave,
  at: number,
): number {
  return sql
    .exec<{ number: number }>(
      "INSERT INTO charts (number, name, layout, x_field, group_field, sum_field, filter, created_at, updated_at) " +
        "VALUES ((SELECT coalesce(max(number), 0) + 1 FROM charts), ?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
      c.name,
      c.layout,
      c.xField,
      c.groupField,
      c.sumField,
      c.filter,
      at,
      at,
    )
    .one().number;
}

function updateChart(
  sql: SqlStorage,
  number: number,
  c: Projects.ChartSave,
  at: number,
): void {
  sql.exec(
    "UPDATE charts SET name = ?, layout = ?, x_field = ?, group_field = ?, sum_field = ?, filter = ?, updated_at = ? WHERE number = ?",
    c.name,
    c.layout,
    c.xField,
    c.groupField,
    c.sumField,
    c.filter,
    at,
    number,
  );
}

function deleteChart(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM charts WHERE number = ?", number);
}

function countCharts(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT count(*) AS n FROM charts").one().n;
}

// ---- workflows ----

type WorkflowRow = {
  kind: Projects.WorkflowKind;
  enabled: number;
  option_id: string | null;
  updated_at: number;
};

/** The workflows someone has changed, by kind; a kind not here runs as GitHub's default. */
function selectWorkflows(
  sql: SqlStorage,
): Map<
  Projects.WorkflowKind,
  { enabled: boolean; optionId: string | null; updatedAt: number }
> {
  return new Map(
    sql
      .exec<WorkflowRow>(
        "SELECT kind, enabled, option_id, updated_at FROM workflows",
      )
      .toArray()
      .map((r) => [
        r.kind,
        {
          enabled: r.enabled === 1,
          optionId: r.option_id,
          updatedAt: r.updated_at,
        },
      ]),
  );
}

function setWorkflow(
  sql: SqlStorage,
  kind: Projects.WorkflowKind,
  enabled: boolean,
  optionId: string | null,
  at: number,
): void {
  sql.exec(
    "INSERT INTO workflows (kind, enabled, option_id, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (kind) DO UPDATE SET enabled = excluded.enabled, option_id = excluded.option_id, " +
      "updated_at = excluded.updated_at",
    kind,
    enabled ? 1 : 0,
    optionId,
    at,
  );
}

/** Auto-archive as someone set it; undefined where nobody has. */
function selectAutoArchive(
  sql: SqlStorage,
): (Projects.AutoArchiveVal & { readonly nextAt: number | null }) | undefined {
  return sql
    .exec<{
      enabled: number;
      filter: string;
      updated_at: number;
      next_at: number | null;
    }>("SELECT enabled, filter, updated_at, next_at FROM auto_archive")
    .toArray()
    .map((r) => ({
      enabled: r.enabled === 1,
      filter: r.filter,
      updatedAt: r.updated_at,
      nextAt: r.next_at,
    }))[0];
}

/** Auto-archive set: on, it looks at once; off, not at all. */
function setAutoArchive(
  sql: SqlStorage,
  a: Projects.AutoArchiveSave,
  at: number,
): void {
  sql.exec(
    "INSERT INTO auto_archive (id, enabled, filter, updated_at, next_at) VALUES (1, ?, ?, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, filter = excluded.filter, " +
      "updated_at = excluded.updated_at, next_at = excluded.next_at",
    a.enabled ? 1 : 0,
    a.filter,
    at,
    a.enabled ? at : null,
  );
}

function setArchiveNext(sql: SqlStorage, nextAt: number): void {
  sql.exec("UPDATE auto_archive SET next_at = ?", nextAt);
}

/** The items auto-archive leaves alone: someone restored them, and its filter has matched them since. */
function selectArchiveKept(sql: SqlStorage): Set<number> {
  return new Set(
    sql
      .exec<{ item_id: number }>("SELECT item_id FROM auto_archive_kept")
      .toArray()
      .map((r) => r.item_id),
  );
}

function keepFromArchive(sql: SqlStorage, itemId: number): void {
  sql.exec(
    "INSERT INTO auto_archive_kept (item_id) VALUES (?) ON CONFLICT DO NOTHING",
    itemId,
  );
}

function dropArchiveKept(sql: SqlStorage, itemId: number): void {
  sql.exec("DELETE FROM auto_archive_kept WHERE item_id = ?", itemId);
}

type AutoAddRow = {
  number: number;
  repo_id: number;
  owner: string;
  repo: string;
  filter: string;
  enabled: number;
  by_id: number;
  by_login: string;
  by_type: Projects.ProjectPerson["type"];
  updated_at: number;
};

function selectAutoAdds(sql: SqlStorage): Projects.AutoAddVal[] {
  return sql
    .exec<AutoAddRow>(
      "SELECT number, repo_id, owner, repo, filter, enabled, by_id, by_login, by_type, updated_at FROM auto_adds ORDER BY number",
    )
    .toArray()
    .map((r) => ({
      number: r.number,
      repoId: r.repo_id,
      owner: r.owner,
      repo: r.repo,
      filter: r.filter,
      enabled: r.enabled === 1,
      by: { id: r.by_id, login: r.by_login, type: r.by_type },
      updatedAt: r.updated_at,
    }));
}

/** An auto-add made, or changed under its number. */
function putAutoAdd(
  sql: SqlStorage,
  a: Omit<Projects.AutoAddVal, "updatedAt">,
  at: number,
): void {
  sql.exec(
    "INSERT INTO auto_adds (number, repo_id, owner, repo, filter, enabled, by_id, by_login, by_type, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (number) DO UPDATE SET filter = excluded.filter, " +
      "enabled = excluded.enabled, by_id = excluded.by_id, by_login = excluded.by_login, " +
      "by_type = excluded.by_type, updated_at = excluded.updated_at",
    a.number,
    a.repoId,
    a.owner,
    a.repo,
    a.filter,
    a.enabled ? 1 : 0,
    a.by.id,
    a.by.login,
    a.by.type,
    at,
  );
}

function deleteAutoAdd(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM auto_adds WHERE number = ?", number);
}

/** Each set: a role given or changed, or "none" taking it away. */
function setCollaborators(
  sql: SqlStorage,
  sets: readonly Projects.CollaboratorSet[],
  at: number,
): void {
  for (const s of sets)
    if (s.role === "none")
      sql.exec("DELETE FROM collaborators WHERE account_id = ?", s.person.id);
    else
      sql.exec(
        "INSERT INTO collaborators (account_id, login, type, role, updated_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (account_id) DO UPDATE SET login = excluded.login, type = excluded.type, " +
          "role = excluded.role, updated_at = excluded.updated_at",
        s.person.id,
        s.person.login,
        s.person.type,
        s.role,
        at,
      );
}

export {
  selectCollaboratorRole,
  setBaseRole,
  selectCollaborators,
  setCollaborators,
  selectArchived,
  selectArchivedRepos,
  selectItemsById,
  selectLiveItems,
  countViews,
  deleteView,
  moveView,
  insertView,
  forget,
  selectView,
  selectViews,
  updateView,
  countFields,
  countItems,
  countOpenItems,
  dropGoneValues,
  fillOpenValues,
  openValuesPending,
  recountItems,
  deleteField,
  deleteItem,
  fieldNamed,
  insertField,
  insertItem,
  insertProject,
  itemBefore,
  itemOfContent,
  moveItem,
  projectsMigrations as migrations,
  renameField,
  selectField,
  selectFields,
  fieldsNaming,
  fieldsTitled,
  hasIteration,
  iterationWindow,
  selectContentRefs,
  selectContained,
  selectItem,
  selectItemRow,
  storedValue,
  selectItems,
  selectProject,
  setArchived,
  selectArchiveKept,
  keepFromArchive,
  dropArchiveKept,
  setDraft,
  setFacts,
  selectWorkflows,
  selectAutoArchive,
  setAutoArchive,
  setArchiveNext,
  selectAutoAdds,
  putAutoAdd,
  deleteAutoAdd,
  selectCharts,
  insertChart,
  updateChart,
  deleteChart,
  countCharts,
  selectDrafts,
  setWorkflow,
  convertItem,
  takeItemId,
  takeItemIds,
  itemsOfContent,
  setIterations,
  setOptions,
  setValue,
  touchField,
  fieldUse,
  touchItem,
  touchProject,
  updateProject,
};
