// The Project Domain's request bodies and queries, read into its contract's types (projects.ts)
// without casts: a body that doesn't fit is a 400 `contract`. The fronts turn GitHub's shapes into
// these; what GitHub would answer 422 for (a blank title, an unknown option) the ops decide.
import { HttpError } from "@githost/lib/http-error";
import type * as Issues from "../issues/issues.ts";
import * as Projects from "./projects.ts";

type Json = Readonly<Record<string, unknown>>;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

function str(v: unknown, name: string): string {
  return typeof v === "string" ? v : contract(name + " must be a string");
}

function strOrNull(v: unknown, name: string): string | null {
  return v === undefined || v === null ? null : str(v, name);
}

function boolOrNull(v: unknown, name: string): boolean | null {
  if (v === undefined || v === null) return null;
  return typeof v === "boolean" ? v : contract(name + " must be true or false");
}

function countOrNull(v: unknown, name: string): number | null {
  if (v === undefined || v === null) return null;
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : contract(name + " must be a number");
}

function id(v: unknown, name: string): number {
  return isId(v) ? v : contract(name + " must be an id");
}

function person(v: unknown): Projects.ProjectPerson {
  if (!isObject(v)) return contract("creator must be an object");
  const t = v["type"];
  if (t !== "User" && t !== "Organization" && t !== "Bot")
    return contract("creator.type must be User, Organization or Bot");
  return {
    id: id(v["id"], "creator.id"),
    login: str(v["login"], "creator.login"),
    type: t,
  };
}

function parseCreate(b: Json): Projects.ProjectCreate {
  const ownerType = b["ownerType"];
  if (ownerType !== "User" && ownerType !== "Organization")
    return contract("ownerType must be User or Organization");
  return {
    id: id(b["id"], "id"),
    ownerId: id(b["ownerId"], "ownerId"),
    ownerLogin: str(b["ownerLogin"], "ownerLogin"),
    ownerType,
    number: id(b["number"], "number"),
    title: str(b["title"], "title"),
    creator: person(b["creator"]),
    template:
      b["template"] === undefined || b["template"] === null
        ? null
        : template(b["template"]),
  };
}

const list = (v: unknown, name: string): unknown[] =>
  Array.isArray(v) ? v : contract(name + " must be a list");

const KINDS = new Set<string>(Projects.WORKFLOWS.map((w) => w.kind));

/** A copy's template (Projects.ProjectTemplate), as its source Project read it and the Tenant passed it on. */
function template(v: unknown): Projects.ProjectTemplate {
  if (!isObject(v)) return contract("template must be an object");
  return {
    shortDescription: strOrNull(v["shortDescription"], "shortDescription"),
    readme: strOrNull(v["readme"], "readme"),
    status: options(v["status"]),
    builtIn: list(v["builtIn"] ?? [], "template.builtIn").map((f) => {
      if (!isObject(f)) return contract("a built-in field must be an object");
      return {
        fieldId: id(f["fieldId"], "a built-in's fieldId"),
        name: str(f["name"], "a built-in's name"),
      };
    }),
    fields: list(v["fields"], "template.fields").map((f) => {
      if (!isObject(f)) return contract("a template field must be an object");
      const dataType = f["dataType"];
      if (typeof dataType !== "string" || !CUSTOM.has(dataType))
        return contract("a template field's dataType must be a custom field's");
      return {
        fieldId: id(f["fieldId"], "a template field's fieldId"),
        name: str(f["name"], "a template field's name"),
        dataType: Projects.CUSTOM_TYPES.find((t) => t === dataType) ?? "TEXT",
        options: options(f["options"]) ?? [],
        iteration: iteration(f["iteration"]),
      };
    }),
    views: list(v["views"], "template.views").map((w) => {
      if (!isObject(w)) return contract("a template view must be an object");
      return {
        name: str(w["name"], "a template view's name"),
        layout: layoutOf(w["layout"]),
        filter: strOrNull(w["filter"], "a template view's filter"),
        visibleFields: ids(w["visibleFields"] ?? [], "visibleFields"),
        sortBy: sorts(w["sortBy"] ?? []),
        groupBy: ids(w["groupBy"] ?? [], "groupBy"),
        verticalGroupBy: ids(w["verticalGroupBy"] ?? [], "verticalGroupBy"),
        sliceBy: idOrNull(w["sliceBy"], "sliceBy"),
        fieldSums: fieldSums(w["fieldSums"] ?? {}),
        roadmap: roadmap(w["roadmap"] ?? { ...Projects.ROADMAP_DEFAULT }),
        columns: columns(w["columns"] ?? {}),
      };
    }),
    workflows: list(v["workflows"], "template.workflows").map((w) => {
      if (!isObject(w))
        return contract("a template workflow must be an object");
      const kind = w["kind"];
      if (typeof kind !== "string" || !KINDS.has(kind))
        return contract("a template workflow's kind isn't a workflow");
      return {
        kind:
          Projects.WORKFLOWS.find((x) => x.kind === kind)?.kind ??
          "item_closed",
        enabled: boolOrNull(w["enabled"], "enabled") ?? false,
        optionId: strOrNull(w["optionId"], "optionId"),
      };
    }),
    autoArchive:
      v["autoArchive"] === undefined || v["autoArchive"] === null
        ? null
        : isObject(v["autoArchive"])
          ? parseAutoArchive(v["autoArchive"])
          : contract("template.autoArchive must be an object"),
    drafts: list(v["drafts"], "template.drafts")
      .slice(0, Projects.MAX_COPIED_DRAFTS)
      .map((d) => {
        if (!isObject(d)) return contract("a template draft must be an object");
        return {
          title: str(d["title"], "a draft's title"),
          body: strOrNull(d["body"], "a draft's body") ?? "",
          values: list(d["values"] ?? [], "a draft's values").map((x) => {
            if (!isObject(x)) return contract("a value must be an object");
            return {
              fieldId: id(x["fieldId"], "a value's fieldId"),
              value: value(x["value"]),
            };
          }),
        };
      }),
  };
}

