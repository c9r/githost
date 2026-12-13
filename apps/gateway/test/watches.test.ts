// Watches' path globs (src/watches/store.ts): what a glob matches, the index key it's stored
// under, and the keys a changed path looks up, which must always include every matching glob's.
import { describe, expect, it } from "vitest";
import { keysOf, matches, normalizeGlob, prefixOf } from "../src/watches/store";

describe("watch globs", () => {
  it("normalizes: rooted, a trailing / is everything under it, no .., no ** inside a segment", () => {
    expect(normalizeGlob("/AGENTS.md")).toBe("AGENTS.md");
    expect(normalizeGlob("projects/web/")).toBe("projects/web/**");
    expect(normalizeGlob("a/../b")).toBeNull();
    expect(normalizeGlob("a//b")).toBeNull();
    expect(normalizeGlob("a**b")).toBeNull();
    expect(normalizeGlob("")).toBeNull();
    expect(normalizeGlob(3)).toBeNull();
  });

  const cases: [string, string, boolean][] = [
    ["AGENTS.md", "AGENTS.md", true],
    ["AGENTS.md", "docs/AGENTS.md", false],
    ["**/AGENTS.md", "AGENTS.md", true],
    ["**/AGENTS.md", "a/b/AGENTS.md", true],
    ["**/AGENTS.md", "a/b/AGENTS.mdx", false],
    ["src/*.ts", "src/x.ts", true],
    ["src/*.ts", "src/a/x.ts", false],
    ["src/**/*.ts", "src/x.ts", true],
    ["src/**/*.ts", "src/a/b/x.ts", true],
    ["projects/web/**", "projects/web/STATUS.md", true],
    ["projects/web/**", "projects/web", false],
    ["projects/web/**", "projects/website/x", false],
    ["issues/?.md", "issues/3.md", true],
    ["issues/?.md", "issues/30.md", false],
    ["**", "anything/at/all", true],
    ["a.b", "axb", false],
  ];
  it.each(cases)("%s against %s: %s", (glob, path, want) => {
    expect(matches(glob, path)).toBe(want);
  });

  it("a matching glob's prefix is always among the path's keys", () => {
    for (const [glob, path, want] of cases)
      if (want) expect(keysOf(path)).toContain(prefixOf(glob));
  });

  it("prefixes: the literal directories before the first wildcard, or the whole path", () => {
    expect(prefixOf("AGENTS.md")).toBe("AGENTS.md");
    expect(prefixOf("**/AGENTS.md")).toBe("");
    expect(prefixOf("projects/web/**")).toBe("projects/web/");
    expect(prefixOf("src/*.ts")).toBe("src/");
    expect(keysOf("a/b/c.md")).toEqual(["", "a/", "a/b/", "a/b/c.md"]);
  });
});
