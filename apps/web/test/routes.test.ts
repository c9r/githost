// Every top-level page of the UI is a reserved login, so `/<login>` and `/<owner>/<repo>` can
// never be shadowed by one (or shadow one). Reads the sources as text: no build needed.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const pages = join(web, "src/pages");
const names = readFileSync(
  join(web, "../gateway/src/accounts/names.ts"),
  "utf8",
);
const nav = readFileSync(join(web, "src/lib/nav.ts"), "utf8");

const reserved = new Set(
  names
    .split("export const RESERVED")[1]
    .split(");")[0]
    .match(/"[^"]*"/g)!
    .flatMap((q) => q.slice(1, -1).split(" "))
    .filter(Boolean),
);
// The array literal as JSON: a formatter may leave a trailing comma, which JSON refuses.
const topLevel = JSON.parse(
  nav
    .split("export const TOP_LEVEL = ")[1]
    .split(" as const")[0]
    .replace(/,\s*\]$/, "]"),
);
/** pages/<x>: directories and files, minus dynamic routes; `foo.astro` and `foo.ts` are `foo`. */
const segments = readdirSync(pages)
  .filter((e) => !e.startsWith("[") && !e.startsWith("."))
  .map((e) => e.replace(/\.(astro|ts|js|md)$/, ""))
  .filter((e) => e !== "index");

test("every top-level page is in nav.ts TOP_LEVEL", () => {
  for (const s of segments)
    assert.ok(
      topLevel.includes(s),
      `pages/${s} is missing from TOP_LEVEL in lib/nav.ts`,
    );
});

test("every TOP_LEVEL segment is a page, and a reserved login (but '-', which no login can be)", () => {
  for (const s of topLevel) {
    assert.ok(
      segments.includes(s),
      `TOP_LEVEL has ${s}, but pages/ has no such page`,
    );
    if (s !== "-")
      assert.ok(
        reserved.has(s),
        `${s} isn't in RESERVED (apps/gateway/src/accounts/names.ts): ask plat-accounts`,
      );
  }
});

test("the built-in acceptance org isn't reserved away (its repositories live at /acceptance/<name>)", () => {
  assert.ok(!reserved.has("acceptance"));
});
