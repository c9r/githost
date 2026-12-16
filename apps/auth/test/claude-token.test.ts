// Whose agents run on the operator's own Claude token (claude.ts runsOnToken).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runsOnToken } from "../src/claude/claude.ts";

void describe("the operator's Claude token", () => {
  void it("is for the one account the deployment names, and for none when it names none", () => {
    assert.equal(runsOnToken("101", 101), true);
    for (const setting of ["", "0", "10", "1011", " 101", "101,102", "*"])
      for (const account of [101, 102])
        assert.equal(runsOnToken(setting, account), false, setting);
    assert.equal(runsOnToken("", 0), false);
  });
});
