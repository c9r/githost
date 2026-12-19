// What the codespace page tells someone it can't open for: each refusal the back end sends, by its type.
import assert from "node:assert/strict";
import { test } from "node:test";
import { refusalOf } from "../src/lib/machine-view.ts";

void test("a refusal is read by its type, before its status", () => {
  const kinds = [
    [409, "no-machine", "no-machine"],
    [409, "not-running", "asleep"],
    [409, "own-computer", "own-computer"],
    [403, "machine-login-person-only", "login"],
    [403, "machine-secrets-person-only", "secrets"],
    [403, "machine-person-only", "person-only"],
  ] as const;
  for (const [status, type, kind] of kinds)
    assert.equal(refusalOf(status, type, "said").kind, kind, type);
});

void test("a refusal without a type is read by its status", () => {
  const kinds = [
    [401, "signed-out"],
    [403, "not-yours"],
    [404, "not-yours"],
    [409, "no-machine"],
    [502, "unreachable"],
  ] as const;
  for (const [status, kind] of kinds)
    assert.equal(refusalOf(status, undefined, undefined).kind, kind);
});

void test("a Claude login's refusal keeps auth's own sentence", () => {
  const line = "Runs on ada's Claude login, so only ada can open its codespace";
  assert.deepEqual(refusalOf(403, "machine-login-person-only", line), {
    kind: "login",
    line,
  });
});
