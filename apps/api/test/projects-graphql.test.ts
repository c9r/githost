// gh project's GraphQL, as gh sends it (tests/gh/catalog.json records the live ones): each operation
// validates against the schema and plans within a small fixed number of subrequests, whatever the
// number of Projects, items or fields it pages through.
import {
  getOperationAST,
  parse,
  specifiedRules,
  validate,
  OverlappingFieldsCanBeMergedRule,
} from "graphql";
import { describe, expect, it } from "vitest";
import { planOf } from "../src/graphql/graphql-plan.ts";
import { schema } from "../src/graphql/graphql-schema.ts";
import { projectNodeId } from "@githost/github-shapes/ids";
import QUERIES from "./gh-projects-queries.json";

const RULES = specifiedRules.filter(
  (r) => r !== OverlappingFieldsCanBeMergedRule,
);
const PROJECT = projectNodeId("ProjectV2", 7);
const ITEM = projectNodeId("ProjectV2Item", 7, 3);
const FIELD = projectNodeId("ProjectV2SingleSelectField", 7, 3);

/** Each operation, the variables gh sends it, and the most subrequests it may plan. */
const CASES: readonly [
  keyof typeof QUERIES,
  Record<string, unknown>,
  number,
][] = [
  // The caller (3) and, past it, each source.
  ["UserOrgOwner", { login: "mona" }, 3 + 2],
  ["ViewerOwner", {}, 3],
  // A list: the account (1), the directory's page with its counts and the Tenant (2).
  [
    "UserProjects",
    { login: "mona", first: 30, firstFields: 0, firstItems: 0 },
    3 + 1 + 2,
  ],
  // A Project: the account, the directory and its GET / (fields in it), items(first: 0) counted.
  [
    "UserProject",
    { login: "mona", number: 1, firstFields: 100, firstItems: 0 },
    3 + 1 + 2,
  ],
  [
    "UserProjectWithItems",
    { login: "mona", number: 1, firstFields: 100, firstItems: 100, query: "" },
    3 + 1 + 2 + 1,
  ],
  [
    "OrgProjectWithFields",
    { login: "acme", number: 1, firstFields: 100, firstItems: 100 },
    3 + 1 + 2 + 1,
  ],
  [
    "CreateProjectV2",
    { input: { ownerId: "VV8x", title: "T" }, firstFields: 0, firstItems: 0 },
    3 + 3,
  ],
  [
    "AddItem",
    { input: { projectId: PROJECT, contentId: "I_kwDOAAABAA" } },
    3 + 1,
  ],
  [
    "CreateDraftItem",
    { input: { projectId: PROJECT, title: "T", body: "" } },
    3 + 1,
  ],
  ["DraftIssueByID", { id: projectNodeId("DraftIssue", 7, 3) }, 3 + 1],
  [
    "EditDraftIssueItem",
    { input: { draftIssueId: projectNodeId("DraftIssue", 7, 3), title: "T" } },
    3 + 1,
  ],
  [
    "UpdateItemValues",
    {
      input: {
        projectId: PROJECT,
        itemId: ITEM,
        fieldId: FIELD,
        value: { text: "x" },
      },
    },
    3 + 1,
  ],
  [
    "ClearItemFieldValue",
    { input: { projectId: PROJECT, itemId: ITEM, fieldId: FIELD } },
    3 + 1,
  ],
  [
    "CreateField",
    { input: { projectId: PROJECT, name: "F", dataType: "TEXT" } },
    3 + 1,
  ],
];

describe("gh project's GraphQL", () => {
  for (const [name, variables, most] of CASES)
    it(`${name} validates and plans at most ${String(most)} subrequests`, () => {
      const doc = parse(QUERIES[name]);
      expect(validate(schema, doc, RULES).map((e) => e.message)).toEqual([]);
      const op = getOperationAST(doc);
      if (op === null || op === undefined) throw new Error("no operation");
      const plan = planOf(schema, doc, op, variables);
      expect(plan.errors.map((e) => e.message)).toEqual([]);
      expect(plan.subrequests).toBeLessThanOrEqual(most);
    });

  it("refuses a Project's fields read on every Project of a list", () => {
    const doc = parse(
      'query{user(login:"mona"){projectsV2(first:30){nodes{fields(first:5){nodes{__typename}}}}}}',
    );
    const op = getOperationAST(doc);
    if (op === null || op === undefined) throw new Error("no operation");
    const plan = planOf(schema, doc, op, {});
    expect(plan.errors.map((e) => e.extensions["type"])).toContain(
      "RESOURCE_LIMITS_EXCEEDED",
    );
  });
});
