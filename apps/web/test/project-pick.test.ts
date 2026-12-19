// Add item's `#` picker (lib/projects/moves.ts): what the field's text asks it for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pickAskOf } from "../src/lib/projects/moves.ts";

void test("# lists repositories, narrowed by part of a name or an owner", () => {
  assert.deepEqual(pickAskOf("#"), { kind: "repos", owner: null, words: "" });
  assert.deepEqual(pickAskOf("#harb"), {
    kind: "repos",
    owner: null,
    words: "harb",
  });
  assert.deepEqual(pickAskOf("#rhea/"), {
    kind: "repos",
    owner: "rhea",
    words: "",
  });
  assert.deepEqual(pickAskOf("#rhea/har"), {
    kind: "repos",
    owner: "rhea",
    words: "har",
  });
});

void test("a repository and # lists its issues, by words in a title or by number", () => {
  assert.deepEqual(pickAskOf("rhea/harbor#"), {
    kind: "issues",
    owner: "rhea",
    repo: "harbor",
    words: "",
    number: null,
  });
  assert.deepEqual(pickAskOf("rhea/harbor#tide alerts "), {
    kind: "issues",
    owner: "rhea",
    repo: "harbor",
    words: "tide alerts",
    number: null,
  });
  assert.deepEqual(pickAskOf("rhea/harbor#12"), {
    kind: "issues",
    owner: "rhea",
    repo: "harbor",
    words: "",
    number: 12,
  });
});

void test("a draft's title asks for nothing", () => {
  for (const t of [
    "",
    "Paint the pier",
    "# heading with space",
    "fix #12",
    "a/b/c#1",
    "#a#b",
  ])
    assert.equal(pickAskOf(t), undefined, t);
});
