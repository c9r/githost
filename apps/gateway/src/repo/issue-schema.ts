// An issue folder's schema (docs/api/record.md "Issue schemas"; program product notebooks
// conversations-2026-12-13.md, "Issue schemas and the board"). The file is `<issues folder>/schema.yaml`
// (`schema.yml` and `schema.json` read too, in that order), plain JSON Schema. The engine indexes it
// beside the issues (kind `issue_schema`, its text in `body`), so a push that changes it changes it
// in the same diff. A project without one uses its parent project's, up to the root's; without any,
// the documented default. The nearest file that reads wins whole; one that doesn't read is a warning,
// and the next one up applies. Loose: front matter outside the schema is surfaced, never refused.
import type { SqlStorage } from "@cloudflare/workers-types";
import { parse as parseYaml, parseDocument, stringify as yamlOf } from "yaml";

/**
 * The default, byte for byte as docs/api/record.md shows it (test/issue-schema.test.ts holds them
 * equal): what applies without a file, and what "write it out" commits.
 */
export const DEFAULT_SCHEMA_TEXT = `$schema: https://json-schema.org/draft/2020-12/schema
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
    # The issue this one is part of: a path resolved like a Markdown link from this file, or
    # when nothing is there, from the repository's top (a leading / is always the top). Its
    # children's states roll up to it.
    type: string
  due:
    # The date someone needs the work by (2026-12-20), not a plan for when it happens. An open
    # issue past it is past due; a date never reorders a board.
    type: string
    format: date
`;

/** The schema file names, in the order one is chosen when a folder holds several. */
export const SCHEMA_NAMES = ["schema.yaml", "schema.yml", "schema.json"];

export type JsonObject = { [k: string]: unknown };

export type IssueSchema = {
  /** The schema, as JSON. */
  schema: JsonObject;
  /** The file it was read from, or "default", or ".githost/config (deprecated)" for an old `board:`. */
  source: string;
  /** Its text: the file's, or the default's bytes, to commit as they are. */
  text: string;
  /** Where to write it to make it this project's own file: `<issues folder>/schema.yaml`. */
  write_to: string;
  /** The key a board groups by, its values in order (the columns), and the closed one (the last). */
  state: { key: string; values: string[]; closed: string | null };
  /** The key cards are ordered by, compared as numbers, lower first. */
  rank: string;
  /** The key naming an issue's parent (`x-githost: {parent}`, else `parent`). */
  parent: string;
  /** The key naming the date it's needed by (`x-githost: {due}`, else `due`). */
  due: string;
  /** Files that didn't read, or more than one file in a folder. */
  warnings: string[];
};

