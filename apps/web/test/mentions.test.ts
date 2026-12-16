// Whom one write's texts mention together (lib/mentions.ts): a review's summary and its line comments.
import assert from "node:assert/strict";
import { test } from "node:test";
import { namedIn } from "../src/lib/mentions.ts";

void test("namedIn: a team named only in a draft's comment counts for the review that submits it", () => {
  const { logins, teams } = namedIn("acme/vault", [
    undefined,
    "Needs @acme/core.",
    "@ines and @acme/core again, not `@acme/web` or @other/team",
  ]);
  assert.deepEqual(teams, ["core"]);
  assert.ok(logins.includes("ines"));
  assert.deepEqual(namedIn("acme/vault", []), { logins: [], teams: [] });
});
