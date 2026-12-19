// Ported from views-ux (proposal/views-ux/1, apps/gateway/src/repo/views-file.ts).
/**
 * A project's saved views: `<issues folder>/views.yaml`, beside schema.yaml. It's an ordered list,
 * the Projects page's tabs in order, and the first is where the page opens. Each view is a name
 * plus the URL keys it fixes (design's views-ux DIRECTION §1, on the program repository):
 *
 * ```yaml
 * views:
 *   - name: Bug triage
 *     layout: table
 *     query: is:open label:bug no:assignee
 * ```
 *
 * Only `name` is required. Reading is loose, as front matter is: unknown keys are kept and ignored,
 * a bad value is a warning, and a file that doesn't read gives no views (the page shows its
 * built-in one) and a warning naming the line. Writing edits one entry in place through yaml's
 * Document, so the file keeps its comments and layout, and every write says which entry it
 * expected to find, so a save made against an older read merges per entry or refuses.
 */
import { isMap, isSeq, parseDocument, type Document } from "yaml";

export const LAYOUTS = ["board", "table", "roadmap"] as const;
export type Layout = (typeof LAYOUTS)[number];

export interface SavedView {
  name: string;
  /** The name lowercased, runs of anything else `-`: the URL's `view=`. */
  slug: string;
  layout: Layout;
  query: string;
  group?: string;
  sort?: string;
  fields?: string[];
  hide?: string[];
  /** The board's card fields hidden (`cardhide=`). */
  cardhide?: string[];
  /** The board's columns hidden, by their state; `none` for the column with none. */
  colhide?: string[];
  zoom?: string;
  /** The field a board's columns are, where it isn't the state. */
  columns?: string;
  /** The field the slice panel lists. */
  slice?: string;
  /** What a heading sums: `count`, and the schema's number fields. */
  sums?: string[];
  /** A roadmap's date fields, where they aren't `start` and `due`. */
  start?: string;
  target?: string;
  /** What a roadmap marks: date fields, and `milestone`. */
  markers?: string[];
}

export interface ViewsFile {
  views: SavedView[];
  warnings: string[];
}

/** Where no views.yaml up the tree has one: a board by state, which the first change writes down. */
export const BUILT_IN: SavedView = {
  name: "Board",
  slug: "board",
  layout: "board",
  query: "",
};

/** The most views a file holds that the page reads; the rest are a warning. */
export const VIEWS_MAX = 50;
export const NAME_MAX = 60;

export const slugOf = (name: string): string => {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "view" : slug;
};

const str = (v: unknown): string | undefined =>
  typeof v === "string"
    ? v.trim()
    : typeof v === "number"
      ? String(v)
      : undefined;
const list = (v: unknown): string[] | undefined =>
  Array.isArray(v)
    ? v.map(str).filter((x): x is string => x !== undefined && x !== "")
    : typeof v === "string"
      ? v
          .split(",")
          .map((x) => x.trim())
          .filter((x) => x !== "")
      : undefined;

