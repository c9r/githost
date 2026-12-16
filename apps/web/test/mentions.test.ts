// Whom one write's texts mention together (lib/mentions.ts): a review's summary and its line comments.
import assert from "node:assert/strict";
import { test } from "node:test";
import { formLeftOut, namedIn, withLeftOut } from "../src/lib/mentions.ts";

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

const many = Array.from({ length: 22 }, (_, i) => `@p${String(i + 1)}`).join(
  " ",
);

void test("withLeftOut: says whom a text names past the first 20, and nothing when it tells them all", () => {
  assert.equal(
    withLeftOut("Comment posted.", "acme/vault", many),
    "Comment posted. One write tells only so many people and teams. Not told: @p21, @p22.",
  );
  assert.equal(withLeftOut("Done.", "acme/vault", "@ines `@x`"), "Done.");
});

void test("formLeftOut: a form that tells no one yet says nothing", () => {
  const form = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return formLeftOut("Done.", "acme/vault", f);
  };
  assert.match(form({ action: "comment", body: many }), /Not told: @p21, @p22/);
  assert.equal(form({ action: "line-edit", body: many }), "Done.");
  assert.equal(
    form({ action: "line-comment", mode: "review", body: many }),
    "Done.",
  );
  // Submitting a pending review says it itself, with its drafts' names.
  assert.equal(form({ action: "review", pending: "4", body: many }), "Done.");
});