const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A schema file's text as JSON Schema: an object, or why it isn't one. */
export function parseSchema(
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

/** The state, rank, parent and due keys (`x-githost: {state, rank, parent, due}`, else their own names) and the state's values. */
function keysOf(schema: JsonObject): {
  state: string;
  rank: string;
  parent: string;
  due: string;
  values: string[] | undefined;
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
  return {
    state,
    rank: name(x["rank"], "rank"),
    parent: name(x["parent"], "parent"),
    due: name(x["due"], "due"),
    values,
  };
}

const DEFAULT = parseSchema("schema.yaml", DEFAULT_SCHEMA_TEXT) as {
  schema: JsonObject;
};

/** The folder a project's issues live in (`issues:` relative to each project). */
export function issueFolder(project: string, issues: string): string {
  return project === "" ? issues : `${project}/${issues}`;
}

/** The projects a project's schema is looked for in, nearest first: itself, then each project above it, up to the root. */
function chain(sql: SqlStorage, project: string): string[] {
  const out = [project];
  // Parents are the record's own (record_projects.parent): the project tree, not directories.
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
 * A project's schema: the nearest file up its project tree that reads, else an old `board:`
 * config's columns (deprecated), else the default. One indexed read per project above it.
 */
export function effectiveSchema(
  sql: SqlStorage,
  project: string,
  issues: string,
  board: { column: string; order: string; columns: string[] } | undefined,
): IssueSchema {
  const warnings: string[] = [];
  const write_to = `${issueFolder(project, issues)}/schema.yaml`;
  for (const p of chain(sql, project)) {
    const folder = issueFolder(p, issues);
    const files = sql
      .exec<{ path: string; body: string }>(
        "SELECT path, body FROM record_issues WHERE kind = 'issue_schema' AND project = ?",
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
        `${folder} holds ${files.length} schema files: ${first.path} is read, ${rest.map((f) => f.path).join(" and ")} ignored`,
      );
    // A body cut at its cap ends with U+0000 (record.ts put): over 64 KiB, it isn't read.
    const r = first.body.endsWith("\u0000")
      ? { error: "over 64 KiB" }
      : parseSchema(first.path, first.body);
    if ("error" in r) {
      warnings.push(
        `${first.path} doesn't read as a schema (${r.error}): the next one up applies`,
      );
      continue;
    }
    const k = keysOf(r.schema);
    if (k.values === undefined)
      warnings.push(
        `${first.path} has no enum for ${k.state}: the board has only its "No state" column`,
      );
    const values = k.values ?? [];
    return {
      schema: r.schema,
      source: first.path,
      text: first.body,
      write_to,
      state: { key: k.state, values, closed: values.at(-1) ?? null },
      rank: k.rank,
      parent: k.parent,
      due: k.due,
      warnings,
    };
  }
  const k = keysOf(DEFAULT.schema);
  if (board !== undefined) {
    // The old form, read until v0.8.0 where no file applies: `columns` are the state's values
    // (the default's without them), and `column` and `order` its keys.
    const columns = board.columns.length > 0 ? board.columns : (k.values ?? []);
    const schema: JsonObject = {
      ...DEFAULT.schema,
      properties: {
        ...(DEFAULT.schema["properties"] as JsonObject),
        [board.column]: { enum: columns },
      },
      ...(board.column !== "state" || board.order !== "rank"
        ? { "x-githost": { state: board.column, rank: board.order } }
        : {}),
    };
    return {
      schema,
      source: ".githost/config (deprecated)",
      // Written out, it keeps the board's columns: the default with them as the state's values.
      text: yamlOf(schema, { flowCollectionPadding: false }),
      write_to,
      state: {
        key: board.column,
        values: columns,
        closed: columns.at(-1) ?? null,
      },
      rank: board.order,
      parent: k.parent,
      due: k.due,
      warnings,
    };
  }
  const values = k.values ?? [];
  return {
    schema: DEFAULT.schema,
    source: "default",
    text: DEFAULT_SCHEMA_TEXT,
    write_to,
    state: { key: k.state, values, closed: values.at(-1) ?? null },
    rank: k.rank,
    parent: k.parent,
    due: k.due,
    warnings,
  };
}

/**
 * A `parent:` value resolved like a Markdown link from the issue file at `from`: relative to its
 * folder, a leading `/` from the repository's root, `.` and `..` followed, a `#fragment` dropped.
 * Undefined when it leaves the repository or names no Markdown file.
 */
export function resolveParent(from: string, value: string): string | undefined {
  const v = value.trim().replace(/#.*$/, "");
  if (v === "" || /^[a-z][a-z0-9+.-]*:/i.test(v)) return undefined;
  const base = v.startsWith("/") ? [] : from.split("/").slice(0, -1);
  const out = [...base];
  for (const seg of v.replace(/^\/+/, "").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return undefined;
      out.pop();
    } else out.push(seg);
  }
  const path = out.join("/");
  return path.endsWith(".md") ? path : undefined;
}

/** The colors a column can be, by name: the page draws each with its own token, in both themes. */
export const COLUMN_COLORS = [
  "gray",
  "blue",
  "green",
  "yellow",
  "orange",
  "red",
  "pink",
  "purple",
] as const;
export type ColumnColor = (typeof COLUMN_COLORS)[number];

/**
 * What a column says besides its name, kept beside the state's enum as `x-columns` (JSON Schema
 * ignores `x-` keywords): its color, a line on what it holds, and how many issues it should hold at
 * most. A limit never refuses a card; the board shows when a column is over it.
 */
export type ColumnDetails = {
  color: ColumnColor | null;
  description: string | null;
  limit: number | null;
};

const isColor = (v: unknown): v is ColumnColor =>
  typeof v === "string" && (COLUMN_COLORS as readonly string[]).includes(v);

/** One column's details as written, or null where it says nothing that reads. */
function detailsOf(v: unknown): ColumnDetails | null {
  if (!isObject(v)) return null;
  const d = v["description"];
  const l = v["limit"];
  const out: ColumnDetails = {
    color: isColor(v["color"]) ? v["color"] : null,
    description:
      typeof d === "string" && d.trim() !== ""
        ? d.trim().replace(/\s+/g, " ").slice(0, 200)
        : null,
    limit:
      typeof l === "number" && Number.isInteger(l) && l > 0 && l <= 10000
        ? l
        : null,
  };
  return out.color === null && out.description === null && out.limit === null
    ? null
    : out;
}

/** Each column's details (`properties.<key>.x-columns`), by its value; a value without any is absent. */
export function columnDetails(
  schema: JsonObject,
  key: string,
): Map<string, ColumnDetails> {
  const props = isObject(schema["properties"]) ? schema["properties"] : {};
  const prop = props[key];
  const x = isObject(prop) ? prop["x-columns"] : undefined;
  const out = new Map<string, ColumnDetails>();
  if (!isObject(x)) return out;
  for (const [value, v] of Object.entries(x)) {
    const d = detailsOf(v);
    if (d !== null) out.set(value, d);
  }
  return out;
}

/** A column's details as written: only what it says, in a fixed order. */
const written = (d: ColumnDetails): JsonObject => ({
  ...(d.color !== null ? { color: d.color } : {}),
  ...(d.description !== null ? { description: d.description } : {}),
  ...(d.limit !== null ? { limit: d.limit } : {}),
});

/**
 * A schema file's text with `key`'s values set to `values` (the board's columns, in order), every
 * other line as it was: YAML keeps its comments and layout, the list written in flow style as the
 * default writes it; JSON is rewritten with two-space indents. Undefined when the text doesn't read.
 *
 * With `details`, the columns' `x-columns` are written too, each column's on one line, in the
 * columns' order; a column without any is left out, and so is `x-columns` when none has any.
 */
export function withStates(
  path: string,
  text: string,
  key: string,
  values: string[],
  details?: Map<string, ColumnDetails>,
): string | undefined {
  const entries =
    details === undefined
      ? undefined
      : values.flatMap((v): [string, JsonObject][] => {
          const d = details.get(v);
          return d !== undefined && detailsOf(written(d)) !== null
            ? [[v, written(d)]]
            : [];
        });
  if (path.endsWith(".json")) {
    const r = parseSchema(path, text);
    if ("error" in r) return undefined;
    const props = isObject(r.schema["properties"])
      ? r.schema["properties"]
      : {};
    const { ["x-columns"]: was, ...prop } = isObject(props[key])
      ? props[key]
      : {};
    const columns =
      entries === undefined
        ? was
        : entries.length > 0
          ? Object.fromEntries(entries)
          : undefined;
    const schema = {
      ...r.schema,
      properties: {
        ...props,
        [key]: {
          ...prop,
          enum: values,
          ...(columns !== undefined ? { "x-columns": columns } : {}),
        },
      },
    };
    return `${JSON.stringify(schema, null, 2)}\n`;
  }
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isObject(doc.toJS())) return undefined;
  const list = doc.createNode(values, { flow: true });
  doc.setIn(["properties", key, "enum"], list);
  if (entries !== undefined) {
    if (entries.length === 0) doc.deleteIn(["properties", key, "x-columns"]);
    else {
      const map = doc.createNode({});
      for (const [v, d] of entries)
        map.add(doc.createPair(v, doc.createNode(d, { flow: true })));
      doc.setIn(["properties", key, "x-columns"], map);
    }
  }
  return doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
}
