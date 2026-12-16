// gh project's GraphQL, as gh sent it (tests/gh/catalog.json, recorded by tests/gh cmd-project): each
// operation plans a small fixed number of subrequests, whatever the number of Projects, items or
// fields it pages through (graphql.test.ts runs each against the fakes and holds it to its plan).
import {
  getOperationAST,
  parse,
  type DocumentNode,
  type OperationDefinitionNode,
} from "graphql";
import { describe, expect, it } from "vitest";
import catalog from "../../../tests/gh/catalog.json";
import { planOf } from "../src/graphql/graphql-plan.ts";
import { schema } from "../src/graphql/graphql-schema.ts";
import { CALLER_CALLS } from "../src/routes.ts";

/** Each gh project operation and its subrequests past the caller's: why, in the source names. */
const MOST: Readonly<Record<string, number>> = {
  // account (1) for each of user and organization.
  UserOrgOwner: 2,
  // account (1), projectList: the directory's page with its counts, the Tenant (2).
  UserProjects: 3,
  // account (1), projectByNumber: the directory and the Project's GET / with its fields (2).
  UserProject: 3,
  // As UserProject, and a page of items (1).
  UserProjectWithFields: 4,
  UserProjectWithItems: 4,
  // The owner by id, the Tenant's POST /projects (and a link when a repository is named) (3).
  CreateProjectV2: 3,
  // The issue's repository opened (2), its issue read (2).
  GetIssueOrPullRequest: 4,
  // gh issue view / gh pr view: the repository opened (2), the issue read (2), its Projects
  // (issueProjectItems: its Repo, the directory's rows, the owner's Tenant) (3).
  IssueProjectItems: 7,
  PullRequestProjectItems: 7,
  // The content's repository opened (2), the Project's one write (1).
  AddItem: 3,
  // The Project's one write.
  CreateField: 1,
  CreateDraftItem: 1,
  UpdateItemValues: 1,
  ClearItemFieldValue: 1,
  EditDraftIssueItem: 1,
  DeleteProject: 1,
};

function operation(text: string): {
  doc: DocumentNode;
  op: OperationDefinitionNode;
} {
  const doc = parse(text);
  const op = getOperationAST(doc);
  if (op === null || op === undefined) throw new Error("no operation");
  return { doc, op };
}

describe("gh project's GraphQL", () => {
  const seen = new Set<string>();
  for (const g of catalog.graphql) {
    const most = g.operation === null ? undefined : MOST[g.operation];
    if (most === undefined) continue;
    seen.add(g.operation ?? "");
    it(`${g.operation ?? ""} plans at most the caller's and ${String(most)}`, () => {
      const { doc, op } = operation(g.query);
      const plan = planOf(schema, doc, op, g.variables);
      expect(plan.errors.map((e) => e.message)).toEqual([]);
      expect(plan.subrequests).toBeLessThanOrEqual(CALLER_CALLS + most);
    });
  }

  it("has every operation gh project (and gh issue view's Projects) sent in its catalog", () => {
    expect([...seen].sort()).toEqual(Object.keys(MOST).sort());
  });

  it("answers an issue's items' Status from its Repo, and refuses what only each Project has", () => {
    const ask = (item: string) => {
      const { doc, op } = operation(
        'query{repository(owner:"mona",name:"pin"){issue(number:1){projectItems(first:100){nodes{' +
          item +
          "}}}}}",
      );
      return planOf(schema, doc, op, {}).errors.map(
        (e) => e.extensions["type"],
      );
    };
    expect(
      ask(
        'id project{id title} status:fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{optionId name}}',
      ),
    ).toEqual([]);
    expect(ask("content{__typename}")).toContain("RESOURCE_LIMITS_EXCEEDED");
    expect(ask('fieldValueByName(name:"Due"){__typename}')).toContain(
      "RESOURCE_LIMITS_EXCEEDED",
    );
    expect(ask("project{fields(first:5){nodes{__typename}}}")).toContain(
      "RESOURCE_LIMITS_EXCEEDED",
    );
  });

  it("refuses a Project's fields read on every Project of a list", () => {
    const { doc, op } = operation(
      'query{user(login:"mona"){projectsV2(first:30){nodes{fields(first:5){nodes{__typename}}}}}}',
    );
    expect(
      planOf(schema, doc, op, {}).errors.map((e) => e.extensions["type"]),
    ).toContain("RESOURCE_LIMITS_EXCEEDED");
  });
});
