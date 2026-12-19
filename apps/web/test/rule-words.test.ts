// A branch rule as the rules page says it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ruleWords } from "../src/lib/rule-words.ts";

const open = {
  reviews: null,
  checks: null,
  enforceAdmins: true,
  linearHistory: false,
  forcePushes: true,
  deletions: true,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
  blockCreations: false,
};

void test("a rule that asks for nothing says nothing", () => {
  assert.deepEqual(ruleWords(open), []);
});

void test("a rule says each thing a change has to pass", () => {
  assert.deepEqual(
    ruleWords({
      ...open,
      reviews: {
        count: 2,
        dismissStale: true,
        lastPush: true,
        codeOwners: true,
      },
      checks: { strict: true, contexts: ["build"], runner: ["build"] },
      conversationResolution: true,
      linearHistory: true,
      forcePushes: false,
      deletions: false,
    }),
    [
      "Changes go through a pull request with 2 approvals.",
      "A new push takes back the approvals given before it.",
      "Someone other than whoever pushed last has to approve.",
      "The owners of the files changed have to approve.",
      "Every review conversation has to be resolved.",
      "These checks have to pass, with the branch up to date:",
      "History stays linear: no merge commits.",
      "Force pushes are refused.",
      "Deleting the branch is refused.",
    ],
  );
});

void test("no approval asked for, no word of approvals", () => {
  assert.deepEqual(
    ruleWords({
      ...open,
      reviews: {
        count: 0,
        dismissStale: true,
        lastPush: false,
        codeOwners: false,
      },
      checks: { strict: false, contexts: [], runner: [] },
    }),
    ["Changes go through a pull request."],
  );
});

void test("a rule that refuses new branches says so", () => {
  assert.deepEqual(ruleWords({ ...open, blockCreations: true }), [
    "Creating a branch it covers is refused.",
  ]);
});
