/**
 * /-/ui's roadmap sample: a Project's roadmap read (idb-projects' Roadmap) as GET /views/:n/roadmap
 * answers it, with dates around today so it reads the same whenever it's shown. A launch, grouped by
 * Squad: bars from Start to Target, one on iterations, one with only a target, one with only a start,
 * undated rows, one running past the window, a "GA release" milestone, a Sprint iteration field and a
 * Release date field for markers.
 *
 * @example const { read, settings } = roadmapSample("2026-12-17");
 */
import type * as Projects from "@githost/repo/projects";
import { dayOf, isoOf } from "./roadmap.ts";

const T = 1_765_000_000_000;
const person = (
  id: number,
  login: string,
  type: Projects.ProjectPerson["type"],
): Projects.ProjectPerson => ({ id, login, type });
const ines = person(1, "ines", "User");
const rhea = person(2, "rhea", "User");
const builder = person(3, "builder-7", "Bot");
const planner = person(4, "planner", "Bot");

const START = 11;
const TARGET = 12;
const SPRINT = 13;
const RELEASE = 14;
const SQUAD = 15;

const field = (
  fieldId: number,
  name: string,
  dataType: Projects.FieldVal["dataType"],
  position: number,
  extra: Partial<Projects.FieldVal> = {},
): Projects.FieldVal => ({
  fieldId,
  name,
  dataType,
  position,
  options: [],
  iteration: null,
  createdAt: T,
  updatedAt: T,
  ...extra,
});

