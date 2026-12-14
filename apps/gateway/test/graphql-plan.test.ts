// /api/graphql's plan (api/graphql/plan.ts): computed from the query alone, before any call.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  getOperationAST,
  parse,
  validate,
  specifiedRules,
  OverlappingFieldsCanBeMergedRule,
} from "graphql";
import { planOf, MAX_PLAN, MAX_REPOS } from "../src/api/graphql/plan";
import { schema } from "../src/api/graphql/schema";
import { nodeId, parseNodeId } from "../src/api/graphql/ids";
import { GH } from "./graphql-gh-texts";

const RULES = specifiedRules.filter(
  (r) => r !== OverlappingFieldsCanBeMergedRule,
);
const plan = (q: string, v: Record<string, unknown> = {}) => {
  const doc = parse(q);
  expect(validate(schema, doc, RULES)).toEqual([]);
  return planOf(schema, doc, getOperationAST(doc)!, v);
};
const V = {
  owner: "acceptance",
  repo: "demo",
  name: "demo",
  pr_number: 1,
  number: 1,
  limit: 100,
  id: nodeId("PullRequest", { id: 1, owner: "acceptance", name: "demo" }, 1),
};

describe("gh's texts plan within the budget", () => {
  for (const [k, q] of Object.entries(GH))
    it(k, () => {
      const p = plan(q, V);
      expect(p.errors.map((e) => e.message)).toEqual([]);
      expect(p.subrequests).toBeLessThanOrEqual(MAX_PLAN);
      expect(p.repos.map((r) => r.full)).toEqual(["acceptance/demo"]);
    });
  it("pr view: authorize 3 + the pull's view 7 (comments, head checks within it)", () => {
    expect(plan(GH.prView, V).subrequests).toBe(10);
  });
  it("pr checks: the pull's view once (head checks, required contexts)", () => {
    expect(plan(GH.prChecks, V).subrequests).toBe(3 + 7);
  });
  it("pr checks past 100 contexts: the view reads the cursor's page, at no extra call", () => {
    const p = plan(GH.prChecks, { ...V, endCursor: "Y3Vyc29yOjk5" });
    expect([p.subrequests, p.contextsAfter, p.errors]).toEqual([
      3 + 7,
      "Y3Vyc29yOjk5",
      [],
    ]);
    const two = `query($a: String, $b: String) { repository(owner:"a", name:"b") { pullRequest(number: 1) { commits(last: 1) { nodes { commit { statusCheckRollup { x: contexts(first: 1, after: $a) { totalCount } y: contexts(first: 1, after: $b) { totalCount } } } } } } } }`;
    expect(
      plan(two, { a: null, b: "Y3Vyc29yOjk5" }).errors.map(
        (e) => e.extensions.type,
      ),
    ).toEqual(["RESOURCE_LIMITS_EXCEEDED"]);
    expect(plan(two, { a: "Y3Vyc29yOjk5", b: "Y3Vyc29yOjk5" }).errors).toEqual(
      [],
    );
  });
  it("past the view: comments after a cursor, another commit's checks", () => {
    const pr = (sel: string) =>
      `query${sel.includes("$after") ? "($after: String)" : ""} { repository(owner:"a", name:"b") { pullRequest(number: 1) { ${sel} } } }`;
    expect(
      plan(pr(`comments(first: 10, after: $after) { totalCount }`), {
        after: "Y3Vyc29yOjk5",
      }).subrequests,
    ).toBe(3 + 7 + 1);
    expect(plan(pr(`comments(last: 1) { totalCount }`)).subrequests).toBe(
      3 + 7,
    );
    const other = pr(
      `reviews(first: 1) { nodes { commit { statusCheckRollup { state } } } }`,
    );
    expect(plan(other).subrequests).toBe(3 + 7 + 1);
  });
  it("issue and pr lists: one list call whatever the page size", () => {
    expect(plan(GH.issueList, V).subrequests).toBe(4);
    expect(plan(GH.prList, V).subrequests).toBe(4);
  });
});

