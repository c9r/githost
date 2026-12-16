// A decision's page address (src/record-page.ts): the root's decisions/ folder isn't named twice, and
// every address, the older doubled one included, reads back as the file it names first or second.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decisionPathsFor,
  decisionSlug,
  issuePathsFor,
  issueSlug,
  pageSlug,
  pathsFor,
} from "../src/record-page.ts";

void describe("decisionSlug", () => {
  void it("leaves out the root's decisions folder", () => {
    assert.equal(decisionSlug("decisions/ship.md"), "ship.md");
    assert.equal(decisionSlug("decisions/2026/ship.md"), "2026/ship.md");
  });

  void it("keeps a project's decisions, and any other path, whole", () => {
    assert.equal(
      decisionSlug("projects/web/decisions/ship.md"),
      "projects/web/decisions/ship.md",
    );
    assert.equal(decisionSlug("ship.md"), "ship.md");
  });

  void it("keeps a path whose rest would name the folder again whole", () => {
    assert.equal(
      decisionSlug("decisions/decisions/ship.md"),
      "decisions/decisions/ship.md",
    );
    assert.equal(decisionSlug("decisions/"), "decisions/");
  });
});

void describe("decisionPathsFor", () => {
  void it("reads every file's own address first", () => {
    for (const path of [
      "decisions/ship.md",
      "decisions/2026/ship.md",
      "projects/web/decisions/ship.md",
      "decisions/decisions/ship.md",
    ])
      assert.equal(decisionPathsFor(decisionSlug(path))[0], path, path);
  });

  void it("reads an older doubled address as the root's file first", () => {
    assert.deepEqual(decisionPathsFor("decisions/ship.md"), [
      "decisions/ship.md",
      "decisions/decisions/ship.md",
    ]);
  });

  void it("reads a bare address in the root's folder first, then as given", () => {
    assert.deepEqual(decisionPathsFor("ship.md"), [
      "decisions/ship.md",
      "ship.md",
    ]);
  });
});

void describe("issues", () => {
  void it("leaves out the root's issues folder, and reads an address back as the file", () => {
    assert.equal(issueSlug("issues/csv/quoting.md"), "csv/quoting.md");
    assert.equal(
      issueSlug("projects/web/issues/x.md"),
      "projects/web/issues/x.md",
    );
    assert.deepEqual(issuePathsFor("roadmap.md"), [
      "issues/roadmap.md",
      "roadmap.md",
    ]);
    assert.deepEqual(issuePathsFor("issues/roadmap.md"), [
      "issues/roadmap.md",
      "issues/issues/roadmap.md",
    ]);
  });

  void it("is the same rule as decisions', for its own folder", () => {
    assert.equal(pageSlug("issues", "decisions/x.md"), "decisions/x.md");
    assert.deepEqual(pathsFor("issues", "x.md"), ["issues/x.md", "x.md"]);
  });
});
