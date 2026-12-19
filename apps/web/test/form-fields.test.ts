// What a posted form says, and doesn't (lib/form-fields.ts): a field or a checkbox that isn't there.
import assert from "node:assert/strict";
import { test } from "node:test";
import { box, unsent } from "../src/lib/form-fields.ts";

const form = (fields: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

void test("a checkbox is off only when the form says it was there", () => {
  assert.equal(box(form({}), "strict"), null);
  assert.equal(box(form({ strict: "on" }), "strict"), null);
  assert.deepEqual(box(form({ strict_was: "on" }), "strict"), {
    on: false,
    changed: true,
  });
  assert.deepEqual(box(form({ strict_was: "off" }), "strict"), {
    on: false,
    changed: false,
  });
  assert.deepEqual(box(form({ strict: "on", strict_was: "on" }), "strict"), {
    on: true,
    changed: false,
  });
});

void test("a field sent empty is there; one not sent is named", () => {
  assert.equal(unsent(form({ bio: "" }), { bio: "bio" }), null);
  assert.equal(
    unsent(form({}), { name: "name", bio: "bio" }),
    "That form had no name or bio, so nothing changed.",
  );
});
