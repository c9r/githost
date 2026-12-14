// A session's guide (src/runners/guide.ts): CLAUDE.md's `@` imports as Claude Code reads them, one
// level, at most four, never outside the repository; and the cap, cut on a line, saying so.
import { describe, expect, it } from "vitest";
import { capped, importsOf, MAX_IMPORTS } from "../src/runners/guide";

describe("guide", () => {
  it("reads a line's @path, once each, at most four, inside the repository", () => {
    expect(
      importsOf(
        "@CHARTER.md\n\nSee @inline.md here.\n@./docs/a.md\n@CHARTER.md\n@../up.md\n@/abs.md\n@~/home.md\n```\n@fenced.md\n```\n@b.md\n@c.md\n@d.md\n",
      ),
    ).toEqual(["CHARTER.md", "docs/a.md", "b.md", "c.md"]);
    expect(MAX_IMPORTS).toBe(4);
  });

  it("cuts past the cap on a line, within it, saying so", () => {
    const text = "one line of the guide\n".repeat(100);
    expect(capped(text, 10_000, "[cut]")).toEqual({ text, cut: false });
    const c = capped(text, 500, "[cut]");
    expect(c.cut).toBe(true);
    expect(new TextEncoder().encode(c.text).length).toBeLessThanOrEqual(500);
    expect(c.text.endsWith("guide\n\n[cut]")).toBe(true);
    // A character cut in half is dropped, not mangled.
    const wide = capped("é".repeat(400), 101, "[cut]");
    expect(wide.text).not.toContain("�");
  });
});