function parseCopy(b: Json): Projects.ProjectCopy {
  return {
    ownerId: id(b["ownerId"], "ownerId"),
    ownerLogin: str(b["ownerLogin"], "ownerLogin"),
    title: str(b["title"], "title"),
    includeDrafts: boolOrNull(b["includeDrafts"], "includeDrafts") ?? false,
  };
}

function parsePatch(b: Json): Projects.ProjectPatch {
  return {
    title: strOrNull(b["title"], "title"),
    shortDescription: strOrNull(b["shortDescription"], "shortDescription"),
    readme: strOrNull(b["readme"], "readme"),
    readmeWas: strOrNull(b["readmeWas"], "readmeWas"),
    public: boolOrNull(b["public"], "public"),
    closed: boolOrNull(b["closed"], "closed"),
    template: boolOrNull(b["template"], "template"),
  };
}

const COLORS = new Set<string>(Projects.COLORS);
const CUSTOM = new Set<string>(Projects.CUSTOM_TYPES);

function option(v: unknown): Projects.OptionSave {
  if (!isObject(v)) return contract("an option must be an object");
  const color = v["color"] ?? "GRAY";
  if (typeof color !== "string" || !COLORS.has(color))
    return contract(
      "an option's color must be one of " + Projects.COLORS.join(", "),
    );
  return {
    id: strOrNull(v["id"], "option id"),
    name: str(v["name"], "option name"),
    // Narrowed by the set of GitHub's colors just above.
    color: color as Projects.OptionColor,
    description: strOrNull(v["description"], "option description") ?? "",
  };
}

function options(v: unknown): Projects.OptionSave[] | null {
  if (v === undefined || v === null) return null;
  return Array.isArray(v) ? v.map(option) : contract("options must be a list");
}

/** PATCH /fields/:id/option: an option whole, its id among them. */
function parseOptionPatch(b: Json): Projects.OptionPatch {
  const o = option(b);
  return { ...o, id: o.id ?? contract("id must name an option") };
}

function iteration(v: unknown): Projects.IterationSave | null {
  if (v === undefined || v === null) return null;
  if (!isObject(v)) return contract("iteration must be an object");
  const its = v["iterations"] ?? [];
  if (!Array.isArray(its)) return contract("iterations must be a list");
  const duration = v["duration"];
  if (typeof duration !== "number")
    return contract("duration must be a number");
  return {
    startDate: str(v["startDate"], "startDate"),
    duration,
    iterations: its.map((it: unknown) => {
      if (!isObject(it)) return contract("an iteration must be an object");
      const d = it["duration"];
      if (typeof d !== "number")
        return contract("an iteration's duration must be a number");
      return {
        id: strOrNull(it["id"], "iteration id"),
        title: str(it["title"], "iteration title"),
        startDate: str(it["startDate"], "iteration startDate"),
        duration: d,
      };
    }),
  };
}

function parseFieldCreate(b: Json): Projects.FieldCreate {
  const dataType = b["dataType"];
  if (typeof dataType !== "string" || !CUSTOM.has(dataType))
    return contract(
      "dataType must be one of " + Projects.CUSTOM_TYPES.join(", "),
    );
  return {
    name: str(b["name"], "name"),
    // Narrowed by the set of creatable types just above.
    dataType: dataType as Projects.CustomFieldType,
    options: options(b["options"]) ?? [],
    iteration: iteration(b["iteration"]),
  };
}

function parseFieldPatch(b: Json): Projects.FieldPatch {
  return {
    name: strOrNull(b["name"], "name"),
    options: options(b["options"]),
    iteration: iteration(b["iteration"]),
    expectUpdatedAt: countOrNull(b["expectUpdatedAt"], "expectUpdatedAt"),
  };
}