/** A roadmap read and its applied settings, around `today` (YYYY-MM-DD). */
export function roadmapSample(today: string): {
  read: Projects.Roadmap;
  settings: Projects.RoadmapSettings;
} {
  const t = dayOf(today);
  const d = (n: number) => isoOf(t + n);
  const sprintStart = t - ((t + 3) % 7) - 7; // the Monday a week before this one
  const sprints: Projects.FieldIteration[] = [0, 1, 2, 3, 4].map((i) => ({
    id: `s${i + 4}`,
    title: `Sprint ${i + 4}`,
    startDate: isoOf(sprintStart + i * 14),
    duration: 14,
  }));
  const fields: Projects.FieldVal[] = [
    field(1, "Title", "TITLE", 1),
    field(2, "Assignees", "ASSIGNEES", 2),
    field(3, "Status", "SINGLE_SELECT", 3, {
      options: [
        { id: "todo", name: "Todo", color: "GRAY", description: "" },
        { id: "doing", name: "In progress", color: "YELLOW", description: "" },
        { id: "done", name: "Done", color: "GREEN", description: "" },
      ],
    }),
    field(SQUAD, "Squad", "SINGLE_SELECT", 4, {
      options: [
        { id: "platform", name: "Platform", color: "BLUE", description: "" },
        { id: "web", name: "Web", color: "PURPLE", description: "" },
        { id: "docs", name: "Docs", color: "GREEN", description: "" },
      ],
    }),
    field(START, "Start", "DATE", 5),
    field(TARGET, "Target", "DATE", 6),
    field(SPRINT, "Sprint", "ITERATION", 7, {
      iteration: { startDay: 1, duration: 14, iterations: sprints },
    }),
    field(RELEASE, "Release date", "DATE", 8),
  ];
  let id = 100;
  type End = Projects.RoadmapEnd;
  const row = (
    title: string,
    start: End,
    target: End,
    over: Partial<Projects.RoadmapRow> = {},
  ): Projects.RoadmapRow => {
    id += 1;
    return {
      itemId: id,
      position: id,
      type: "Issue",
      title,
      number: id - 60,
      repo: { owner: "acme", name: "orbit" },
      state: "open",
      stateReason: null,
      merged: false,
      draft: false,
      blocked: false,
      issueType: null,
      assignees: [],
      labels: [],
      parent: null,
      subIssues: { total: 0, completed: 0 },
      linkedPulls: [],
      reviewers: [],
      updatedAt: T,
      itemUpdatedAt: T,
      values: [],
      start,
      target,
      dates: {},
      milestone: { title: "GA release", dueOn: d(26) },
      ...over,
    };
  };
  const on = (n: number): End => ({ date: d(n) });
  const heading = (
    key: string,
    name: string,
    color: Projects.OptionColor | null,
  ): Projects.Heading => ({
    key,
    name,
    color,
    description: null,
    person: null,
    iteration: null,
  });
  const group = (
    h: Projects.Heading,
    rows: Projects.RoadmapRow[],
  ): Projects.RoadmapGroup => {
    const starts = rows.flatMap((r) =>
      r.start !== null && "date" in r.start
        ? [r.start.date]
        : r.start !== null
          ? [r.start.iteration.startDate]
          : [],
    );
    const targets = rows.flatMap((r) =>
      r.target !== null && "date" in r.target ? [r.target.date] : [],
    );
    const all = [...starts, ...targets].sort();
    return {
      ...h,
      count: rows.length,
      span:
        all.length === 0
          ? null
          : { start: all[0] ?? null, target: all[all.length - 1] ?? null },
      rows,
      after: null,
      sums: null,
    };
  };
  const groups = [
    group(heading("platform", "Platform", "BLUE"), [
      row("Warm the tile cache before launch", on(-9), on(8), {
        assignees: [builder],
        dates: { [String(RELEASE)]: d(19) },
      }),
      row(
        "Rate-limit the public API",
        { iteration: sprints[1]! },
        { iteration: sprints[2]! },
        { assignees: [planner] },
      ),
      row("Rotate the signing keys", on(-40), on(-12), {
        state: "closed",
        stateReason: "completed",
        assignees: [ines],
      }),
      row("Load test at twice the expected traffic", null, on(18), {
        assignees: [builder, rhea],
      }),
    ]),
    group(heading("web", "Web", "PURPLE"), [
      row("Write the launch page", on(-3), on(15), { assignees: [rhea] }),
      row("Pricing table, monthly and yearly", on(4), on(10), {
        type: "PullRequest",
        draft: false,
        assignees: [planner],
      }),
      row("Dark theme for the dashboard", on(2), null),
      row("Status page", null, null, {
        type: "DraftIssue",
        number: null,
        repo: null,
      }),
      row("Redesign onboarding", on(30), on(70)),
    ]),
    group(heading("docs", "Docs", "GREEN"), [
      row("Quickstart guide", on(-6), on(5), { assignees: [ines] }),
      row("API reference for v2", on(1), on(24), { assignees: [builder] }),
      row("Migration notes", null, null),
    ]),
    group(heading("none", "No Squad", null), [
      row("Pick the launch date", on(-20), on(-14), {
        state: "closed",
        stateReason: "completed",
        merged: false,
      }),
    ]),
  ];
  const settings: Projects.RoadmapSettings = {
    startField: START,
    targetField: TARGET,
    zoom: "month",
    markers: [
      { kind: "milestone" },
      { kind: "iteration", fieldId: SPRINT },
      { kind: "date", fieldId: RELEASE },
    ],
  };
  const view: Projects.ViewVal = {
    viewId: 3,
    number: 3,
    name: "Roadmap",
    layout: "roadmap",
    filter: null,
    visibleFields: [],
    sortBy: [],
    groupBy: [SQUAD],
    verticalGroupBy: [],
    sliceBy: null,
    fieldSums: { fields: [], count: false },
    roadmap: settings,
    columns: { limits: {}, hidden: [] },
    position: 3,
    creator: ines,
    createdAt: T,
    updatedAt: T,
  };
  const read: Projects.Roadmap = {
    project: {
      id: 1,
      ownerId: 10,
      ownerLogin: "acme",
      ownerType: "Organization",
      number: 1,
      title: "Orbit launch",
      shortDescription: null,
      readme: null,
      public: true,
      closedAt: null,
      creator: ines,
      baseRole: "write",
      folder: null,
      template: false,
      createdAt: T,
      updatedAt: T,
    },
    role: "write",
    views: [
      { number: 1, name: "Table", layout: "table" },
      { number: 2, name: "Board", layout: "board" },
      { number: 3, name: "Roadmap", layout: "roadmap" },
    ],
    view,
    applied: {
      layout: "roadmap",
      filter: null,
      sortBy: [],
      groupBy: [SQUAD],
      verticalGroupBy: [],
      startField: START,
      targetField: TARGET,
      markers: settings.markers,
    },
    filterErrors: [],
    slice: null,
    manualOrder: true,
    fields,
    groups,
    groupsAfter: null,
    groupsBefore: 0,
    groupsMore: 0,
    groupsPrevious: null,
    total: groups.reduce((n, g) => n + g.count, 0),
    iterations: [{ fieldId: SPRINT, name: "Sprint", iterations: sprints }],
    milestones: [{ title: "GA release", dueOn: d(26), repo: "acme/orbit" }],
  };
  return { read, settings };
}
