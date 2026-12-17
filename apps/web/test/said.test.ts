// lib/said.ts: what an act quotes of what the agent said, so a comment's row says what it answered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { saidOf } from "../src/lib/said.ts";

void test("an act quotes the opening of what was said, as plain words", () => {
  assert.equal(
    saidOf("**Both done.** Saturday is closed now.\n\nDetails below."),
    "Both done. Saturday is closed now.",
  );
  // Past code and a list's mark; code spans keep their words.
  assert.equal(
    saidOf(
      "```ts\nconst x = 1;\n```\n\n- It's ready for you to try: run `npm start`.",
    ),
    "It's ready for you to try: run npm start.",
  );
  assert.equal(saidOf("# Heading\n\nSee [the plan](PLAN.md)."), "Heading");
  // A long opening is cut at a word.
  const long = saidOf(`${"word ".repeat(60)}end`, 40);
  assert.ok(
    long !== undefined &&
      long.length <= 41 &&
      long.endsWith("…") &&
      !long.includes("wo…"),
    long,
  );
  // Nothing said: nothing quoted.
  assert.equal(saidOf(""), undefined);
  assert.equal(saidOf(null), undefined);
  assert.equal(saidOf("```\nonly code\n```"), undefined);
});
