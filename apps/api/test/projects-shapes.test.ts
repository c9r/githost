// GitHub's Projects REST shapes (rest/projects-ops.ts), from a Project's own values: the project, a
// field of each kind, and an item with its values by field, as docs.github.com/en/rest/projects shows.
import { describe, expect, it } from "vitest";
import type * as Projects from "@githost/repo/projects";
import { parseProjectNodeId } from "@githost/github-shapes/ids";
import {
  fieldShape,
  itemShape,
  projectShape,
} from "../src/rest/projects-ops.ts";

const ORIGIN = "https://githost.test";
const T0 = Date.parse("2026-12-01T00:00:00Z");

const project: Projects.ProjectVal = {
  id: 7,
  ownerId: 1,
  ownerLogin: "acme",
  ownerType: "Organization",
  number: 3,
  title: "Roadmap",
  shortDescription: null,
  readme: null,
  public: false,
  closedAt: null,
  creator: { id: 9, login: "mona", type: "User" },
  baseRole: "write",
  folder: null,
  template: false,
  createdAt: T0,
  updatedAt: T0,
};

const field = (
  fieldId: number,
  name: string,
  dataType: Projects.FieldType,
  more: Partial<Projects.FieldVal> = {},
): Projects.FieldVal => ({
  fieldId,
  name,
  dataType,
  position: fieldId,
  options: [],
  iteration: null,
  createdAt: T0,
  updatedAt: T0,
  ...more,
});

const TITLE = field(1, "Title", "TITLE");
const STATUS = field(3, "Status", "SINGLE_SELECT", {
  options: [
    {
      id: "f75ad846",
      name: "Todo",
      color: "GREEN",
      description: "Not started",
    },
  ],
});
const SPRINT = field(12, "Sprint", "ITERATION", {
  iteration: {
    startDay: 1,
    duration: 14,
    iterations: [
      {
        id: "abcd0001",
        title: "Sprint 1",
        startDate: "2026-11-02",
        duration: 14,
      },
    ],
  },
});
const DUE = field(13, "Due", "DATE");

describe("Projects' REST shapes", () => {
  it("a project: GitHub's fields, its node id naming it", () => {
    const shaped = projectShape(ORIGIN, project);
    expect(shaped).toMatchObject({
      id: 7,
      number: 3,
      title: "Roadmap",
      state: "open",
      closed_at: null,
      owner: { login: "acme", type: "Organization" },
      creator: { login: "mona" },
    });
    expect(parseProjectNodeId(shaped.node_id)).toEqual({
      type: "ProjectV2",
      projectId: 7,
      key: undefined,
    });
  });

  it("a single select and an iteration field, with options and configuration", () => {
    expect(fieldShape(ORIGIN, project, STATUS, T0)).toMatchObject({
      id: 3,
      data_type: "single_select",
      project_url: ORIGIN + "/api/v3/orgs/acme/projectsV2/3",
      options: [
        { id: "f75ad846", name: { raw: "Todo", html: "Todo" }, color: "GREEN" },
      ],
    });
    const sprint = fieldShape(ORIGIN, project, SPRINT, T0);
    expect(sprint).toMatchObject({
      data_type: "iteration",
      configuration: {
        start_day: 1,
        duration: 14,
        iterations: [
          { id: "abcd0001", start_date: "2026-11-02", completed: true },
        ],
      },
    });
    expect(parseProjectNodeId(sprint.node_id)?.type).toBe(
      "ProjectV2IterationField",
    );
  });

  it("an issue's item: its content from the copied facts, its values by field", () => {
    const item: Projects.ItemVal = {
      itemId: 4,
      content: {
        type: "Issue",
        facts: {
          repoId: 11,
          owner: "acme",
          repo: "pin",
          number: 42,
          isPull: false,
          title: "Fix <hooks>",
          state: "open",
          stateReason: null,
          merged: false,
          type: null,
          author: null,
          assignees: [{ id: 9, login: "mona", type: "User" }],
          labels: [],
          milestone: null,
          parent: null,
          subIssues: { total: 0, completed: 0 },
          createdAt: T0,
          updatedAt: T0,
          closedAt: null,
        },
      },
      creator: { id: 9, login: "mona", type: "User" },
      position: 1,
      archivedAt: null,
      createdAt: T0,
      updatedAt: T0,
      values: [
        { fieldId: 3, kind: "option", optionId: "f75ad846" },
        { fieldId: 13, kind: "date", date: "2027-01-05" },
      ],
    };
    const shaped = itemShape(
      ORIGIN,
      project,
      item,
      [TITLE, STATUS, DUE, SPRINT],
      new Map([[4, "What it says now"]]),
    );
    expect(shaped).toMatchObject({
      id: 4,
      content_type: "Issue",
      content: {
        number: 42,
        body: "What it says now",
        html_url: ORIGIN + "/acme/pin/issues/42",
      },
      item_url: ORIGIN + "/api/v3/orgs/acme/projectsV2/3/items/4",
    });
    expect(shaped.fields).toMatchObject([
      {
        name: "Title",
        value: { raw: "Fix <hooks>", html: "Fix &#60;hooks&#62;", number: 42 },
      },
      { name: "Status", data_type: "single_select", value: { id: "f75ad846" } },
      { id: 13, name: "Due", data_type: "date", value: "2027-01-05" },
      { id: 12, name: "Sprint", data_type: "iteration", value: null },
    ]);
  });
});
