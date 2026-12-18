// An org's audit log puts a branch rule in words, never its JSON (lib/account/audit.ts ruleWords).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ruleWords } from "../src/lib/account/rule-words.ts";

const off = {
  enforceAdmins: false,
  linearHistory: false,
  forcePushes: false,
  deletions: false,
  lock: false,
  conversationResolution: false,
  bypass: [],
  bypassTeams: [],
  mergeQueue: null,
};

void test("a rule asking for reviews and checks says what it asks for", () => {
  assert.equal(
    ruleWords({
      ...off,
      reviews: {
        count: 1,
        dismissStale: false,
        lastPush: false,
        codeOwners: false,
      },
      checks: { strict: false, contexts: ["gate", "license-scan"] },
    }),
    "Asks for 1 approving review and the checks gate and license-scan passing.",
  );
});

void test("a rule's merge queue, up-to-date branch and admins are said", () => {
  assert.equal(
    ruleWords({
      ...off,
      reviews: null,
      checks: { strict: true, contexts: ["ci"] },
      enforceAdmins: true,
      mergeQueue: { timeout: 60 },
    }),
    "Asks for the check ci passing, the branch up to date and merging through a queue; nobody may skip it, administrators included.",
  );
});

void test("a rule that asks nothing says so, and what it allows", () => {
  assert.equal(
    ruleWords({
      ...off,
      reviews: null,
      checks: null,
      forcePushes: true,
      bypass: ["a", "b"],
    }),
    "Asks nothing before a merge; force pushes are allowed and administrators and 2 more may skip it.",
  );
  assert.equal(ruleWords(null), "none");
});
