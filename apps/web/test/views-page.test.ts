// Saved views on the Projects page (src/lib/views-page.ts): which view a URL names, what it
// overrides, the tab's dot, and what Save writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  type Arrangement,
  appliedText,
  BUILT_IN,
  withKeyFixed,
  changes,
  currentView,
  mergedParams,
  savedParams,
  settingsToSave,
  viewQuery,
  viewSaid,
} from "../src/lib/views-page.ts";
import type { SavedView } from "../../gateway/src/repo/views-file.ts";
import { parseQuery, strangeKeys } from "../../gateway/src/repo/view-query.ts";

const VIEWS: SavedView[] = [
  {
    name: "Team backlog",
    slug: "team-backlog",
    layout: "board",
    query: "is:open",
    group: "assignee",
  },
  {
    name: "Bug triage",
    slug: "bug-triage",
    layout: "table",
    query: "is:open label:bug",
  },
  {
    name: "Roadmap",
    slug: "roadmap",
    layout: "roadmap",
    query: "has:due",
    group: "parent",
    zoom: "quarter",
  },
];
const P = (s: string) => new URLSearchParams(s);
// A stand-in for arrangementOf, enough for these keys (the real one is in board-page.ts, which
// imports the app's runtime).
const arr = (p: URLSearchParams): Arrangement => {
  const list = p.get("layout") === "table";
  const road = p.get("layout") === "roadmap";
  const g = p.get("group");
  const s = p.get("sort");
  const z = p.get("zoom");
  return {
    view: list ? "list" : road ? "roadmap" : "board",
    lanes:
      !list && !road && (g === "assignee" || g === "project" || g === "parent")
        ? g
        : "none",
    group:
      (list || road) &&
      (g === "assignee" ||
        g === "project" ||
        g === "parent" ||
        g === "none" ||
        g === "state")
        ? g
        : road
          ? "parent"
          : "state",
    sort: {
      key:
        (p.get("sort") ?? "").replace(/^-/, "") !== ""
          ? (p.get("sort") ?? "").replace(/^-/, "")
          : "priority",
      desc: (p.get("sort") ?? "").startsWith("-"),
    },
    fields: (p.get("fields") ?? "") !== "" ? p.get("fields")!.split(",") : null,
    hide: (p.get("hide") ?? "") !== "" ? p.get("hide")!.split(",") : [],
    cardHide:
      (p.get("cardhide") ?? "") !== "" ? p.get("cardhide")!.split(",") : [],
    filters: { q: (p.get("q") ?? "").trim() },
    order: road && (s === "due" || s === "priority") ? s : "start",
    zoom: z === "quarter" || z === "year" ? z : "month",
  };
};

void test("the URL names a view by slug, else it's the first", () => {
  assert.equal(
    currentView(VIEWS, P("view=bug-triage")).view.name,
    "Bug triage",
  );
  assert.equal(currentView(VIEWS, P("")).index, 0);
  assert.deepEqual(currentView(VIEWS, P("view=gone")).missing, "gone");
  // The old layout key isn't a missing view.
  assert.equal(currentView(VIEWS, P("view=list")).missing, null);
  assert.equal(currentView([], P("")).view, BUILT_IN);
});

void test("a view's settings are URL keys, and the URL's own override them one by one", () => {
  assert.equal(
    savedParams(VIEWS[1]!).toString(),
    "layout=table&q=is%3Aopen+label%3Abug",
  );
  // A roadmap opens as the roadmap, at its zoom.
  assert.equal(savedParams(VIEWS[2]!).get("layout"), "roadmap");
  assert.equal(savedParams(VIEWS[2]!).get("zoom"), "quarter");
  const m = mergedParams(VIEWS[1]!, P("view=bug-triage&q=label:bug"));
  assert.equal(m.get("q"), "label:bug");
  assert.equal(m.get("layout"), "table");
  // An empty q clears the view's query.
  assert.equal(mergedParams(VIEWS[1]!, P("q=")).get("q"), "");
  // Old keys: lanes stands for group, view=list for the table.
  assert.equal(mergedParams(VIEWS[0]!, P("lanes=project")).has("group"), false);
  assert.equal(mergedParams(VIEWS[0]!, P("view=list")).get("layout"), "table");
});

void test("the dot: what the URL changed from the view", () => {
  const saved = arr(savedParams(VIEWS[0]!));
  assert.deepEqual(changes(saved, arr(mergedParams(VIEWS[0]!, P("")))), []);
  assert.deepEqual(
    changes(saved, arr(mergedParams(VIEWS[0]!, P("q=is:open")))),
    [],
  );
  assert.deepEqual(
    changes(
      saved,
      arr(mergedParams(VIEWS[0]!, P("q=is:open label:bug&layout=table"))),
    ),
    ["layout", "query"],
  );
  assert.deepEqual(
    changes(saved, arr(mergedParams(VIEWS[0]!, P("group=none")))),
    ["group"],
  );
});

