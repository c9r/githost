// An issue folder's schema (docs/api/record.md "Issue schemas"; program product notebooks
// conversations-2026-12-13.md, "Issue schemas and the board"). The file is `<issues folder>/schema.yaml`
// (`schema.yml` and `schema.json` read too, in that order), plain JSON Schema. The engine indexes it
// beside the issues (kind `issue_schema`, its text in `body`), so a push that changes it changes it
// in the same diff. A project without one uses its parent project's, up to the root's; without any,
// the documented default. The nearest file that reads wins whole; one that doesn't read is a warning,
// and the next one up applies. Loose: front matter outside the schema is surfaced, never refused.
import type { SqlStorage } from "@cloudflare/workers-types";
import { parseDocument, parse as parseYaml } from "yaml";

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
    const k = keysOf(r.schema);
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
    warnings,
  };
}

export type { IssueSchema, JsonObject };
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
 * default writes it; JSON is rewritten with two-space indents. Undefined when the text doesn't read.
 */
function withStates(
  path: string,
  text: string,
  key: string,
  values: readonly string[],
): string | undefined {
  if (path.endsWith(".json")) {
    const r = parseSchema(path, text);
    if ("error" in r) return undefined;
    const props = isObject(r.schema["properties"])
      ? r.schema["properties"]
      : {};
    const prop = isObject(props[key]) ? props[key] : {};
    const schema = {
      ...r.schema,
      properties: { ...props, [key]: { ...prop, enum: [...values] } },
    };
    return JSON.stringify(schema, null, 2) + "\n";
  }
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isObject(doc.toJS())) return undefined;
  doc.setIn(
    ["properties", key, "enum"],
    doc.createNode([...values], { flow: true }),
  );
  return doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
}

export {
  DEFAULT_SCHEMA_TEXT,
  columnsFile,
  effectiveSchema,
  issueFolder,
  parseSchema,
  withStates,
};
