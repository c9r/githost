// An issue file's front matter rewritten by a board's Move (src/repo/front-matter.ts withKeys):
// the keys it sets change in place, everything else stays as it was written.
import { expect, it } from "vitest";
import { frontOf, frontValue, withKeys } from "../src/repo/front-matter";

it("sets a key in place and adds a missing one at the end", () => {
  const text =
    "---\ntitle: Press kit\nstate: todo\nassignees: [ada]\n---\n# Press kit\n\nBody.\n";
  const out = withKeys(text, { rank: "b", state: "doing" });
  expect(out).toBe(
    "---\ntitle: Press kit\nstate: doing\nassignees: [ada]\nrank: b\n---\n# Press kit\n\nBody.\n",
  );
});

it("replaces a list under a key, and quotes what the reader would misread", () => {
  const text = "---\nstate:\n  - todo\nrank: a\nlabels:\n  - web\n---\nBody\n";
  const out = withKeys(text, { state: "- odd", rank: "0i" });
  expect(out).toBe(
    '---\nstate: "- odd"\nrank: 0i\nlabels:\n  - web\n---\nBody\n',
  );
  const lines = frontOf(out ?? "")?.lines ?? [];
  expect(frontValue(lines, "state")).toBe("- odd");
  expect(frontValue(lines, "labels")).toEqual(["web"]);
});

it("is undefined without front matter", () => {
  expect(withKeys("# Just text\n", { rank: "a" })).toBeUndefined();
});

it("writes a list as one bracketed line, replacing the old list", () => {
  const text = "---\nstate: todo\nassignees:\n  - ada\n---\nBody\n";
  expect(withKeys(text, { assignees: ["bo", "cy"] })).toBe(
    "---\nstate: todo\nassignees: [bo, cy]\n---\nBody\n",
  );
});