void test("links carry the view and only what differs from it", () => {
  const saved = arr(savedParams(VIEWS[1]!));
  assert.deepEqual(viewQuery(VIEWS[1]!, false, saved, saved), [
    ["view", "bug-triage"],
  ]);
  assert.deepEqual(
    viewQuery(VIEWS[1]!, false, saved, { ...saved, filters: { q: "" } }),
    [
      ["view", "bug-triage"],
      ["q", ""],
    ],
  );
  assert.deepEqual(
    viewQuery(
      VIEWS[0]!,
      true,
      arr(savedParams(VIEWS[0]!)),
      arr(savedParams(VIEWS[0]!)),
    ),
    [],
  );
});

void test("Save writes the arrangement, defaults left out, and keeps what the page doesn't change", () => {
  const now = arr(
    mergedParams(VIEWS[1]!, P("q=label:bug&group=assignee&sort=due")),
  );
  assert.deepEqual(settingsToSave(VIEWS[1]!, now), {
    layout: "table",
    query: "label:bug",
    group: "assignee",
    sort: "due",
  });
  // A roadmap saves as a roadmap with its zoom; grouping by goal is its default, so it's left out.
  const road = arr(mergedParams(VIEWS[2]!, P("q=has:due is:open")));
  assert.deepEqual(settingsToSave(VIEWS[2]!, road), {
    layout: "roadmap",
    query: "has:due is:open",
    zoom: "quarter",
  });
  // Its zoom and order are settings a URL changes; where the window opens (`at`) isn't.
  const saved = arr(savedParams(VIEWS[2]!));
  const moved = arr(
    mergedParams(VIEWS[2]!, P("zoom=year&sort=due&at=2027-01-04")),
  );
  assert.deepEqual(changes(saved, moved), ["sort", "zoom"]);
  assert.deepEqual(settingsToSave(VIEWS[2]!, moved), {
    layout: "roadmap",
    query: "has:due",
    sort: "due",
    zoom: "year",
  });
});

void test("the flash after a write says only what a write says", () => {
  assert.equal(viewSaid("Save view: Bug triage"), "Saved Bug triage");
  assert.equal(
    viewSaid("Rename view: Roadmap to This quarter"),
    "Renamed Roadmap to This quarter",
  );
  assert.equal(viewSaid("Move view left: Roadmap"), "Moved Roadmap left");
  assert.equal(viewSaid("<script>"), null);
  assert.equal(viewSaid(null), null);
});

void test("an empty result quotes the query as it applied, not the tokens it ignored", () => {
  assert.equal(
    appliedText(parseQuery("is:opne  label:bug", "2026-12-15")),
    "label:bug",
  );
  assert.equal(appliedText(parseQuery("label:bug", "2026-12-15")), "label:bug");
});

void test("Did you mean fixes the one key, in the token where it was written", () => {
  const fix = (text: string) => {
    const [h] = strangeKeys(parseQuery(text, "2026-12-15"), []);
    return h !== undefined && h.suggest !== undefined
      ? withKeyFixed(text, h.token, h.key, h.suggest)
      : null;
  };
  assert.equal(fix("is:open lable:bug"), "is:open label:bug");
  assert.equal(fix("-Lable:bug is:open"), "-label:bug is:open");
  assert.equal(fix("has:lable"), "has:label");
});

void test("a view carries its hidden columns and its table's fields, and showing one again is a change Save keeps", () => {
  const v: SavedView = {
    name: "Triage",
    slug: "triage",
    layout: "table",
    query: "is:open",
    hide: ["done"],
    fields: ["title", "labels"],
  };
  const saved = arr(savedParams(v));
  assert.deepEqual([saved.hide, saved.fields], [["done"], ["title", "labels"]]);
  const now = arr(mergedParams(v, P("view=triage&hide=")));
  assert.deepEqual(changes(saved, now), ["hide"]);
  assert.deepEqual(viewQuery(v, false, saved, now), [
    ["view", "triage"],
    ["hide", ""],
  ]);
  const kept = settingsToSave(v, now);
  assert.equal(kept.hide, undefined);
  const cards = arr(
    mergedParams(v, P("view=triage&cardhide=labels,assignees")),
  );
  assert.deepEqual(changes(saved, cards), ["cardhide"]);
  assert.deepEqual(settingsToSave(v, cards).cardhide, ["labels", "assignees"]);
  assert.deepEqual(kept.fields, ["title", "labels"]);
});
