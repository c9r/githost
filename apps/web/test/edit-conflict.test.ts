import { HttpError } from "@githost/lib/http-error";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  editConflict,
  titleAndBody,
  untouched,
  type StoredTexts,
} from "../src/lib/edit-conflict.ts";

const formOf = (fields: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const refused = new HttpError({
  status: 409,
  type: "conflict",
  message: "the description changed since it was read",
});
/** Kept versions by thing: issue 12's body was changed by mara (7) at 200, its title by ines (8) at 100. */
const kept: Record<string, { by: number | undefined; at: number }> = {
  "issue/12/body": { by: 7, at: 200 },
  "issue/12/title": { by: 8, at: 100 },
  "comment/4": { by: 7, at: 50 },
  "review-comment/4": { by: undefined, at: 60 },
};
const asked: string[] = [];
const stored: StoredTexts = {
  number: 12,
  lastChange: (thing) => {
    asked.push(thing);
    return Promise.resolve(kept[thing]);
  },
  who: (id) =>
    Promise.resolve({ login: id === 7 ? "mara" : "ines", type: "User" }),
  issue: () => Promise.resolve({ title: "Theirs", body: "Their words" }),
  comment: (id) => Promise.resolve(`comment ${id}`),
  review: (id) => Promise.resolve(`review ${id}`),
  lineComment: (id) => Promise.resolve(`line ${id}`),
};

void test("a field is untouched whatever its line endings, and never when the form doesn't say", () => {
  const crlf = formOf({ body: "a\r\nb", body_was: "a\nb" });
  assert.equal(untouched(crlf, "body"), true);
  assert.equal(untouched(formOf({ body: "a", body_was: "b" }), "body"), false);
  assert.equal(untouched(formOf({ body: "a" }), "body"), false);
});

void test("an edit writes only what was changed, with what it was", () => {
  const edit = { title: "T", title_was: "T", body: "new", body_was: "old" };
  assert.deepEqual(titleAndBody(formOf(edit)), {
    body: "new",
    body_was: "old",
  });
  assert.deepEqual(titleAndBody(formOf({ ...edit, body: "old" })), {});
});

void test("a refused edit shows both versions of what both changed, and theirs where only they did", async () => {
  const form = formOf({
    action: "edit",
    title: "T",
    title_was: "T",
    body: "Mine",
    body_was: "Old",
  });
  asked.length = 0;
  const c = await editConflict(form, refused, "issue", stored, "ines");
  assert.deepEqual(
    c?.fields.map((f) => [f.name, f.value, f.stored, f.clash]),
    [
      ["title", "Theirs", "Theirs", false],
      ["body", "Mine", "Their words", true],
    ],
  );
  // Who changed what clashed, and only that is asked: the description, by mara.
  assert.deepEqual(asked, ["issue/12/body"]);
  assert.deepEqual(c?.changed, {
    by: { login: "mara", type: "User" },
    at: 200,
    mine: false,
  });
});

void test("a change of the reader's own reads as theirs, and one the record doesn't name has no one", async () => {
  const mine = await editConflict(
    formOf({
      action: "edit-comment",
      entry: "4",
      markdown: "Mine",
      markdown_was: "Old",
    }),
    refused,
    "pull request",
    stored,
    "Mara",
  );
  assert.equal(mine?.changed?.mine, true);
  const nobody = await editConflict(
    formOf({
      action: "line-edit",
      comment: "4",
      body: "Mine",
      body_was: "Old",
    }),
    refused,
    "pull request",
    stored,
    "mara",
  );
  assert.deepEqual(nobody?.changed, { by: undefined, at: 60, mine: false });
  const none = await editConflict(
    formOf({
      action: "edit-review",
      entry: "4",
      markdown: "Mine",
      markdown_was: "Old",
    }),
    refused,
    "pull request",
    stored,
    "mara",
  );
  assert.equal(none?.changed, undefined);
});

void test("a refused edit reads the one comment, review or line comment it was of", async () => {
  const of = async (action: string, key: string, field: string) => {
    const c = await editConflict(
      formOf({ action, [key]: "4", [field]: "Mine", [`${field}_was`]: "Old" }),
      refused,
      "pull request",
      stored,
      undefined,
    );
    return [c?.hidden[0], c?.fields[0]?.stored, c?.anchor];
  };
  assert.deepEqual(await of("edit-comment", "entry", "markdown"), [
    ["entry", "4"],
    "comment 4",
    "issuecomment-4",
  ]);
  assert.deepEqual(await of("edit-review", "entry", "markdown"), [
    ["entry", "4"],
    "review 4",
    "pullrequestreview-4",
  ]);
  for (const action of ["line-edit", "pending-edit"])
    assert.deepEqual(await of(action, "comment", "body"), [
      ["comment", "4"],
      "line 4",
      "discussion_r4",
    ]);
});

void test("every other refusal is the page's to answer", async () => {
  const edit = formOf({ action: "edit", body: "Mine", body_was: "Old" });
  const merge = formOf({ action: "merge" });
  assert.equal(
    await editConflict(edit, new Error("no"), "issue", stored, undefined),
    null,
  );
  assert.equal(
    await editConflict(merge, refused, "pull request", stored, undefined),
    null,
  );
});
