// What Claude Code checks before it loads a hooks module: `$` is only ever spelled `$.noun.event(...)`
// at a call site, never a noun handed on, read or bound (`$.store`, `const s = $.session`). One that
// breaks it doesn't load at all, and then nothing of the plugin runs: no budget, no deliveries, no
// wake (run.githost.ai, 2026-12-16: register.ts passed `$.store` on). Passing `$` itself is allowed.
//
//   node --test plugins/githost/test/load.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/** The source with comments, template text and strings blanked, so only code is read. */
function codeOf(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
    .replace(/\/\/.*$/gm, "")
    .replace(/`(?:[^`\\]|\\.)*`/g, (c) => c.replace(/[^\n]/g, " "))
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
}

/** Each `$.noun` not followed by `.event(`: what Claude Code refuses to load. */
function nounsHandedOn(source: string): string[] {
  const bad: string[] = [];
  codeOf(source)
    .split("\n")
    .forEach((line, i) => {
      for (const m of line.matchAll(/\$\.(\w+)/g)) {
        const rest = line.slice(m.index + m[0].length);
        if (!/^\??\.\w+\s*\(/.test(rest))
          bad.push(String(i + 1) + ": " + line.trim());
      }
    });
  return bad;
}

void test("the hooks module spells $ only as $.noun.event(...) at a call site", () => {
  const source = readFileSync(
    new URL("../hooks/register.ts", import.meta.url),
    "utf8",
  );
  assert.deepEqual(nounsHandedOn(source), []);
});

void test("the check finds a noun handed on, read or bound, and lets a call through", () => {
  assert.deepEqual(nounsHandedOn("void resend($.store, x);"), [
    "1: void resend($.store, x);",
  ]);
  assert.equal(nounsHandedOn("const s = $.session;").length, 1);
  assert.deepEqual(
    nounsHandedOn(
      [
        "await $.store.get(key);",
        "f($);",
        "// $.store in a comment",
        "say(`$.store in text`);",
      ].join("\n"),
    ),
    [],
  );
});