function parseItemsQuery(url: URL): Projects.ItemsQuery {
  const a = url.searchParams.get("archived") ?? "no";
  if (a !== "no" && a !== "yes" && a !== "all")
    return contract("archived must be no, yes or all");
  const f = url.searchParams.get("first");
  const first = f === null ? 30 : Number(f);
  if (!Number.isSafeInteger(first) || first < 0)
    return contract("first must be a count");
  return {
    archived: a,
    first,
    after: url.searchParams.get("after") ?? undefined,
    texts: url.searchParams.get("texts") === "1",
  };
}

/** GET /items/texts: `items`, comma-separated ids, at most a page's. */
function parseTextItems(url: URL): number[] {
  const raw = url.searchParams.get("items") ?? "";
  const ids = raw === "" ? [] : raw.split(",").map(Number);
  if (ids.length > Projects.MAX_PAGE || !ids.every(Number.isSafeInteger))
    return contract(`items takes at most ${String(Projects.MAX_PAGE)} ids`);
  return ids;
}

/** GET /items/contains: `repoId` and `numbers`, comma-separated, at most MAX_BATCH_ADD. */
function parseContains(url: URL): {
  readonly repoId: number;
  readonly numbers: number[];
} {
  const repoId = Number(url.searchParams.get("repoId"));
  const raw = url.searchParams.get("numbers") ?? "";
  const numbers = raw === "" ? [] : raw.split(",").map(Number);
  if (!Number.isSafeInteger(repoId) || repoId <= 0)
    return contract("repoId is a repository's id");
  if (
    numbers.length > Projects.MAX_BATCH_ADD ||
    !numbers.every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return contract(
      `numbers takes at most ${String(Projects.MAX_BATCH_ADD)} issue numbers`,
    );
  return { repoId, numbers: [...new Set(numbers)] };
}

/** The most words an archive's search holds, as many as a title of them could need. */
const MAX_WORDS = 20;

/** GET /archive: `?query` words of a title, `?first`, `?after`. */
function parseArchiveQuery(url: URL): Projects.ArchiveQuery {
  const { first, after } = parseItemsQuery(url);
  const words = (url.searchParams.get("query") ?? "")
    .slice(0, Projects.MAX_TITLE)
    .split(/\s+/)
    .filter((w) => w !== "");
  return { words: words.slice(0, MAX_WORDS), first, after };
}

/** POST /archive. */
function parseArchiveSet(b: Json): Projects.ArchiveSet {
  const items = b["items"];
  if (
    !Array.isArray(items) ||
    items.length === 0 ||
    items.length > Projects.MAX_PAGE
  )
    return contract(
      "items must be a list of 1 to " + String(Projects.MAX_PAGE),
    );
  const archived = boolOrNull(b["archived"], "archived");
  if (archived === null) return contract("archived must be true or false");
  return {
    items: items.map((v: unknown) => id(v, "each item")),
    archived,
  };
}

function parseItemsAdd(b: Json): Projects.ItemsAdd {
  const ns = b["numbers"];
  if (
    !Array.isArray(ns) ||
    ns.length === 0 ||
    ns.length > Projects.MAX_BATCH_ADD
  )
    return contract(
      "numbers must be a list of 1 to " + String(Projects.MAX_BATCH_ADD),
    );
  const vs = b["values"] ?? [];
  if (!Array.isArray(vs) || vs.length > 50)
    return contract("values must be a list of at most 50");
  return {
    repoId: id(b["repoId"], "repoId"),
    owner: str(b["owner"], "owner"),
    repo: str(b["repo"], "repo"),
    numbers: ns.map((n: unknown) => id(n, "each number")),
    values: vs.map((v: unknown) => {
      if (!isObject(v)) return contract("each value must be an object");
      return { fieldId: id(v["fieldId"], "fieldId"), value: value(v["value"]) };
    }),
  };
}

function parseItemAdd(b: Json): Projects.ItemAdd {
  return {
    repoId: id(b["repoId"], "repoId"),
    owner: str(b["owner"], "owner"),
    repo: str(b["repo"], "repo"),
    number: id(b["number"], "number"),
  };
}

/**
 * An issue as its Repo sent it (Issues.Val, as IssuesClient.get reads one): the facts an item copies
 * checked here; the rest is the Repo's own JSON, on repo's own signed claim.
 */
function isIssueVal(v: unknown): v is Issues.Val {
  return (
    isObject(v) &&
    isId(v["number"]) &&
    typeof v["isPull"] === "boolean" &&
    typeof v["title"] === "string" &&
    typeof v["body"] === "string" &&
    (v["state"] === "open" || v["state"] === "closed") &&
    Array.isArray(v["labels"]) &&
    Array.isArray(v["assignees"]) &&
    isObject(v["author"]) &&
    isObject(v["subIssues"]) &&
    isObject(v["dependencies"]) &&
    typeof v["createdAt"] === "number" &&
    typeof v["updatedAt"] === "number"
  );
}

/** PUT /folder: a repository and a folder in it (its Repo checks the folder's form). */
function parseFolder(b: Json): {
  readonly repoId: number;
  readonly path: string;
} {
  // As its Repo keeps it: no slash at either end (the Repo refuses what isn't a folder).
  const path = str(b["path"], "path").replace(/^\/+|\/+$/g, "");
  return { repoId: id(b["repoId"], "repoId"), path };
}

/** PUT /items/facts, from an item's Repo (project-items-ops.ts). */
/** An item's extras; a Repo from before them sends none, read as none. */
function extrasOf(v: unknown): Projects.ContentExtras {
  if (v === undefined)
    return { parentTitle: null, draft: false, linkedPulls: [], reviewers: [] };
  if (!isObject(v)) return contract("extras must be an object");
  return {
    parentTitle: strOrNull(v["parentTitle"], "extras.parentTitle"),
    draft: boolOrNull(v["draft"], "extras.draft") ?? false,
    linkedPulls: listOf(v["linkedPulls"], "extras.linkedPulls")
      .slice(0, Projects.MAX_ITEM_LINKED)
      .map((p) => ({
        number: id(p["number"], "linkedPulls.number"),
        title: str(p["title"], "linkedPulls.title"),
        state: p["state"] === "closed" ? "closed" : "open",
        merged: p["merged"] === true,
        draft: p["draft"] === true,
      })),
    reviewers: listOf(v["reviewers"], "extras.reviewers")
      .slice(0, Projects.MAX_ITEM_REVIEWERS)
      .map((r) => ({
        accountId: id(r["accountId"], "reviewers.accountId"),
        word:
          r["word"] === "approved" || r["word"] === "changes_requested"
            ? r["word"]
            : "requested",
      })),
  };
}

/** A list of objects, read as none when it isn't sent. */
function listOf(v: unknown, name: string): readonly Json[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every(isObject))
    return contract(name + " must be a list of objects");
  return v;
}