describe("refusals, before any call", () => {
  const errs = (q: string, v = {}) =>
    plan(q, v).errors.map((e) => e.extensions.type);
  it("connections need first or last, ≤ 100", () => {
    expect(
      errs(
        `{ repository(owner:"a", name:"b") { issues { nodes { number } } } }`,
      ),
    ).toEqual(["MISSING_PAGINATION_BOUNDARIES"]);
    expect(
      errs(
        `{ repository(owner:"a", name:"b") { issues(first: 101) { nodes { number } } } }`,
      ),
    ).toEqual(["EXCESSIVE_PAGINATION"]);
    expect(
      errs(`{ repository(owner:"a", name:"b") { issues { totalCount } } }`),
    ).toEqual([]);
  });
  it("a per-object call under a list", () => {
    expect(
      errs(
        `{ repository(owner:"a", name:"b") { pullRequests(first: 5) { nodes { reviews(first: 5) { totalCount } } } } }`,
      ),
    ).toContain("RESOURCE_LIMITS_EXCEEDED");
    expect(
      errs(
        `{ repository(owner:"a", name:"b") { issues(first: 5) { nodes { comments(first: 5) { totalCount } } } } }`,
      ),
    ).toContain("RESOURCE_LIMITS_EXCEEDED");
  });
  it("createPullRequest from a fork: POST …/pulls' fork path (7), the fork not authorized here", () => {
    const base = nodeId("Repository", {
      id: 1,
      owner: "acceptance",
      name: "demo",
    });
    const fork = nodeId("Repository", { id: 2, owner: "fern", name: "demo" });
    const q = `mutation PullRequestCreate($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { id url } } }`;
    const p = plan(q, {
      input: {
        repositoryId: base,
        headRepositoryId: fork,
        baseRefName: "main",
        headRefName: "x",
        title: "t",
      },
    });
    expect([p.errors, p.subrequests, p.repos.map((r) => r.full)]).toEqual([
      [],
      3 + 7,
      ["acceptance/demo"],
    ]);
    expect(
      plan(q, {
        input: {
          repositoryId: base,
          headRepositoryId: base,
          baseRefName: "main",
          headRefName: "x",
          title: "t",
        },
      }).subrequests,
    ).toBe(3 + 3);
  });
  it("too many repositories", () => {
    const q = `{ ${Array.from({ length: MAX_REPOS + 1 }, (_, i) => `r${i}: repository(owner:"a", name:"b${i}") { name }`).join(" ")} }`;
    expect(errs(q)).toContain("RESOURCE_LIMITS_EXCEEDED");
  });
  it("more subrequests than the planner's limit", () => {
    const q = `{ a: repository(owner:"a", name:"b") { p1: pullRequest(number: 1) { title } p2: pullRequest(number: 2) { title } } }`;
    expect(plan(q).subrequests).toBe(3 + 14);
    expect(errs(q)).toContain("RESOURCE_LIMITS_EXCEEDED");
  });
  it("repositories named only by node ids count", () => {
    const id = nodeId("Issue", { id: 9, owner: "o", name: "r" }, 3);
    expect(
      plan(
        `mutation($i: AddCommentInput!) { addComment(input: $i) { clientMutationId } }`,
        { i: { subjectId: id, body: "x" } },
      ).repos.map((r) => r.full),
    ).toEqual(["o/r"]);
  });
  it("every id in a list counts, past the 50th too", () => {
    const label = (i: number, repo: string) =>
      nodeId("Label", { id: 1, owner: "o", name: repo }, `l${i}`);
    const labelIds = Array.from({ length: 60 }, (_, i) =>
      label(i, i < 55 ? "r" : `r${i}`),
    );
    const p = plan(
      `mutation($i: CreateIssueInput!) { createIssue(input: $i) { clientMutationId } }`,
      { i: { repositoryId: label(0, "r"), title: "x", labelIds } },
    );
    expect(p.repos.length).toBe(6);
    expect(p.errors.map((e) => e.message).join()).toContain(
      `at most ${MAX_REPOS} are allowed`,
    );
  });
});

describe("node ids", () => {
  it("round-trip with the repository's id and name", () => {
    const id = nodeId(
      "Label",
      { id: 12, owner: "Acme", name: "w.x" },
      "needs: review/now",
    );
    expect(parseNodeId(id)).toEqual({
      type: "Label",
      repoId: 12,
      owner: "Acme",
      name: "w.x",
      key: "needs: review/now",
    });
    expect(parseNodeId("VV8x")).toBeNull();
    expect(parseNodeId("I_!!")).toBeNull();
  });
});

describe("a body that is JSON but no object", () => {
  it("answers as one with no query, not a 500", async () => {
    for (const body of ["null", "3", '"q"']) {
      const r = await SELF.fetch("http://h/api/graphql", {
        method: "POST",
        headers: {
          authorization: "Bearer test-admin",
          "content-type": "application/json",
        },
        body,
      });
      const text = await r.text();
      expect(r.status, `${body}: ${text}`).toBe(200);
      expect(text, body).toContain("errors");
    }
  });
});
