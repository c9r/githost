import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { refusedName } from "../src/lib/account/org-name.ts";

void describe("a refused organization name", () => {
  void it("says a reserved name is reserved, in plain words", () => {
    assert.equal(
      refusedName("settings", 'login: "settings" is reserved'),
      '"settings" is reserved: choose another name.',
    );
  });

  void it("says what a name may hold, without echoing the validator", () => {
    assert.equal(
      refusedName("x y", "login: must be letters, digits, '-' and '_'"),
      '"x y" can\'t be an organization\'s name: use letters, digits, ".", "-" and "_", starting with a letter or digit.',
    );
  });
});
