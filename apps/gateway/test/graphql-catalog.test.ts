// Every GraphQL text gh sends (tests/gh/catalog.json, recorded from the wire) validates against
// the schema and plans within its operation's ceiling (src/api/graphql/ceilings.ts), with the
// variables it was recorded with: a gh upgrade that adds a text fails here until it's audited.
import { describe, expect, it } from "vitest";
import {
  getOperationAST,
  parse,
  validate,
  specifiedRules,
  OverlappingFieldsCanBeMergedRule,
} from "graphql";
import catalog from "../../../tests/gh/catalog.json";
import { GRAPHQL_CEILINGS } from "../src/api/graphql/ceilings";
import { MAX_PLAN, planOf } from "../src/api/graphql/plan";
import { schema } from "../src/api/graphql/schema";

const RULES = specifiedRules.filter(
  (r) => r !== OverlappingFieldsCanBeMergedRule,
);

describe("gh's recorded GraphQL texts", () => {
  it("are there to check", () => {
    expect(catalog.graphql.length).toBeGreaterThan(0);
  });
  for (const g of catalog.graphql)
    it(`${g.operation ?? "(anonymous)"} ${g.sha256} (${g.commands.join(", ")})`, () => {
      const doc = parse(g.query);
      expect(validate(schema, doc, RULES).map((e) => e.message)).toEqual([]);
      const p = planOf(schema, doc, getOperationAST(doc)!, g.variables);
      expect(p.errors.map((e) => e.message)).toEqual([]);
      expect(p.subrequests).toBeLessThanOrEqual(MAX_PLAN);
      // A named operation has an audited ceiling; gh api's own texts are bounded by MAX_PLAN.
      if (g.operation !== null) {
        const ceiling = GRAPHQL_CEILINGS[g.operation];
        expect(ceiling, `${g.operation}: no ceiling: audit it`).toBeDefined();
        expect(p.subrequests).toBeLessThanOrEqual(ceiling!);
      }
    });
});
