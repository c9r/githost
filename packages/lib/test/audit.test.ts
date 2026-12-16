// What another object's cause may put in an audit entry (src/audit.ts parseCause): only the fields
// an act has, since an entry can never be changed afterward.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCause } from "../src/audit.ts";

void describe("parseCause", () => {
  void it("keeps only what an act's who and how have", () => {
    const cause = parseCause({
      act: "a1",
      by: {
        kind: "agent",
        id: 7,
        owner: 3,
        chain: [5, 3],
        login: "x",
        extra: 1,
      },
      admin: true,
      through: { kind: "token", id: "t9", session: null, value: "secret" },
      more: "dropped",
    });
    assert.deepEqual(cause, {
      act: "a1",
      by: { kind: "agent", id: 7, owner: 3, chain: [5, 3] },
      admin: true,
      through: { kind: "token", id: "t9", session: null },
    });
  });

  void it("names nobody for what it can't read", () => {
    assert.equal(parseCause({ by: null }), null);
    assert.deepEqual(
      parseCause({
        act: "a2",
        by: { kind: "robot", id: 7, owner: null, chain: [] },
        admin: "yes",
        through: { kind: "magic" },
      }),
      { act: "a2", by: null, admin: false, through: null },
    );
    assert.equal(
      parseCause({ act: "a3", by: { kind: "user", id: 1.5, chain: [] } })?.by,
      null,
    );
  });
});
