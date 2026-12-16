// A record file's page address (src/record-page.ts): the root's issues/ folder isn't
// named twice, and every address, the older doubled one included, reads back as the file it names
// first or second.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  issuePathsFor,
  issueSlug,
  pageSlug,
  pathsFor,
} from "../src/record-page.ts";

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

  void it("keeps a path outside the folder whole", () => {
    assert.equal(pageSlug("issues", "notes/x.md"), "notes/x.md");
    assert.deepEqual(pathsFor("issues", "x.md"), ["issues/x.md", "x.md"]);
  });
});
