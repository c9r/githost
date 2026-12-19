// What /agents says beside an agent's words (lib/account/spoke-words.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { causeOfMany, causeWords } from "../src/lib/account/cause-words.ts";
import {
  actOf,
  mentionOf,
  type Spoke,
} from "../src/lib/account/spoke-words.ts";

const spoke = (id: number, login: string, at: number, text: string): Spoke => ({
  id,
  login,
  said: { text, at, issue: null },
  withheld: false,
  madeAt: 0,
  creator: null,
  working: false,
  asleep: false,
  retired: false,
  trouble: null,
  goal: null,
});
const of = spoke(1, "harbor/index-builder", 10, "On it.");

void test("the newest other agent of the same owner to name it since, in the sentence that does", () => {
  const rows = [
    of,
    spoke(
      2,
      "harbor/lead",
      30,
      "Two things. I'll restart index-builder now. Then docs.",
    ),
    spoke(3, "harbor/ops", 20, "@index-builder is down."),
    spoke(4, "acme/lead", 40, "index-builder broke."),
  ];
  assert.deepEqual(mentionOf(rows, of, 15), {
    login: "harbor/lead",
    at: 30,
    words: "I'll restart index-builder now.",
  });
  assert.equal(mentionOf(rows, of, 35), null);
});

void test("a longer name isn't it, and a name that's an ordinary word needs its @", () => {
  const longer = spoke(2, "harbor/lead", 30, "index-builder-2 is fine.");
  assert.equal(mentionOf([longer], of, 0), null);
  const docs = spoke(5, "harbor/docs", 1, "Hi.");
  const said = (t: string) =>
    mentionOf([spoke(2, "harbor/lead", 30, t)], docs, 0);
  assert.equal(said("The docs are done."), null);
  assert.equal(said("Over to @docs now.")?.words, "Over to @docs now.");
});

void test("a spent budget is funded, anything else started again, and one that goes on by itself left", () => {
  assert.equal(actOf("budget", null), "fund");
  assert.equal(actOf("budget-spent", null), "fund");
  assert.equal(actOf("runner-lost", null), "start");
  assert.equal(actOf("claude-limit", 99), "wait");
  assert.equal(causeWords("budget-spent"), causeWords("budget"));
});

void test("what stopped several agents is said of them all", () => {
  assert.equal(
    causeOfMany("credential"),
    "their machine isn't signed in to Claude",
  );
  assert.equal(causeOfMany("creator-left"), "the person they worked for left");
});
