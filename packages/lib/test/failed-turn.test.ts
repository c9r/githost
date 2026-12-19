// A failed turn's own text as its cause (src/failed-turn.ts): none of the text passes through.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { failedCause, failedWhy } from "../src/failed-turn.ts";

const SPENT =
  "this agent's budget is spent, so the call wasn't made: whoever is above it can raise it";
const REFUSED = "Claude's API refused the turn";

const CAUSES: readonly (readonly [string, string])[] = [
  ["API Error: 400 T" + SPENT.slice(1) + " tgraw", SPENT],
  ["You've hit your weekly limit tgraw", "Claude's usage limit was reached"],
  ["5-hour limit reached", "Claude's usage limit was reached"],
  ["You've hit your context limit tgraw", REFUSED],
  ["context limit reached tgraw", REFUSED],
  ["API Error: 401 tgraw", "Claude refused its sign-in"],
  ["API Error: 403 tgraw", "Claude refused its sign-in"],
  ["API Error: 429 tgraw", "Claude was busy and asked it to wait"],
  ["API Error: 529 tgraw", "Claude was unavailable (529)"],
  ["API Error: 400 tgraw", REFUSED + " (400)"],
  ["tgraw", REFUSED],
  [
    "The model refused its last turn, and would refuse it again. tgraw",
    REFUSED,
  ],
  ["", REFUSED],
];

void describe("a failed turn's cause", () => {
  void it("is one of a few, with none of the turn's own text, and reads the same again", () => {
    for (const [text, cause] of CAUSES) {
      assert.equal(failedCause(text), cause, text);
      assert.equal(failedCause(cause), cause, cause);
      assert.equal(failedCause(cause + " tgraw").includes("tgraw"), false);
      for (const failed of ["", "failed: "])
        assert.equal(
          failedWhy(failed + "its last turn failed: " + text),
          failed + "its last turn failed: " + cause,
        );
    }
  });

  void it("says githostd's own sentences as they are", () => {
    const source = readFileSync(
      new URL("../../../crates/githostd/src/cause.rs", import.meta.url),
      "utf8",
    );
    for (const cause of ["BudgetSpent", "Credential", "TurnRefused"]) {
      const sentence = new RegExp(
        "Cause::" + cause + ' => "([^"]+ [^"]+)"',
      ).exec(source)?.[1];
      assert.ok(sentence !== undefined, cause);
      assert.equal(failedCause(sentence), sentence);
    }
  });

  void it("leaves any other why as it was, less the words a given-up wait quoted", () => {
    const gaveUp =
      "failed: still on its limit after 24 waits in a row, so it isn't woken again until someone does";
    assert.equal(failedWhy(gaveUp + " (its last turn failed: tgraw)"), gaveUp);
    for (const why of [
      "stopped",
      "",
      "renewed by mona",
      "failed: every container is in use",
      gaveUp,
    ])
      assert.equal(failedWhy(why), why);
  });
});