function parseFactsTold(b: Json): Projects.FactsTold {
  const issue = b["issue"];
  if (!isIssueVal(issue)) return contract("issue must be an issue");
  return {
    repoId: id(b["repoId"], "repoId"),
    repo: str(b["repo"], "repo"),
    issue,
    extras: extrasOf(b["extras"]),
  };
}

function parseAutoArchive(b: Json): Projects.AutoArchiveSave {
  return {
    enabled: boolOrNull(b["enabled"], "enabled") ?? false,
    filter: str(b["filter"], "filter").trim(),
  };
}

function parseAutoAdd(b: Json): Projects.AutoAddSave {
  return {
    repoId: id(b["repoId"], "repoId"),
    owner: str(b["owner"], "owner"),
    repo: str(b["repo"], "repo"),
    filter: (strOrNull(b["filter"], "filter") ?? "").trim(),
    enabled: boolOrNull(b["enabled"], "enabled") ?? true,
  };
}

function parseAutoAddPatch(b: Json): Projects.AutoAddPatch {
  return {
    filter: strOrNull(b["filter"], "filter")?.trim() ?? null,
    enabled: boolOrNull(b["enabled"], "enabled"),
  };
}

function parseWorkflowPatch(b: Json): Projects.WorkflowPatch {
  return {
    enabled: boolOrNull(b["enabled"], "enabled"),
    optionId: strOrNull(b["optionId"], "optionId"),
  };
}

function parseItemConvert(b: Json): Projects.ItemConvert {
  return {
    repoId: id(b["repoId"], "repoId"),
    owner: str(b["owner"], "owner"),
    repo: str(b["repo"], "repo"),
  };
}

function parseDraftAdd(b: Json): Projects.DraftAdd {
  return {
    title: str(b["title"], "title"),
    body: strOrNull(b["body"], "body") ?? "",
  };
}

function value(v: unknown): Projects.ValueSet["value"] {
  if (v === null) return null;
  if (!isObject(v)) return contract("a value must be an object or null");
  const [k, x] = Object.entries(v)[0] ?? [];
  if (Object.keys(v).length !== 1) return contract("a value names one kind");
  switch (k) {
    case "text":
      return { text: str(x, "text") };
    case "date":
      return { date: str(x, "date") };
    case "optionId":
      return { optionId: str(x, "optionId") };
    case "iterationId":
      return { iterationId: str(x, "iterationId") };
    case "number":
      return typeof x === "number"
        ? { number: x }
        : contract("number must be a number");
    case "raw":
      return typeof x === "string" || typeof x === "number"
        ? { raw: x }
        : contract("raw must be a string or a number");
    default:
      return contract(
        "a value is text, number, date, optionId, iterationId or raw",
      );
  }
}