/** One entry as written, made a view; undefined (and a warning) where it has no usable name. */
function viewOf(
  raw: unknown,
  i: number,
  warnings: string[],
): SavedView | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push(`View ${i + 1} isn't a mapping (name:, layout:, query:).`);
    return undefined;
  }
  const o = raw as Record<string, unknown>;
  const name = str(o["name"]);
  if (name === undefined || name === "") {
    warnings.push(`View ${i + 1} has no name.`);
    return undefined;
  }
  const lay = str(o["layout"])?.toLowerCase();
  const layout: Layout =
    lay === undefined || lay === ""
      ? "board"
      : (LAYOUTS as readonly string[]).includes(lay)
        ? (lay as Layout)
        : lay === "list"
          ? "table"
          : "board";
  if (
    lay !== undefined &&
    lay !== "" &&
    lay !== "list" &&
    !(LAYOUTS as readonly string[]).includes(lay)
  )
    warnings.push(
      `${name}: layout ${lay} isn't board, table or roadmap, so it's a board.`,
    );
  const v: SavedView = {
    name: name.slice(0, NAME_MAX),
    slug: slugOf(name),
    layout,
    query: str(o["query"]) ?? "",
  };
  const group = str(o["group"]);
  const sort = str(o["sort"]);
  const fields = list(o["fields"]);
  const hide = list(o["hide"]);
  const cardhide = list(o["cardhide"]);
  const colhide = list(o["colhide"]);
  const zoom = str(o["zoom"]);
  if (group !== undefined && group !== "") v.group = group;
  if (sort !== undefined && sort !== "") v.sort = sort;
  if (fields !== undefined) v.fields = fields;
  if (hide !== undefined && hide.length > 0) v.hide = hide;
  if (cardhide !== undefined && cardhide.length > 0) v.cardhide = cardhide;
  if (colhide !== undefined && colhide.length > 0) v.colhide = colhide;
  if (zoom !== undefined && zoom !== "") v.zoom = zoom;
  for (const key of ["columns", "slice", "start", "target"] as const) {
    const s = str(o[key]);
    if (s !== undefined && s !== "") v[key] = s;
  }
  const sums = list(o["sums"]);
  const markers = list(o["markers"]);
  if (sums !== undefined) v.sums = sums;
  if (markers !== undefined && markers.length > 0) v.markers = markers;
  return v;
}

/** Read views.yaml's text. Never throws: what doesn't read is a warning. */
export function parseViews(text: string): ViewsFile {
  const warnings: string[] = [];
  const doc = parseDocument(text, { prettyErrors: true });
  if (doc.errors.length > 0) {
    const e = doc.errors[0]!;
    const line = e.linePos?.[0]?.line;
    return {
      views: [],
      warnings: [
        `views.yaml doesn't read as YAML${line !== undefined ? ` at line ${line}` : ""}: ${e.message.split("\n")[0]}`,
      ],
    };
  }
  const js: unknown = doc.toJS();
  const items: unknown = Array.isArray(js)
    ? js
    : js !== null && typeof js === "object"
      ? (js as Record<string, unknown>)["views"]
      : undefined;
  if (!Array.isArray(items))
    return {
      views: [],
      warnings:
        js === null || js === undefined
          ? []
          : ["views.yaml has no views: list."],
    };
  const views: SavedView[] = [];
  const seen = new Set<string>();
  items.slice(0, VIEWS_MAX).forEach((raw, i) => {
    const v = viewOf(raw, i, warnings);
    if (v === undefined) return;
    if (seen.has(v.slug))
      warnings.push(
        `${v.name}: another view's name gives the same link (view=${v.slug}), so only the first opens by it.`,
      );
    seen.add(v.slug);
    views.push(v);
  });
  if (items.length > VIEWS_MAX)
    warnings.push(
      `views.yaml has ${items.length} views; the page shows the first ${VIEWS_MAX}.`,
    );
  return { views, warnings };
}

/** The keys a view's settings are written under, in the order they're written. */
const VIEW_KEYS = [
  "layout",
  "query",
  "group",
  "sort",
  "fields",
  "hide",
  "cardhide",
  "colhide",
  "zoom",
  "columns",
  "slice",
  "sums",
  "start",
  "target",
  "markers",
] as const;

/** A view as it's written: its keys in a fixed order, defaults left out, so the file stays short. */
export function entryOf(v: Omit<SavedView, "slug">): Record<string, unknown> {
  const e: Record<string, unknown> = { name: v.name };
  if (v.layout !== "board") e["layout"] = v.layout;
  if (v.query !== "") e["query"] = v.query;
  if (v.group !== undefined) e["group"] = v.group;
  if (v.sort !== undefined) e["sort"] = v.sort;
  if (v.fields !== undefined) e["fields"] = v.fields;
  if (v.hide !== undefined && v.hide.length > 0) e["hide"] = v.hide;
  if (v.cardhide !== undefined && v.cardhide.length > 0)
    e["cardhide"] = v.cardhide;
  if (v.colhide !== undefined && v.colhide.length > 0) e["colhide"] = v.colhide;
  if (v.zoom !== undefined) e["zoom"] = v.zoom;
  if (v.columns !== undefined) e["columns"] = v.columns;
  if (v.slice !== undefined) e["slice"] = v.slice;
  if (v.sums !== undefined) e["sums"] = v.sums;
  if (v.start !== undefined) e["start"] = v.start;
  if (v.target !== undefined) e["target"] = v.target;
  if (v.markers !== undefined && v.markers.length > 0) e["markers"] = v.markers;
  return e;
}

