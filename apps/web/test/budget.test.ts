// Every page has a subrequest ceiling (tests/web/budget.ts), and every ceiling a page. The browser
// suite measures them, but it's long and seldom run: a page could arrive with none and nobody would
// hear of it. Why a ceiling at all: no request may make calls that grow with the data.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { CEILINGS, pageRoutes } from "../../../tests/web/budget.ts";

const { files } = pageRoutes(join(import.meta.dirname, "..", "src/pages"));

void test("every page has a ceiling in tests/web/budget.ts", () => {
  assert.deepEqual(
    files.filter((f) => CEILINGS[f] === undefined),
    [],
  );
});

void test("every ceiling is a page's (or a component's, served as an island)", () => {
  assert.deepEqual(
    Object.keys(CEILINGS).filter(
      (f) => !files.includes(f) && !f.startsWith("../components/"),
    ),
    [],
  );
});