/** githost's web's `expect`: an item's updatedAt, or null. */
function expectOf(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  return typeof v === "number" && Number.isSafeInteger(v)
    ? v
    : contract("expect must be an updatedAt");
}

const afterOf = (v: unknown): number | null =>
  v === null || v === undefined ? null : id(v, "after");

function parseItemPatch(b: Json): Projects.ItemPatch {
  const vs = b["values"] ?? [];
  if (!Array.isArray(vs) || vs.length > 50)
    return contract("values must be a list of at most 50");
  const draft = b["draft"];
  if (draft !== undefined && draft !== null && !isObject(draft))
    return contract("draft must be an object");
  return {
    values: vs.map((v: unknown) => {
      if (!isObject(v)) return contract("each value must be an object");
      return { fieldId: id(v["fieldId"], "fieldId"), value: value(v["value"]) };
    }),
    archived: boolOrNull(b["archived"], "archived"),
    draft:
      draft === undefined || draft === null
        ? null
        : {
            title: strOrNull(draft["title"], "draft title"),
            body: strOrNull(draft["body"], "draft body"),
          },
    named: namedOf(b["named"]),
    position: positionOf(b["position"]),
    expect: expectOf(b["expect"]),
  };
}

function namedOf(v: unknown): Projects.NamedSet[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 50)
    return contract("named must be a list of at most 50");
  return v.map((n: unknown): Projects.NamedSet => {
    if (!isObject(n)) return contract("a named value is {field, value}");
    const value = n["value"];
    if (
      value !== null &&
      typeof value !== "string" &&
      (typeof value !== "number" || !Number.isFinite(value))
    )
      return contract("a named value's value is text, a number or null");
    return { field: str(n["field"], "named.field"), value };
  });
}

function positionOf(v: unknown): Projects.ItemPatch["position"] {
  if (v === undefined || v === null) return null;
  if (!isObject(v)) return contract("position must be an object");
  return { after: afterOf(v["after"]) };
}

/** PUT /items/:id/position: `after` an item id, or null for the top. */
function parsePosition(b: Json): Projects.ItemMove {
  return { after: afterOf(b["after"]), expect: expectOf(b["expect"]) };
}

// ---- views ----

const LAYOUTS = new Set<string>(Projects.LAYOUTS);
const ZOOMS = new Set<string>(Projects.ZOOMS);

function layoutOf(v: unknown): Projects.ViewLayout {
  return typeof v === "string" && LAYOUTS.has(v)
    ? (Projects.LAYOUTS.find((l) => l === v) ?? contract("layout"))
    : contract("layout must be table, board or roadmap");
}

function ids(v: unknown, name: string): number[] {
  if (!Array.isArray(v)) return contract(name + " must be a list of field ids");
  return v.map((x: unknown) => id(x, name));
}

function idsOrNull(v: unknown, name: string): number[] | null {
  return v === undefined || v === null ? null : ids(v, name);
}

function sorts(v: unknown): Projects.ViewSort[] {
  if (!Array.isArray(v)) return contract("sortBy must be a list");
  return v.map((s: unknown) => {
    if (!isObject(s)) return contract("a sort is {fieldId, direction}");
    const direction = s["direction"];
    if (direction !== "asc" && direction !== "desc")
      return contract("a sort's direction is asc or desc");
    return { fieldId: id(s["fieldId"], "sortBy.fieldId"), direction };
  });
}

function idOrNull(v: unknown, name: string): number | null {
  return v === undefined || v === null ? null : id(v, name);
}

function roadmap(v: unknown): Projects.RoadmapSettings {
  if (!isObject(v)) return contract("roadmap must be an object");
  const zoom = v["zoom"];
  const markers = v["markers"] ?? [];
  if (!Array.isArray(markers))
    return contract("roadmap.markers must be a list");
  return {
    startField: idOrNull(v["startField"], "roadmap.startField"),
    targetField: idOrNull(v["targetField"], "roadmap.targetField"),
    zoom:
      typeof zoom === "string" && ZOOMS.has(zoom)
        ? (Projects.ZOOMS.find((z) => z === zoom) ?? "month")
        : contract("roadmap.zoom must be month, quarter or year"),
    markers: markers.map((m: unknown): Projects.RoadmapMarker => {
      if (!isObject(m)) return contract("a marker must be an object");
      const kind = m["kind"];
      if (kind === "milestone") return { kind };
      if (kind === "iteration" || kind === "date")
        return { kind, fieldId: id(m["fieldId"], "a marker's fieldId") };
      return contract("a marker's kind is iteration, milestone or date");
    }),
  };
}

function fieldSums(v: unknown): Projects.FieldSums {
  if (!isObject(v)) return contract("fieldSums must be an object");
  return {
    fields: ids(v["fields"] ?? [], "fieldSums.fields"),
    count: boolOrNull(v["count"], "fieldSums.count") ?? false,
  };
}

