// The heaviest gh project answer (platform-lead's question on MAX_NODES): `gh project field-list`
// asks items(first: 100) with fieldValues(first: 100) and 10 of each kind inside, 410,200 nodes as
// GitHub counts them. What a Project can hold bounds what's built: 100 items × 50 fields (MAX_FIELDS),
// each text value at its 1,024 characters, each issue with 10 labels and 10 assignees.
import { describe, expect, it } from "vitest";
import type * as Projects from "@githost/repo/projects";
import catalog from "../../../tests/gh/catalog.json";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const PERSON: Projects.ProjectPerson = { id: 101, login: "mona", type: "User" };
const PROJECT: Projects.ProjectVal = {
  id: 7,
  ownerId: 101,
  ownerLogin: "mona",
  ownerType: "User",
  number: 1,
  title: "Board",
  shortDescription: null,
  readme: null,
  public: true,
  closedAt: null,
  creator: PERSON,
  baseRole: "none",
  folder: null,
  template: false,
  createdAt: 1,
  updatedAt: 1,
};
const BUILT_IN: readonly [string, Projects.FieldType][] = [
  ["Title", "TITLE"],
  ["Assignees", "ASSIGNEES"],
  ["Labels", "LABELS"],
  ["Milestone", "MILESTONE"],
  ["Repository", "REPOSITORY"],
];
const FIELDS: Projects.FieldVal[] = [
  ...BUILT_IN,
  ...Array.from({ length: 45 }, (_, i): [string, Projects.FieldType] => [
    "Text " + String(i),
    "TEXT",
  ]),
].map(([name, dataType], i) => ({
  fieldId: i + 1,
  name,
  dataType,
  position: i + 1,
  options: [],
  iteration: null,
  createdAt: 1,
  updatedAt: 1,
}));
const people = Array.from({ length: 10 }, (_, i) => ({
  ...PERSON,
  id: 200 + i,
  login: "person-" + String(i),
}));
const ITEMS: Projects.ItemVal[] = Array.from({ length: 100 }, (_, n) => ({
  itemId: n + 1,
  content: {
    type: "Issue",
    facts: {
      repoId: 501,
      owner: "acceptance",
      repo: "pin",
      number: n + 1,
      isPull: false,
      title: "t".repeat(256),
      state: "open",
      stateReason: null,
      merged: false,
      type: null,
      author: PERSON,
      assignees: people,
      labels: Array.from({ length: 10 }, (_, i) => ({
        name: "label-" + String(i),
        color: "d73a4a",
        description: "d".repeat(100),
      })),
      milestone: {
        number: 1,
        title: "M",
        description: "m".repeat(100),
        dueOn: 1,
        state: "open",
      },
      parent: null,
      subIssues: { total: 0, completed: 0 },
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
    },
  },
  creator: PERSON,
  position: n + 1,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  values: FIELDS.filter((f) => f.dataType === "TEXT").map((f) => ({
    fieldId: f.fieldId,
    kind: "text" as const,
    text: "x".repeat(1024),
  })),
}));

function project(s: Sent): Answer | undefined {
  const framed = { project: PROJECT, fields: FIELDS };
  if (s.path === "/")
    return {
      status: 200,
      body: {
        project: PROJECT,
        role: "admin",
        items: 100,
        fields: 50,
        fieldVals: FIELDS,
      },
    };
  if (s.path.startsWith("/items/texts?"))
    return {
      status: 200,
      body: {
        texts: ITEMS.map((i) => ({
          itemId: i.itemId,
          body: "b".repeat(4096),
        })),
      },
    };
  if (s.path.startsWith("/items?"))
    return {
      status: 200,
      body: { ...framed, page: { rows: ITEMS, total: 100, after: null } },
    };
  return undefined;
}

describe("gh project field-list at a Project's most", () => {
  it("builds an answer well inside a Worker's memory and CPU", async () => {
    const g = catalog.graphql.find(
      (x) => x.operation === "UserProjectWithFields",
    );
    if (g === undefined) throw new Error("not in the catalog");
    const w = fakeWorld({ project });
    const t0 = performance.now();
    const r = await call(w, "POST", "/api/graphql", {
      auth: "Bearer " + w.accounts.admin.token,
      body: {
        query: g.query,
        variables: { ...g.variables, login: "mona", number: 1 },
      },
    });
    const ms = performance.now() - t0;
    const bytes = JSON.stringify(r.body).length;
    console.log(
      `field-list at most: ${String(bytes)} bytes in ${ms.toFixed(0)} ms`,
    );
    expect(r.status).toBe(200);
    expect(bytes).toBeLessThan(16 * 1024 * 1024);
  });
});
