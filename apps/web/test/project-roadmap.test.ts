// A Project's roadmap as a model (lib/project-roadmap.ts): bars from a view's start and target fields
// (dates or iterations), clipped to the window; one date is a single day; the view's markers and today
// inside the window, crowded ones sharing a flag; and what a drag or a click on an empty track writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  daysOf,
  labelOf,
  markersOf,
  moved,
  roadmapOf,
  scheduledAt,
  type Iteration,
  type ReadOf,
  type RoadmapSettings,
  type RowFacts,
} from "../src/lib/project-roadmap.ts";
import { dayOf, windowOf } from "../src/lib/roadmap.ts";

const item = (over: Partial<RowFacts>): RowFacts => ({
  itemId: 1,
  title: "Warm the tile cache",
  start: null,
  target: null,
  dates: {},
  ...over,
});
const read = (
  rows: RowFacts[],
  over: Partial<ReadOf<RowFacts>> = {},
): ReadOf<RowFacts> => ({
  groups: [
    { key: "all", name: "", count: rows.length, span: null, rows, after: null },
  ],
  manualOrder: true,
  groupsMore: 0,
  iterations: [],
  milestones: [],
  ...over,
});
const settings: RoadmapSettings = {
  startField: 1,
  targetField: 2,
  zoom: "month",
  markers: [],
};
const sprint: Iteration = {
  id: "a",
  title: "Sprint 4",
  startDate: "2026-12-07",
  duration: 14,
};

void test("a bar runs from start to target, both days included; reversed dates read the other way", () => {
  assert.deepEqual(daysOf({ date: "2026-12-03" }, { date: "2026-12-21" }), {
    s: dayOf("2026-12-03"),
    e: dayOf("2026-12-21"),
    has: "both",
  });
  assert.deepEqual(
    daysOf({ date: "2026-12-21" }, { date: "2026-12-03" })?.s,
    dayOf("2026-12-03"),
  );
});

void test("an iteration as a date spans the iteration; one date alone is a single day", () => {
  assert.deepEqual(daysOf({ iteration: sprint }, null), {
    s: dayOf("2026-12-07"),
    e: dayOf("2026-12-20"),
    has: "start",
  });
  const only = daysOf(null, { date: "2027-01-09" });
  assert.equal(only?.s, only?.e);
  assert.equal(only?.has, "target");
  assert.equal(daysOf(null, null), undefined);
});

void test("bars are placed in the window and clipped at its edges", () => {
  const m = roadmapOf(
    read([
      item({
        itemId: 1,
        start: { date: "2026-12-14" },
        target: { date: "2026-12-15" },
      }),
      item({
        itemId: 2,
        start: { date: "2025-01-01" },
        target: { date: "2026-12-16" },
      }),
      item({
        itemId: 3,
        start: { date: "2030-01-01" },
        target: { date: "2030-02-01" },
      }),
      item({ itemId: 4 }),
    ]),
    settings,
    { zoom: "month", at: undefined, today: "2026-12-16" },
  );
  const [a, b, c, d] = m.groups[0]!.rows;
  const w = m.window;
  assert.equal(a!.bar!.left, (dayOf("2026-12-14") - w.start) * w.px);
  assert.equal(a!.bar!.width, 2 * w.px);
  assert.equal(b!.bar!.clipStart, true);
  assert.equal(b!.bar!.left, 0);
  assert.equal(c!.bar!.outside, "after");
  assert.equal(d!.bar, undefined);
  assert.equal(d!.label, "Warm the tile cache: no dates");
});

void test("a row's name says its dates in words", () => {
  assert.equal(
    labelOf(item({}), daysOf({ date: "2026-12-03" }, { date: "2026-12-21" })),
    "Warm the tile cache: Dec 3, 2026 to Dec 21, 2026, 19 days",
  );
  assert.equal(
    labelOf(item({}), daysOf(null, { date: "2027-01-09" })),
    "Warm the tile cache: target Jan 9, 2027, no start date",
  );
});

void test("markers: the view's milestones, iterations and item dates in the window, with today", () => {
  const w = windowOf("month", dayOf("2026-12-16"));
  const r = read(
    [
      item({ dates: { "9": "2027-01-20" } }),
      item({ itemId: 2, dates: { "9": "2027-01-20" } }),
    ],
    {
      milestones: [
        { title: "GA release", dueOn: "2027-01-05", repo: "acme/plans" },
        { title: "Long ago", dueOn: "2020-01-01", repo: "acme/plans" },
      ],
      iterations: [{ fieldId: 5, name: "Sprint", iterations: [sprint] }],
    },
  );
  const ms = markersOf(
    r,
    {
      ...settings,
      markers: [
        { kind: "milestone" },
        { kind: "iteration", fieldId: 5 },
        { kind: "date", fieldId: 9 },
      ],
    },
    w,
    dayOf("2026-12-16"),
  );
  assert.deepEqual(
    ms.map((m) => [m.kind, m.label]),
    [
      ["iteration", "Sprint 4"],
      ["today", "Today"],
      ["milestone", "GA release"],
      ["date", "Warm the tile cache"],
    ],
  );
  assert.equal(ms[0]!.width, 14 * w.px);
});

void test("markers within a label's width share one flag; today keeps its own", () => {
  const w = windowOf("year", dayOf("2026-12-16"));
  const ms = markersOf(
    read([], {
      milestones: [
        { title: "Beta", dueOn: "2027-01-05", repo: "acme/plans" },
        { title: "GA", dueOn: "2027-01-12", repo: "acme/plans" },
        { title: "Later", dueOn: "2027-06-01", repo: "acme/plans" },
      ],
    }),
    { ...settings, markers: [{ kind: "milestone" }] },
    w,
    dayOf("2027-01-06"),
  );
  const flags = ms
    .filter((m) => m.kind === "milestone")
    .map((m) => [m.label, m.stack]);
  assert.deepEqual(flags, [
    ["Beta", 2],
    ["GA", 0],
    ["Later", 1],
  ]);
  assert.equal(ms.find((m) => m.kind === "today")?.stack, 1);
});

void test("a view with no date fields asks for them", () => {
  const m = roadmapOf(
    read([]),
    { ...settings, startField: null, targetField: null },
    {
      zoom: "quarter",
      at: "2027-03-01",
      today: "2026-12-16",
    },
  );
  assert.equal(m.unset, true);
  assert.equal(m.window.at, dayOf("2027-03-01"));
});

void test("a drag writes both dates, an end writes one, and they never cross", () => {
  const d = { s: dayOf("2026-12-03"), e: dayOf("2026-12-21") };
  assert.deepEqual(moved(d, "move", 7), {
    start: "2026-12-10",
    target: "2026-12-28",
  });
  assert.deepEqual(moved(d, "end", -3), {
    start: "2026-12-03",
    target: "2026-12-18",
  });
  assert.deepEqual(moved(d, "start", 30), {
    start: "2026-12-21",
    target: "2027-01-02",
  });
});

void test("a click on an empty track schedules a week from that day", () => {
  const w = windowOf("month", dayOf("2026-12-16"));
  const x = (dayOf("2026-12-21") - w.start) * w.px + 3;
  assert.deepEqual(scheduledAt(x, w), {
    start: "2026-12-21",
    target: "2026-12-27",
  });
});