function columns(v: unknown): Projects.ColumnSettings {
  if (!isObject(v)) return contract("columns must be an object");
  const limits = v["limits"] ?? {};
  const hidden = v["hidden"] ?? [];
  if (!isObject(limits)) return contract("columns.limits must be an object");
  if (!Array.isArray(hidden)) return contract("columns.hidden must be a list");
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(limits))
    out[k] =
      typeof n === "number" ? n : contract("a column's limit must be a number");
  return {
    limits: out,
    hidden: hidden.map((h: unknown) => str(h, "columns.hidden")),
  };
}

/** PATCH /views/:n/column: `limit` null for none; what's absent stays. */
function parseColumnPatch(b: Json): Projects.ColumnPatch {
  const limit = b["limit"];
  return {
    key: str(b["key"], "key"),
    limit:
      limit === undefined || limit === null || typeof limit === "number"
        ? limit
        : contract("limit must be a number"),
    hidden: boolOrNull(b["hidden"], "hidden") ?? undefined,
  };
}

function parseViewCreate(b: Json): Projects.ViewCreate {
  return {
    name: str(b["name"], "name"),
    layout: layoutOf(b["layout"]),
    filter: strOrNull(b["filter"], "filter"),
    visibleFields: idsOrNull(b["visibleFields"], "visibleFields"),
    sortBy: b["sortBy"] === undefined ? [] : sorts(b["sortBy"]),
    groupBy: idsOrNull(b["groupBy"], "groupBy") ?? [],
    verticalGroupBy: idsOrNull(b["verticalGroupBy"], "verticalGroupBy") ?? [],
    sliceBy: idOrNull(b["sliceBy"], "sliceBy"),
    fieldSums:
      b["fieldSums"] === undefined || b["fieldSums"] === null
        ? null
        : fieldSums(b["fieldSums"]),
    roadmap:
      b["roadmap"] === undefined || b["roadmap"] === null
        ? null
        : roadmap(b["roadmap"]),
    columns:
      b["columns"] === undefined || b["columns"] === null
        ? null
        : columns(b["columns"]),
  };
}

/** PUT /base-role: {role: "none" | "read" | "write" | "admin"}. */
function parseBaseRole(b: Json): Projects.ProjectRole | "none" {
  const r = b["role"];
  return r === "none" || r === "read" || r === "write" || r === "admin"
    ? r
    : contract("role is none, read, write or admin");
}

/**
 * PUT /collaborators: `{collaborators: [{id, login, type: "User" | "Bot", role: "read" | "write" |
 * "admin" | "none"}]}`, at most MAX_COLLABORATORS, the front having resolved each account.
 */
function parseCollaborators(b: Json): readonly Projects.CollaboratorSet[] {
  const list = b["collaborators"];
  if (!Array.isArray(list) || list.length > Projects.MAX_COLLABORATORS)
    return contract(
      `collaborators must be a list of at most ${String(Projects.MAX_COLLABORATORS)}`,
    );
  return list.map((c: unknown): Projects.CollaboratorSet => {
    if (!isObject(c)) return contract("a collaborator must be an object");
    const type = c["type"];
    const role = c["role"];
    if (type !== "User" && type !== "Bot")
      return contract("a collaborator's type is User or Bot");
    if (
      role !== "read" &&
      role !== "write" &&
      role !== "admin" &&
      role !== "none"
    )
      return contract("a collaborator's role is read, write, admin or none");
    return {
      person: { id: id(c["id"], "id"), login: str(c["login"], "login"), type },
      role,
    };
  });
}

function parseViewPatch(b: Json): Projects.ViewPatch {
  const slice = b["sliceBy"];
  return {
    name: strOrNull(b["name"], "name"),
    layout:
      b["layout"] === undefined || b["layout"] === null
        ? null
        : layoutOf(b["layout"]),
    filter: strOrNull(b["filter"], "filter"),
    visibleFields: idsOrNull(b["visibleFields"], "visibleFields"),
    sortBy:
      b["sortBy"] === undefined || b["sortBy"] === null
        ? null
        : sorts(b["sortBy"]),
    groupBy: idsOrNull(b["groupBy"], "groupBy"),
    verticalGroupBy: idsOrNull(b["verticalGroupBy"], "verticalGroupBy"),
    // On the wire (projects-client.ts patchView): a field id sets it, null clears it, absent leaves it.
    sliceBy: slice === undefined ? null : { field: idOrNull(slice, "sliceBy") },
    fieldSums:
      b["fieldSums"] === undefined || b["fieldSums"] === null
        ? null
        : fieldSums(b["fieldSums"]),
    roadmap:
      b["roadmap"] === undefined || b["roadmap"] === null
        ? null
        : roadmap(b["roadmap"]),
    columns:
      b["columns"] === undefined || b["columns"] === null
        ? null
        : columns(b["columns"]),
    // On the wire: a view number places it after that view, null first, absent leaves it.
    after: Object.hasOwn(b, "after")
      ? { viewNumber: afterOf(b["after"]) }
      : null,
  };
}

