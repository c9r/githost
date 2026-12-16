// An issue folder's schema (docs/api/record.md "Issue schemas"; program product notebooks
// conversations-2026-12-13.md, "Issue schemas and the board"). The file is `<issues folder>/schema.yaml`
// (`schema.yml` and `schema.json` read too, in that order), plain JSON Schema. The engine indexes it
// beside the issues (kind `issue_schema`, its text in `body`), so a push that changes it changes it
// in the same diff. A project without one uses its parent project's, up to the root's; without any,
// the documented default. The nearest file that reads wins whole; one that doesn't read is a warning,
// and the next one up applies. Loose: front matter outside the schema is surfaced, never refused.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isMap, isScalar, parseDocument, parse as parseYaml } from "yaml";

/**
 * The default, byte for byte as docs/api/record.md shows it (test/issue-schema.test.ts holds them
 * equal): what applies without a file, and what "write it out" commits.
 */
const DEFAULT_SCHEMA_TEXT = `$schema: https://json-schema.org/draft/2020-12/schema
# An issue's front matter. A board's columns are state's values, in order; the last is closed.
# Keys and values outside this file are fine: githost suggests adding them, never refuses them.
type: object
properties:
  state:
    enum: [todo, doing, done]
  rank:
    type: number
  assignees:
    type: array
    items:
      type: string
  labels:
    type: array
    items:
      type: string
  parent:
    # The issue this one is part of: a path resolved like a Markdown link from this file
    # (a leading / is the repository's root). Its children's states roll up to it.
    type: string
  due:
    # The date someone needs the work by (2026-12-20), not a plan for when it happens. An open
    # issue past it is past due; a date never reorders a board.
    type: string
    format: date
  start:
    # When the work begins (2026-12-14): with due, its span on a roadmap.
    type: string
    format: date
  estimate:
    # How big it is, in whatever the team counts. Every number field is summed in each column.
    type: number
`;

/** The schema file names, in the order one is chosen when a folder holds several. */
const SCHEMA_NAMES = ["schema.yaml", "schema.yml", "schema.json"];

type JsonObject = { [k: string]: unknown };