/** Do two views say the same thing (names aside)? */
export function sameView(
  a: Omit<SavedView, "slug" | "name">,
  b: Omit<SavedView, "slug" | "name">,
): boolean {
  const k = (v: Omit<SavedView, "slug" | "name">) =>
    JSON.stringify(entryOf({ ...v, name: "" }));
  return k(a) === k(b);
}

/**
 * One change to the file. Each names the view it acts on as it was read (`name`, and for a save
 * its saved settings as `was`), so a write against a newer file than the page read applies only
 * when that view is as it was.
 */
export type ViewOp =
  | {
      op: "save";
      name: string;
      was: Omit<SavedView, "slug" | "name">;
      view: Omit<SavedView, "slug" | "name">;
    }
  | { op: "add"; view: Omit<SavedView, "slug">; after: string | null }
  | { op: "rename"; name: string; to: string }
  | { op: "move"; name: string; by: -1 | 1 }
  /** Puts the view after another by name, or first for null: a tab dragged any distance. */
  | { op: "place"; name: string; after: string | null }
  | { op: "delete"; name: string };

export type Written =
  | { text: string; message: string; slug: string }
  | { refused: string; kind: "conflict" | "invalid" };

const STARTER =
  "# The tabs on this project's Projects page, in order; the first is where it opens.\n# A view's query is the filter box's text.\nviews: []\n";

/** The views list in a document, made a block sequence under `views:` if the file has none. */
function seqOf(
  doc: Document,
): ReturnType<Document["createNode"]> & { items: unknown[] } {
  const root = doc.contents;
  if (isSeq(root)) return root as never;
  if (!isMap(root)) {
    doc.contents = doc.createNode({ views: [] }) as never;
  }
  let seq = doc.getIn(["views"], true);
  if (!isSeq(seq)) {
    doc.setIn(["views"], doc.createNode([]));
    seq = doc.getIn(["views"], true);
  }
  (seq as { flow?: boolean }).flow = false;
  return seq as never;
}

/**
 * Apply one change to views.yaml's text (null: no file yet, so it starts one, keeping `inherited`
 * as its first views when a project writes its own over its parent's). Refuses a name that's
 * taken, a view that isn't there, and a save whose view changed since it was read.
 */