/** `?groupBy=12` (or empty, for none): a grouping override; absent leaves the view's. */
function idsParam(url: URL, name: string): number[] | null {
  const v = url.searchParams.get(name);
  if (v === null) return null;
  if (v === "") return [];
  return v.split(",").map((x) => id(Number(x), name));
}

/**
 * GET /views/:n/grid's query: `filter`, `sortBy` (`12:asc,13:desc`), `groupBy` and
 * `verticalGroupBy` override the saved view (empty: none); `layout` draws it as another layout
 * would; `visibleFields` are the fields its rows carry values of, in place of the view's;
 * `sliceBy` (a field id, empty: none) and `slice`, which picks a slice value; `fieldSums`
 * (`count`, number field ids, comma-separated; empty: none); `perCell`;
 * `after` pages the groups, or
 * `group`, `column` and `after` together page one cell.
 */
function parseGridQuery(url: URL): Projects.GridQuery {
  const p = url.searchParams;
  const sort = p.get("sortBy");
  const per = p.get("perCell");
  const perCell = per === null ? 25 : Number(per);
  if (
    !Number.isSafeInteger(perCell) ||
    perCell < 1 ||
    perCell > Projects.MAX_PER_CELL
  )
    return contract(`perCell must be 1 to ${String(Projects.MAX_PER_CELL)}`);
  const group = p.get("group");
  const column = p.get("column");
  const after = p.get("after");
  if ((group === null) !== (column === null))
    return contract("group and column page one cell together");
  const layout = p.get("layout");
  const sliceBy = p.get("sliceBy");
  const sums = p.get("fieldSums");
  const summed = sums === null || sums === "" ? [] : sums.split(",");
  return {
    layout: layout === null ? null : layoutOf(layout),
    filter: p.get("filter"),
    sortBy:
      sort === null
        ? null
        : sort === ""
          ? []
          : sort.split(",").map((s): Projects.ViewSort => {
              const [f, d] = s.split(":");
              if (d !== "asc" && d !== "desc")
                return contract(
                  "sortBy is fieldId:asc or fieldId:desc, comma-separated",
                );
              return { fieldId: id(Number(f), "sortBy"), direction: d };
            }),
    groupBy: idsParam(url, "groupBy"),
    verticalGroupBy: idsParam(url, "verticalGroupBy"),
    visibleFields: idsParam(url, "visibleFields"),
    perCell,
    slice: p.get("slice"),
    sliceBy:
      sliceBy === null
        ? null
        : { field: sliceBy === "" ? null : id(Number(sliceBy), "sliceBy") },
    fieldSums:
      sums === null
        ? null
        : {
            count: summed.includes("count"),
            fields: summed
              .filter((x) => x !== "count")
              .map((x) => id(Number(x), "fieldSums")),
          },
    page:
      group !== null && column !== null
        ? after === null
          ? contract("a cell's page needs after")
          : { cell: { group, column, after } }
        : { groups: { after } },
  };
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * GET /views/:n/page's query: the grid's (parseGridQuery), with a roadmap's `startField` and
 * `targetField` overrides, `markers` (`milestone,iteration:12,date:13`; empty: none) and `from`/`to` (YYYY-MM-DD, together) for its milestones' window, unused
 * by a board or a table.
 */
function parseViewPageQuery(url: URL): Projects.RoadmapQuery {
  const p = url.searchParams;
  const field = (name: string): number | null => {
    const v = p.get(name);
    return v === null ? null : id(Number(v), name);
  };
  const from = p.get("from");
  const to = p.get("to");
  if ((from === null) !== (to === null))
    return contract("from and to give the window together");
  if (from !== null && to !== null && (!DAY_RE.test(from) || !DAY_RE.test(to)))
    return contract("from and to are YYYY-MM-DD");
  const m = p.get("markers");
  return {
    ...parseGridQuery(url),
    markers:
      m === null
        ? null
        : m === ""
          ? []
          : m.split(",").map((x): Projects.RoadmapMarker => {
              if (x === "milestone") return { kind: "milestone" };
              const [kind, f] = x.split(":");
              if (kind === "iteration" || kind === "date")
                return { kind, fieldId: id(Number(f), "markers") };
              return contract(
                "markers are milestone, iteration:<fieldId> or date:<fieldId>, comma-separated",
              );
            }),
    startField: field("startField"),
    targetField: field("targetField"),
    window: from !== null && to !== null ? { from, to } : null,
  };
}

/**
 * GET /views/:n/roadmap's query: the page's, with no columns (a group's next page is `group`,
 * `column=all` and `after`).
 */
const parseRoadmapQuery = (url: URL): Projects.RoadmapQuery => ({
  ...parseViewPageQuery(url),
  verticalGroupBy: null,
});

/** GET /views/:n/items: `first` (≤ MAX_PAGE) and `after`. */
function parseViewItemsQuery(url: URL): Projects.ViewItemsQuery {
  const f = url.searchParams.get("first");
  const first = f === null ? 30 : Number(f);
  if (!Number.isSafeInteger(first) || first < 1 || first > Projects.MAX_PAGE)
    return contract(`first must be 1 to ${String(Projects.MAX_PAGE)}`);
  return {
    first,
    after: url.searchParams.get("after"),
    texts: url.searchParams.get("texts") === "1",
  };
}

function chartLayoutOf(v: unknown): Projects.ChartLayout {
  return (
    Projects.CHART_LAYOUTS.find((l) => l === v) ??
    contract("layout must be " + Projects.CHART_LAYOUTS.join(", "))
  );
}

function filterOf(v: unknown): string | null {
  const f = strOrNull(v, "filter");
  if (f !== null && f.length > Projects.MAX_FILTER)
    return contract(
      `filter is longer than ${String(Projects.MAX_FILTER)} characters`,
    );
  return f === "" ? null : f;
}

/** POST /charts: every part; groupField, sumField and filter may be null. */
function parseChartSave(b: Json): Projects.ChartSave {
  return {
    name: str(b["name"], "name"),
    layout: chartLayoutOf(b["layout"]),
    xField: id(b["xField"], "xField"),
    groupField: idOrNull(b["groupField"], "groupField"),
    sumField: idOrNull(b["sumField"], "sumField"),
    filter: filterOf(b["filter"]),
  };
}

/** PATCH /charts/:n: what's present changes; groupField, sumField and filter present and null clear it. */
function parseChartPatch(b: Json): Partial<Projects.ChartSave> {
  const out: {
    -readonly [K in keyof Projects.ChartSave]?: Projects.ChartSave[K];
  } = {};
  if (b["name"] !== undefined) out.name = str(b["name"], "name");
  if (b["layout"] !== undefined) out.layout = chartLayoutOf(b["layout"]);
  if (b["xField"] !== undefined) out.xField = id(b["xField"], "xField");
  if (b["groupField"] !== undefined)
    out.groupField = idOrNull(b["groupField"], "groupField");
  if (b["sumField"] !== undefined)
    out.sumField = idOrNull(b["sumField"], "sumField");
  if (b["filter"] !== undefined) out.filter = filterOf(b["filter"]);
  return out;
}

/**
 * GET /insights's query: `chart` (a saved chart's number; absent, the first), and unsaved changes:
 * `layout`, `xField`, `groupField`, `sumField` and `filter` (empty: none).
 */
function parseInsightsQuery(url: URL): Projects.InsightsQuery {
  const p = url.searchParams;
  const num = (name: string): number | null => {
    const v = p.get(name);
    return v === null ? null : id(Number(v), name);
  };
  const clearable = (name: string): { field: number | null } | null => {
    const v = p.get(name);
    if (v === null) return null;
    return { field: v === "" ? null : id(Number(v), name) };
  };
  const layout = p.get("layout");
  const chart = p.get("chart");
  const filter = p.get("filter");
  return {
    chart: chart === null || chart === "0" ? null : id(Number(chart), "chart"),
    layout: layout === null ? null : chartLayoutOf(layout),
    xField: num("xField"),
    groupField: clearable("groupField"),
    sumField: clearable("sumField"),
    filter: filter === null ? null : (filterOf(filter) ?? ""),
  };
}

/** GET /insights/burnup: `range` (2w by default) and `filter`. */
function parseBurnupQuery(url: URL): Projects.BurnupQuery {
  const p = url.searchParams;
  const range = p.get("range") ?? "2w";
  const filter = p.get("filter");
  return {
    range:
      Projects.BURNUP_RANGES.find((r) => r === range) ??
      contract("range must be " + Projects.BURNUP_RANGES.join(", ")),
    filter: filter === null ? null : filterOf(filter),
  };
}

export {
  parseBurnupQuery,
  parseGridQuery,
  parseCollaborators,
  parseBaseRole,
  parseRoadmapQuery,
  parseViewPageQuery,
  parseViewItemsQuery,
  parseViewCreate,
  parseViewPatch,
  parseColumnPatch,
  parseCreate,
  parseDraftAdd,
  parseItemConvert,
  parseWorkflowPatch,
  parseAutoArchive,
  parseAutoAdd,
  parseAutoAddPatch,
  parseChartSave,
  parseChartPatch,
  parseInsightsQuery,
  parseCopy,
  parseFieldCreate,
  parseFieldPatch,
  parseOptionPatch,
  parseArchiveQuery,
  parseArchiveSet,
  parseFactsTold,
  parseFolder,
  parseItemAdd,
  parseItemsAdd,
  parseItemPatch,
  parseItemsQuery,
  parseTextItems,
  parseContains,
  parsePatch,
  parsePosition,
};