const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A schema file's text as JSON Schema: an object, or why it isn't one. */
function parseSchema(
  path: string,
  text: string,
): { schema: JsonObject } | { error: string } {
  let v: unknown;
  try {
    v = path.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
  } catch (e) {
    return {
      error: (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "",
    };
  }
  return isObject(v) ? { schema: v } : { error: "not a mapping of keywords" };
}

/** A column's look and limit (`x-githost: {columns: {<value>: {color, description, limit}}}`). */
interface ColumnLook {
  readonly color: string | null;
  readonly description: string | null;
  /** A soft limit: the board shows the count over it, and never refuses a card. */
  readonly limit: number | null;
}

/** The colors a column may name; the page draws each from its palette. */
const COLUMN_COLORS = [
  "gray",
  "blue",
  "green",
  "yellow",
  "orange",
  "red",
  "pink",
  "purple",
] as const;

/** Number fields summed, at most (each one more SUM in the board's one query). */
const SUMS_MAX = 5;

/** `x-githost.columns`, read loosely: what doesn't fit is a warning, and that part is left out. */
function looksOf(
  x: JsonObject,
  values: readonly string[] | undefined,
  warn: (w: string) => void,
): ReadonlyMap<string, ColumnLook> {
  const out = new Map<string, ColumnLook>();
  const cols = x["columns"];
  if (cols === undefined) return out;
  if (!isObject(cols)) {
    warn("x-githost.columns isn't a mapping of columns: it's ignored");
    return out;
  }
  for (const [value, v] of Object.entries(cols)) {
    if (!isObject(v)) {
      warn(`x-githost.columns.${value} isn't a mapping: it's ignored`);
      continue;
    }
    if (values !== undefined && !values.includes(value))
      warn(`x-githost.columns.${value} isn't one of the states: it's ignored`);
    const color = v["color"];
    const description = v["description"];
    const limit = v["limit"];
    const okColor =
      typeof color === "string" &&
      (COLUMN_COLORS as readonly string[]).includes(color);
    if (color !== undefined && !okColor)
      warn(
        `x-githost.columns.${value}.color is one of ${COLUMN_COLORS.join(", ")}`,
      );
    const okLimit =
      typeof limit === "number" && Number.isInteger(limit) && limit > 0;
    if (limit !== undefined && !okLimit)
      warn(`x-githost.columns.${value}.limit is a whole number above 0`);
    out.set(value, {
      color: okColor ? color : null,
      description:
        typeof description === "string" && description.trim() !== ""
          ? description.trim().slice(0, 280)
          : null,
      limit: okLimit ? limit : null,
    });
  }
  return out;
}

/**
 * The state, rank, parent, due and start keys (`x-githost: {state, rank, parent, due, start}`, else
 * their own names), the state's values, the number fields summed, and the columns' looks.
 */
function keysOf(
  schema: JsonObject,
  warn: (w: string) => void = () => undefined,
): {
  state: string;
  rank: string;
  parent: string;
  due: string;
  start: string;
  values: string[] | undefined;
  sums: string[];
  looks: ReadonlyMap<string, ColumnLook>;
} {
  const x = isObject(schema["x-githost"]) ? schema["x-githost"] : {};
  const name = (v: unknown, d: string) =>
    typeof v === "string" && v !== "" ? v : d;
  const state = name(x["state"], "state");
  const props = isObject(schema["properties"]) ? schema["properties"] : {};
  const s = props[state];
  const e = isObject(s) ? s["enum"] : undefined;
  const values = Array.isArray(e)
    ? [
        ...new Set(
          e.map((v) =>
            typeof v === "string" ? v : typeof v === "number" ? String(v) : "",
          ),
        ),
      ].filter((v) => v !== "")
    : undefined;
  const rank = name(x["rank"], "rank");
  const parent = name(x["parent"], "parent");
  const due = name(x["due"], "due");
  const start = name(x["start"], "start");
  // Every number field but the keys the board reads for itself, in the order the schema lists them.
  const own = [state, rank, parent, due, start];
  const numbers = Object.entries(props)
    .filter(
      ([k, p]) =>
        !own.includes(k) &&
        isObject(p) &&
        (p["type"] === "number" || p["type"] === "integer"),
    )
    .map(([k]) => k);
  if (numbers.length > SUMS_MAX)
    warn(
      `the schema has ${String(numbers.length)} number fields: the first ${String(SUMS_MAX)} are summed`,
    );
  return {
    state,
    rank,
    parent,
    due,
    start,
    values,
    sums: numbers.slice(0, SUMS_MAX),
    looks: looksOf(x, values, warn),
  };
}

const DEFAULT = parseSchema("schema.yaml", DEFAULT_SCHEMA_TEXT);

/** A project's schema, as a board reads it: its source and keys, and the state's values (the last is closed). */
interface IssueSchema {
  /** The file it was read from, or "default". */
  readonly source: string;
  /** Its text: the file's, or the default's. */
  readonly text: string;
  /** Where the asked project's own file goes: `<its issue folder>/schema.yaml`. */
  readonly writeTo: string;
  readonly state: {
    readonly key: string;
    readonly values: readonly string[];
    readonly closed: string | null;
  };
  readonly rank: string;
  readonly parent: string;
  readonly due: string;
  readonly start: string;
  /** The number fields each column sums. */
  readonly sums: readonly string[];
  /** Each column's look and limit, by state value. */
  readonly looks: ReadonlyMap<string, ColumnLook>;
  /** Files that didn't read, or more than one file in a folder. */
  readonly warnings: readonly string[];
}

/** The folder a project's issues live in (`issues:` relative to each project). */
function issueFolder(project: string, issues: string): string {
  return project === "" ? issues : `${project}/${issues}`;
}

/** A project and each project above it, nearest first (the record's own project tree). */
function chain(sql: SqlStorage, project: string): string[] {
  const out = [project];
  let at = project;
  for (let i = 0; i < 64 && at !== ""; i++) {
    const p = sql
      .exec<{ parent: string | null }>(
        "SELECT parent FROM record_projects WHERE path = ?",
        at,
      )
      .toArray()[0]?.parent;
    at = p ?? "";
    out.push(at);
  }
  return [...new Set(out)];
}

/**
 * A project's schema: the nearest schema file up its project tree that reads, else the default.
 * One indexed read per project above it (at most 64).
 */
function effectiveSchema(
  sql: SqlStorage,
  project: string,
  issues: string,
): IssueSchema {
  const warnings: string[] = [];
  const writeTo = issueFolder(project, issues) + "/schema.yaml";
  for (const p of chain(sql, project)) {
    const folder = issueFolder(p, issues);
    const files = sql
      .exec<{ path: string; body: string; body_truncated: number }>(
        "SELECT path, body, body_truncated FROM record_files WHERE kind = 'issue_schema' AND project = ?",
        p,
      )
      .toArray()
      .filter((f) => f.path.slice(0, f.path.lastIndexOf("/")) === folder)
      .sort(
        (a, b) =>
          SCHEMA_NAMES.indexOf(a.path.slice(folder.length + 1)) -
          SCHEMA_NAMES.indexOf(b.path.slice(folder.length + 1)),
      );
    const [first, ...rest] = files;
    if (first === undefined) continue;
    if (rest.length > 0)
      warnings.push(
        `${folder} holds ${String(files.length)} schema files: ${first.path} is read, ${rest.map((f) => f.path).join(" and ")} ignored`,
      );
    const r =
      first.body_truncated !== 0
        ? { error: "over 64 KiB" }
        : parseSchema(first.path, first.body);
    if ("error" in r) {
      warnings.push(
        `${first.path} doesn't read as a schema (${r.error}): the next one up applies`,
      );
      continue;
    }
    const k = keysOf(r.schema, (w) => warnings.push(first.path + ": " + w));
    if (k.values === undefined)
      warnings.push(
        `${first.path} has no enum for ${k.state}: the board has only its "No state" column`,
      );
    const values = k.values ?? [];
    return {
      source: first.path,
      text: first.body,
      writeTo,
      state: { key: k.state, values, closed: values.at(-1) ?? null },
      rank: k.rank,
      parent: k.parent,
      due: k.due,
      start: k.start,
      sums: k.sums,
      looks: k.looks,
      warnings,
    };
  }
  const k = keysOf("error" in DEFAULT ? {} : DEFAULT.schema);
  const values = k.values ?? [];
  return {
    source: "default",
    text: DEFAULT_SCHEMA_TEXT,
    writeTo,
    state: { key: k.state, values, closed: values.at(-1) ?? null },
    rank: k.rank,
    parent: k.parent,
    due: k.due,
    start: k.start,
    sums: k.sums,
    looks: k.looks,
    warnings,
  };
}

export type { ColumnLook, IssueSchema, JsonObject };
/**
 * The schema file a project's columns are written to: the file it reads when that's directly in its
 * own issue folder, else a new schema.yaml there.
 */
function columnsFile(
  project: string,
  issues: string,
  schema: Pick<IssueSchema, "source" | "writeTo">,
): string {
  const own = issueFolder(project, issues) + "/";
  return schema.source.startsWith(own) &&
    !schema.source.slice(own.length).includes("/")
    ? schema.source
    : schema.writeTo;
}

/**
 * A schema file's text with `key`'s values set to `values` (the board's columns, in order), every
 * other line as it was: YAML keeps its comments and layout, the list written in flow style as the
 * default writes it; JSON is rewritten with two-space indents. A rename also moves the column's look
 * (`x-githost.columns.<from>`) to its new name. Undefined when the text doesn't read.
 */
function withStates(
  path: string,
  text: string,
  key: string,
  values: readonly string[],
  renamed?: { readonly from: string; readonly to: string },
): string | undefined {
  if (path.endsWith(".json")) {
    const r = parseSchema(path, text);
    if ("error" in r) return undefined;
    const props = isObject(r.schema["properties"])
      ? r.schema["properties"]
      : {};
    const prop = isObject(props[key]) ? props[key] : {};
    const schema: JsonObject = {
      ...r.schema,
      properties: { ...props, [key]: { ...prop, enum: [...values] } },
    };
    const x = r.schema["x-githost"];
    const cols = isObject(x) ? x["columns"] : undefined;
    if (renamed !== undefined && isObject(x) && isObject(cols))
      schema["x-githost"] = {
        ...x,
        // A leftover look under the new name (not a state until now) gives way to the column's own.
        columns: Object.fromEntries(
          Object.entries(cols).flatMap(([k, v]) =>
            k === renamed.to ? [] : [[k === renamed.from ? renamed.to : k, v]],
          ),
        ),
      };
    return JSON.stringify(schema, null, 2) + "\n";
  }
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isObject(doc.toJS())) return undefined;
  doc.setIn(
    ["properties", key, "enum"],
    doc.createNode([...values], { flow: true }),
  );
  const cols = doc.getIn(["x-githost", "columns"]);
  if (renamed !== undefined && isMap(cols)) {
    // Keys compared as text: YAML reads `1:` as a number. A leftover look under the new name gives
    // way to the column's own, so the map never holds the key twice.
    const named = (it: (typeof cols.items)[number], name: string) =>
      isScalar(it.key) && String(it.key.value) === name;
    cols.items = cols.items.filter((it) => !named(it, renamed.to));
    const pair = cols.items.find((it) => named(it, renamed.from));
    if (pair !== undefined && isScalar(pair.key)) pair.key.value = renamed.to;
  }
  return doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
}

