import assert from "node:assert/strict";
import { test } from "node:test";
import { routeOf, wikiComparePath, wikiVersionPath } from "../src/lib/wiki.ts";
import { touched, versionsOf } from "../src/lib/wiki-history.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);

void test("a page's version, its compare, and its history are GitHub's addresses", () => {
  assert.equal(wikiVersionPath("o/r", "Home", A), `/o/r/wiki/Home/${A}`);
  assert.equal(
    wikiComparePath("o/r", "Plan", A, B),
    `/o/r/wiki/Plan/_compare/${A}...${B}`,
  );
  assert.deepEqual(routeOf(`Plan/${A}`), {
    name: "Plan",
    view: "version",
    arg: A,
  });
  assert.equal(routeOf(`Plan/_compare/${A}...${B}`)?.arg, `${A}...${B}`);
  assert.equal(routeOf("Plan/_compare")?.view, "compare");
  // A folder's page still reads at its own address.
  assert.equal(routeOf("plans/Plan")?.moved, true);
});

void test("what a compare address names", () => {
  assert.deepEqual(versionsOf(A), { edit: A });
  assert.deepEqual(versionsOf(`${A}...${B}`), { from: A, to: B });
  for (const bad of ["", "main", `${A}...`, `${A}..${B}`, `${A}...${B}...${A}`])
    assert.equal(versionsOf(bad), null);
});

void test("an edit says which sections it touched, and nothing where that wouldn't help", () => {
  const page =
    "# Plan\n\nWhy.\n\n## Now\n\nA.\n\n## Next\n\nB.\n\n## Later\n\nC.\n";
  assert.equal(touched(page, page.replace("B.", "B2.")), "Next");
  assert.equal(
    touched(page, page.replace("A.", "A2.").replace("B.", "B2.")),
    "Now and Next",
  );
  assert.equal(
    touched(page, page.replace(/([ABC])\./g, "$12.")),
    "Now and 2 more sections",
  );
  assert.equal(touched(page, page.replace("Why.", "Because.")), "the opening");
  assert.equal(touched(page, `${page}\n## Never\n\nD.\n`), "Never");
  assert.equal(touched(page, page.replaceAll("\n", "\r\n")), "");
  assert.equal(touched("One line.\n", "Another.\n"), "");
  // A comment in a code block is no heading.
  const code = "## Run\n\n```sh\n## not one\nls\n```\n";
  assert.equal(touched(code, code.replace("ls", "ls -l")), "Run");
});