export function writeViews(
  text: string | null,
  change: ViewOp,
  inherited: SavedView[] = [],
): Written {
  const doc = parseDocument(text ?? STARTER);
  if (doc.errors.length > 0)
    return {
      refused:
        "views.yaml doesn't read as YAML, so it can't be changed here. Fix it in the file.",
      kind: "invalid",
    };
  const seq = seqOf(doc);
  if (text === null)
    for (const v of inherited) seq.items.push(doc.createNode(entryOf(v)));
  // Aligned with the sequence's items, so an entry that doesn't read keeps its place.
  const at: (SavedView | undefined)[] = seq.items.map((n, i) =>
    viewOf((n as { toJSON?: () => unknown }).toJSON?.() ?? n, i, []),
  );
  const current = at.filter((v): v is SavedView => v !== undefined);
  const idx = (name: string) =>
    at.findIndex(
      (v) => v !== undefined && v.name.toLowerCase() === name.toLowerCase(),
    );
  const taken = (name: string, except?: string) =>
    current.some(
      (v) =>
        v.slug === slugOf(name) &&
        v.name.toLowerCase() !== except?.toLowerCase(),
    );
  const named = (name: string) => {
    const n = name.trim().replace(/\s+/g, " ");
    return n === ""
      ? "Give the view a name."
      : n.length > NAME_MAX
        ? `A view's name is at most ${NAME_MAX} characters.`
        : undefined;
  };
  const gone = (name: string): Written => ({
    refused: `${name} isn't in views.yaml now: someone renamed or deleted it since you looked.`,
    kind: "conflict",
  });
  const out = (message: string, slug: string): Written => ({
    text: doc.toString({ flowCollectionPadding: false, lineWidth: 0 }),
    message,
    slug,
  });
  switch (change.op) {
    case "save": {
      const i = idx(change.name);
      if (i < 0) return gone(change.name);
      if (!sameView(at[i]!, change.was))
        return {
          refused: `${change.name} was changed by someone else since you opened it.`,
          kind: "conflict",
        };
      // Key by key in place, so the entry keeps its comments and any keys this page doesn't know.
      const node = seq.items[i];
      if (!isMap(node))
        return {
          refused: "views.yaml changed shape since you looked.",
          kind: "conflict",
        };
      const entry = entryOf({ ...change.view, name: at[i]!.name });
      for (const key of VIEW_KEYS) {
        if (key in entry) node.set(key, doc.createNode(entry[key]));
        else node.delete(key);
      }
      return out(`Save view: ${at[i]!.name}`, at[i]!.slug);
    }
    case "add": {
      const why = named(change.view.name);
      if (why !== undefined) return { refused: why, kind: "invalid" };
      const name = change.view.name.trim().replace(/\s+/g, " ");
      if (taken(name))
        return {
          refused: `There's a view named ${name} already.`,
          kind: "invalid",
        };
      if (current.length >= VIEWS_MAX)
        return {
          refused: `views.yaml holds ${VIEWS_MAX} views at most.`,
          kind: "invalid",
        };
      const where = change.after === null ? -1 : idx(change.after);
      seq.items.splice(
        where < 0 ? seq.items.length : where + 1,
        0,
        doc.createNode(entryOf({ ...change.view, name })),
      );
      return out(`Add view: ${name}`, slugOf(name));
    }
    case "rename": {
      const i = idx(change.name);
      if (i < 0) return gone(change.name);
      const why = named(change.to);
      if (why !== undefined) return { refused: why, kind: "invalid" };
      const to = change.to.trim().replace(/\s+/g, " ");
      if (taken(to, change.name))
        return {
          refused: `There's a view named ${to} already.`,
          kind: "invalid",
        };
      doc.setIn(isSeq(doc.contents) ? [i, "name"] : ["views", i, "name"], to);
      return out(`Rename view: ${at[i]!.name} to ${to}`, slugOf(to));
    }
    case "move": {
      const i = idx(change.name);
      if (i < 0) return gone(change.name);
      // The next readable view that way: an entry that doesn't read isn't a tab, so it isn't a step.
      let j = i + change.by;
      while (j >= 0 && j < at.length && at[j] === undefined) j += change.by;
      if (j < 0 || j >= at.length)
        return {
          refused: `${at[i]!.name} is already ${change.by < 0 ? "first" : "last"}.`,
          kind: "invalid",
        };
      const [node] = seq.items.splice(i, 1);
      seq.items.splice(j, 0, node);
      return out(
        `Move view ${change.by < 0 ? "left" : "right"}: ${at[i]!.name}`,
        at[i]!.slug,
      );
    }
    case "place": {
      const i = idx(change.name);
      if (i < 0) return gone(change.name);
      const { after } = change;
      if (after !== null && idx(after) < 0) return gone(after);
      const name = at[i]!.name;
      if (after?.toLowerCase() === name.toLowerCase())
        return { refused: `${name} can't go after itself.`, kind: "invalid" };
      const [node] = seq.items.splice(i, 1);
      const rest = at.toSpliced(i, 1);
      const to =
        after === null
          ? 0
          : rest.findIndex(
              (v) => v?.name.toLowerCase() === after.toLowerCase(),
            ) + 1;
      seq.items.splice(to, 0, node);
      return out(`Move view: ${name}`, at[i]!.slug);
    }
    case "delete": {
      const i = idx(change.name);
      if (i < 0) return gone(change.name);
      if (current.length === 1)
        return {
          refused:
            "A project keeps at least one view. Add another before deleting this one.",
          kind: "invalid",
        };
      const name = at[i]!.name;
      seq.items.splice(i, 1);
      return out(
        `Delete view: ${name}`,
        current.find((v) => v.name !== name)!.slug,
      );
    }
  }
}
