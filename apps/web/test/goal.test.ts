// A goal as a person types it in a form, and as the pages show it: an issue, an issue file, words,
// or an issue or file with words after it (product-head, 2026-12-16: goals can be plain text).
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import {
  GOAL_TEXT_MAX,
  goalInput,
  goalOfKey,
  goalWords,
  parseGoal,
} from "../src/lib/goal.ts";

void describe("a goal typed in a form", () => {
  void test("is an issue, an issue file, either with words, or words alone", () => {
    assert.deepEqual(parseGoal(" mona/site#12 "), {
      repo: "mona/site",
      number: 12,
    });
    assert.deepEqual(parseGoal("mona/site/issues/next.md"), {
      repo: "mona/site",
      path: "issues/next.md",
    });
    assert.deepEqual(parseGoal("mona/site#12: only the mobile half"), {
      repo: "mona/site",
      number: 12,
      text: "only the mobile half",
    });
    assert.deepEqual(parseGoal("mona/site/issues/next.md — the first part"), {
      repo: "mona/site",
      path: "issues/next.md",
      text: "the first part",
    });
    assert.deepEqual(parseGoal("Make the login page load in under a second"), {
      text: "Make the login page load in under a second",
    });
    assert.equal(parseGoal("  "), null);
  });

  void test("refuses an issue mistyped, and words past the most", () => {
    assert.equal(parseGoal("mona/site#x"), undefined);
    assert.equal(parseGoal("mona/site#12x"), undefined);
    assert.equal(parseGoal("x".repeat(GOAL_TEXT_MAX + 1) + " y"), undefined);
  });

  void test("shows again as it was typed", () => {
    for (const typed of [
      "mona/site#12",
      "mona/site/issues/next.md",
      "mona/site#12: only the mobile half",
      "Make the login page load in under a second",
    ])
      assert.equal(goalInput(parseGoal(typed) ?? null), typed);
  });
});

void describe("a goal shown", () => {
  void test("names an issue by its number, and words cut to a line", () => {
    assert.equal(
      goalWords({ repo: "mona/site", number: 12, text: "x" }),
      "mona/site#12",
    );
    assert.equal(goalWords({ text: "Ship\n  it" }), "Ship it");
    assert.equal(goalWords({ text: "y".repeat(100) }).length, 80);
  });

  void test("reads auth's keys: an issue's, a file's, and words in quotes", () => {
    assert.deepEqual(goalOfKey("mona/site#12"), {
      repo: "mona/site",
      number: 12,
    });
    assert.deepEqual(goalOfKey("mona/site:issues/next.md"), {
      repo: "mona/site",
      path: "issues/next.md",
    });
    assert.deepEqual(goalOfKey('"Ship it"'), { text: "Ship it" });
    assert.equal(goalOfKey("nonsense"), undefined);
  });
});