/**
 * A schema file's text with column `column`'s look (`x-githost.columns.<column>`) changed: each
 * detail `set` names set, null clearing it, and the column's entry gone once it holds nothing;
 * `set` null removes the entry (a deleted column). Every other line as it was, as withStates keeps
 * them. Undefined when the text doesn't read.
 */
function withLook(
  path: string,
  text: string,
  column: string,
  set: {
    readonly color?: string | null;
    readonly description?: string | null;
    readonly limit?: number | null;
  } | null,
): string | undefined {
  const changes = Object.entries(set ?? {});
  if (path.endsWith(".json")) {
    const r = parseSchema(path, text);
    if ("error" in r) return undefined;
    const x = isObject(r.schema["x-githost"]) ? r.schema["x-githost"] : {};
    const cols = isObject(x["columns"]) ? x["columns"] : {};
    const was = isObject(cols[column]) ? cols[column] : {};
    const look: JsonObject = { ...was };
    for (const [k, v] of changes)
      if (v === null) delete look[k];
      else look[k] = v;
    const { [column]: _, ...rest } = cols;
    const columns =
      set === null || Object.keys(look).length === 0
        ? rest
        : { ...cols, [column]: look };
    if (set === null && !(column in cols)) return text;
    return (
      JSON.stringify({ ...r.schema, "x-githost": { ...x, columns } }, null, 2) +
      "\n"
    );
  }
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isObject(doc.toJS())) return undefined;
  const cols = doc.getIn(["x-githost", "columns"]);
  // Keys compared as text: YAML reads `1:` as a number.
  const pair = isMap(cols)
    ? cols.items.find(
        (it) => isScalar(it.key) && String(it.key.value) === column,
      )
    : undefined;
  if (set === null) {
    if (isMap(cols) && pair !== undefined)
      cols.items = cols.items.filter((it) => it !== pair);
  } else {
    const key =
      pair !== undefined && isScalar(pair.key) ? pair.key.value : column;
    for (const [k, v] of changes)
      if (v === null) doc.deleteIn(["x-githost", "columns", key, k]);
      else doc.setIn(["x-githost", "columns", key, k], v);
    const look = doc.getIn(["x-githost", "columns", key]);
    if (isMap(look) && look.items.length === 0)
      doc.deleteIn(["x-githost", "columns", key]);
  }
  return doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
}

