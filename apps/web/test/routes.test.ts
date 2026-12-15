// Every top-level page of the UI is a reserved login, so `/<login>` and `/<owner>/<repo>` can
// never be shadowed by one (or shadow one). Reads the sources as text: no build needed.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { RESERVED as reserved } from "@githost/auth/names";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const pages = join(web, "src/pages");
const nav = readFileSync(join(web, "src/lib/nav.ts"), "utf8");

/** The text of `s` between `start` and the next `end` (the test fails if either is missing). */
function between(s: string, start: string, end: string): string {
  const i = s.indexOf(start);
  assert.ok(i >= 0, `no "${start}"`);
  const rest = s.slice(i + start.length);
  const j = rest.indexOf(end);
  assert.ok(j >= 0, `no "${end}" after "${start}"`);
  return rest.slice(0, j);
}
// The array literal as JSON: a formatter may leave a trailing comma, which JSON refuses.
const topLevel: unknown = JSON.parse(
  between(nav, "export const TOP_LEVEL = ", " as const").replace(
    /,\s*\]$/,
    "]",
  ),
);
assert.ok(
  Array.isArray(topLevel) &&
    topLevel.every((s): s is string => typeof s === "string"),
  "TOP_LEVEL in lib/nav.ts is a list of strings",
);
/** pages/<x>: directories and files, minus dynamic routes; `foo.astro` and `foo.ts` are `foo`. */
const segments = readdirSync(pages)
  .filter((e) => !e.startsWith("[") && !e.startsWith("."))
  .map((e) => e.replace(/\.(astro|ts|js|md)$/, ""))
  .filter((e) => e !== "index");

void test("every top-level page is in nav.ts TOP_LEVEL", () => {
  for (const s of segments)
    assert.ok(
      topLevel.includes(s),
      `pages/${s} is missing from TOP_LEVEL in lib/nav.ts`,
    );
});

void test("every TOP_LEVEL segment is a page, and a reserved login (but '-', which no login can be)", () => {
  for (const s of topLevel) {
    assert.ok(
      segments.includes(s),
      `TOP_LEVEL has ${s}, but pages/ has no such page`,
    );
    if (s !== "-")
      assert.ok(
        reserved.has(s),
        `${s} isn't in RESERVED (@githost/auth/names): ask auth's owner`,
      );
  }
});

void test("the pages auth redirects to are reserved logins: /join and /connect", () => {
  for (const s of ["join", "connect"])
    assert.ok(reserved.has(s), `${s} isn't in RESERVED (@githost/auth/names)`);
});

void test("the built-in acceptance org isn't reserved away (its repositories live at /acceptance/<name>)", () => {
  assert.ok(!reserved.has("acceptance"));
});
