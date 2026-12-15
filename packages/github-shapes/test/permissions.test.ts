import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isRole, permissionsOf, rank } from "../src/permissions.ts";

void describe("permissions", () => {
  void it("grants each role what GitHub's permissions object says", () => {
    assert.deepEqual(permissionsOf(null), {
      admin: false,
      maintain: false,
      push: false,
      triage: false,
      pull: false,
    });
    assert.deepEqual(permissionsOf("triage"), {
      admin: false,
      maintain: false,
      push: false,
      triage: true,
      pull: true,
    });
    assert.deepEqual(permissionsOf("admin"), {
      admin: true,
      maintain: true,
      push: true,
      triage: true,
      pull: true,
    });
  });

  void it("ranks roles and recognizes only real ones", () => {
    assert.equal(rank(undefined), 0);
    assert.ok(rank("write") > rank("triage"));
    assert.equal(isRole("maintain"), true);
    assert.equal(isRole("owner"), false);
    assert.equal(isRole(3), false);
  });
});
