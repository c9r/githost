// A view's filter (projects-filter.ts) over items in hand: GitHub's syntax as a person types it, and
// what doesn't parse reported while the rest applies.
import { describe, expect, it } from "vitest";
import * as ProjectsFilter from "../src/projects/projects-filter.ts";
import * as Projects from "../src/projects/projects.ts";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const DAY = 86_400_000;

const person = (id: number, login: string): Projects.ProjectPerson => ({
  id,
  login,
  type: "User",
});

const fields: Projects.FieldVal[] = [
  {
    fieldId: 3,
    name: "Status",
    dataType: "SINGLE_SELECT",
    position: 3,
    options: [
      { id: "s1", name: "Todo", color: "GRAY", description: "" },
      { id: "s2", name: "In Progress", color: "YELLOW", description: "" },
    ],
    iteration: null,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    fieldId: 20,
    name: "Sprint",
    dataType: "ITERATION",
    position: 12,
    options: [],
    iteration: {
      startDay: 1,
      duration: 14,
      iterations: [
        { id: "i1", title: "Sprint 1", startDate: "2026-12-01", duration: 14 },
        { id: "i2", title: "Sprint 2", startDate: "2026-12-15", duration: 14 },
        { id: "i3", title: "Sprint 3", startDate: "2026-12-29", duration: 14 },
      ],
    },
    createdAt: 0,
    updatedAt: 0,
  },
  {
    fieldId: 21,
    name: "Estimate",
    dataType: "NUMBER",
    position: 13,
    options: [],
    iteration: null,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    fieldId: 2,
    name: "Assignees",
    dataType: "ASSIGNEES",
    position: 2,
    options: [],
    iteration: null,
    createdAt: 0,
    updatedAt: 0,
  },
];

function issue(
  itemId: number,
  f: Partial<Projects.ContentFacts>,
  values: Projects.ItemValue[] = [],
): Projects.ItemVal {
  return {
    itemId,
    content: {
      type: "Issue",
      facts: {
        repoId: 9,
        owner: "acme",
        repo: "web",
        number: itemId,
        isPull: false,
        title: "Issue " + String(itemId),
        state: "open",
        stateReason: null,
        merged: false,
        type: null,
        author: person(1, "mona"),
        assignees: [],
        labels: [],
        milestone: null,
        parent: null,
        subIssues: { total: 0, completed: 0 },
        createdAt: NOW - 30 * DAY,
        updatedAt: NOW,
        closedAt: null,
        ...f,
      },
    },
    creator: person(1, "mona"),
    position: itemId,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    values,
  };
}

const label = (name: string) => ({ name, color: "ff0000", description: null });

const items: Projects.ItemVal[] = [
  issue(
    1,
    {
      title: "Fix the login page",
      labels: [label("bug")],
      assignees: [person(7, "octo")],
    },
    [
      { fieldId: 3, kind: "option", optionId: "s1" },
      { fieldId: 20, kind: "iteration", iterationId: "i2" },
      { fieldId: 21, kind: "number", number: 3 },
    ],
  ),
  issue(
    2,
    {
      title: "Design the board",
      labels: [label("ui")],
      state: "closed",
      type: "Feature",
    },
    [
      { fieldId: 3, kind: "option", optionId: "s2" },
      { fieldId: 20, kind: "iteration", iterationId: "i1" },
      { fieldId: 21, kind: "number", number: 8 },
    ],
  ),
  issue(3, {
    title: "Old chore",
    repo: "api",
    parent: 1,
    milestone: {
      number: 1,
      title: "v1 launch",
      description: null,
      dueOn: null,
      state: "open",
    },
    updatedAt: NOW - 10 * DAY,
  }),
];

function run(filter: string): { ids: number[]; errors: string[] } {
  const { match, errors } = ProjectsFilter.compile(filter, {
    fields,
    callerLogin: "octo",
    now: NOW,
  });
  return {
    ids: items.filter(match).map((i) => i.itemId),
    errors: errors.map((e) => e.qualifier),
  };
}

describe("a view's filter", () => {
  it("matches GitHub's qualifiers as a person types them", () => {
    expect(run("").ids).toEqual([1, 2, 3]);
    expect(run("login").ids).toEqual([1]);
    expect(run("the -board").ids).toEqual([1]);
    expect(run("is:open").ids).toEqual([1, 3]);
    expect(run("assignee:@me").ids).toEqual([1]);
    expect(run("label:bug,ui").ids).toEqual([1, 2]);
    expect(run("-label:bug").ids).toEqual([2, 3]);
    expect(run("repo:acme/api").ids).toEqual([3]);
    expect(run('milestone:"v1 launch"').ids).toEqual([3]);
    expect(run("type:feature").ids).toEqual([2]);
    expect(run("parent-issue:acme/api#1").ids).toEqual([3]);
    expect(run('status:"In Progress"').ids).toEqual([2]);
    expect(run("no:status").ids).toEqual([3]);
    expect(run("has:assignee").ids).toEqual([1]);
    expect(run("sprint:@current").ids).toEqual([1]);
    expect(run("sprint:@previous").ids).toEqual([2]);
    expect(run("sprint:@next").ids).toEqual([]);
    expect(run("estimate:>4").ids).toEqual([2]);
    expect(run("estimate:2..5").ids).toEqual([1]);
    expect(run("updated:<@today-7d").ids).toEqual([3]);
    expect(run("updated:@today").ids).toEqual([1, 2]);
  });

  it("reports what doesn't parse and applies the rest", () => {
    const r = run("login nosuchfield:x status:Nope is:weird updated:soon");
    expect(r.ids).toEqual([1]);
    expect(r.errors).toEqual([
      "nosuchfield:x",
      "status:Nope",
      "is:weird",
      "updated:soon",
    ]);
  });
});

describe("a page whose texts will be asked for", () => {
  const from = (repoId: number, itemId: number) => issue(itemId, { repoId });

  it("ends before its items come from more repositories than one read takes", () => {
    const most = Projects.MAX_TEXT_REPOS;
    const each = Array.from({ length: most + 5 }, (_, i) => from(i + 1, i + 1));
    expect(Projects.withinTextRepos(each)).toEqual(each.slice(0, most));
    // Another item of a repository already counted still fits.
    const again = [...each.slice(0, most), from(1, 900), from(999, 901)];
    expect(Projects.withinTextRepos(again)).toEqual(again.slice(0, most + 1));
  });

  it("is whole when they come from few", () => {
    const few = Array.from({ length: 100 }, (_, i) => from((i % 3) + 1, i + 1));
    expect(Projects.withinTextRepos(few)).toEqual(few);
  });
});