/**
 * GitHub's two words, as a board reads them where its schema doesn't list them: `open` is the first
 * state that isn't the closed one, `closed` the closed one. Keyed lowercase. Anyone coming from
 * GitHub writes them, and a column of their own would split one state in two.
 */
function aliasesOf(state: {
  readonly values: readonly string[];
  readonly closed: string | null;
}): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  const has = (w: string) => state.values.some((v) => v.toLowerCase() === w);
  const first = state.values.find((v) => v !== state.closed);
  if (!has("open") && first !== undefined) out["open"] = first;
  if (!has("closed") && state.closed !== null) out["closed"] = state.closed;
  return out;
}

/** The column a state value goes in: the value where the schema lists it, else its alias, else null. */
function columnOf(
  raw: string | null,
  listed: readonly string[],
  aliases: Readonly<Record<string, string>>,
): string | null {
  if (raw === null) return null;
  if (listed.includes(raw)) return raw;
  return aliases[raw.toLowerCase()] ?? null;
}

/** At most this many schema files below a project are read for their states (statesBelow). */
const SCHEMAS_BELOW = 64;

/**
 * The states that projects below `project` list in schema files of their own, under the same state
 * key, in path order and then each schema's order, leaving out those `own` lists. Their issues'
 * states are the board's own, as old main's board took them: columns like the page's, never
 * "unlisted" and never suggested to add. One bounded read of the repo object's own index
 * (SCHEMAS_BELOW files, inside the board's one call, no subrequest). Past SCHEMAS_BELOW, in path
 * order, a schema's states aren't read, so a state only those list counts as unlisted: the honest
 * fallback, a column still, marked as one this board doesn't list.
 */
function statesBelow(
  sql: SqlStorage,
  project: string,
  key: string,
  own: readonly string[],
): string[] {
  const files = sql
    .exec<{ path: string; body: string; body_truncated: number }>(
      "SELECT path, body, body_truncated FROM record_files WHERE kind = 'issue_schema' AND project > ? AND project < ? ORDER BY path LIMIT ?",
      project === "" ? "" : project + "/",
      project === "" ? "\u{10FFFF}" : project + "0",
      SCHEMAS_BELOW,
    )
    .toArray();
  const out: string[] = [];
  for (const f of files) {
    if (f.body_truncated !== 0) continue;
    const r = parseSchema(f.path, f.body);
    if ("error" in r) continue;
    const k = keysOf(r.schema);
    if (k.state !== key) continue;
    for (const v of k.values ?? [])
      if (!own.includes(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

export {
  aliasesOf,
  chain,
  columnOf,
  statesBelow,
  COLUMN_COLORS,
  withLook,
  DEFAULT_SCHEMA_TEXT,
  columnsFile,
  effectiveSchema,
  issueFolder,
  parseSchema,
  withStates,
};
