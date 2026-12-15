// Every top-level page of the UI is a reserved login, so `/<login>` and `/<owner>/<repo>` can
// never be shadowed by one (or shadow one). Reads the sources as text: no build needed.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { RESERVED as reserved } from "@githost/auth/names";
import { PUBLIC_PATTERNS, PUBLIC_ROUTES } from "@githost/auth/routes";
import { pendingPage } from "../src/lib/pending-pages.ts";
import { routePattern } from "./gateway-pages.ts";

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

/** Every page's route pattern, from src/pages. */
function pagePatterns(dir = pages): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? pagePatterns(join(dir, e.name))
      : /\.(astro|ts)$/.test(e.name)
        ? [routePattern(join(dir, e.name))]
        : [],
  );
}

/** Pages auth sends a browser to that web doesn't have yet. May only shrink. */
const NOT_YET = new Set(["/connect"]);

void test("every page auth redirects a browser to is web's, and is served (but pending areas)", () => {
  const have = new Set(pagePatterns());
  const targets = new Set(PUBLIC_ROUTES.flatMap((r) => r.redirects));
  for (const t of targets) {
    assert.ok(
      !PUBLIC_PATTERNS.some((p) =>
        p.endsWith("*") ? t.startsWith(p.slice(0, -1)) : t === p,
      ),
      `${t} is under auth's own routes, where web's page can't be reached`,
    );
    if (NOT_YET.has(t)) {
      assert.ok(!have.has(t), `${t} is a page now: take it off NOT_YET`);
      continue;
    }
    assert.ok(have.has(t), `auth redirects to ${t}, which web has no page for`);
  }
  // The sign-in pages are served: a browser auth sends there must not land on a 404.
  for (const t of [
    "/signin",
    "/join",
    "/join/refused",
    "/join/claim",
    "/join/link",
  ]) {
    assert.ok(targets.has(t), `auth no longer redirects to ${t}`);
    assert.ok(!pendingPage(t), `${t} is pending`);
  }
});
