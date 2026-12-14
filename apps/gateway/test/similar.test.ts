// The duplicate hint's matching (src/conversations/read.ts): forms of a word fold to one, and a
// batch checks itself. The pairs are the ones a product pass found unmatched.
import { describe, expect, it } from "vitest";
import { fold, similarWithin, titleWords } from "../src/conversations/read";

describe("fold", () => {
  it("folds plurals, -ing and -ed to one form", () => {
    for (const forms of [
      ["drag", "drags", "dragging", "dragged"],
      ["reorder", "reorders", "reordered", "reordering"],
      ["card", "cards"],
      ["issue", "issues"],
      ["close", "closed", "closing", "closes"],
      ["box", "boxes"],
      ["story", "stories"],
      ["move", "moved", "moving"],
    ])
      expect(new Set(forms.map(fold)).size, forms.join(" ")).toBe(1);
  });
  it("leaves short words and -ss alone", () => {
    expect([fold("bus"), fold("pass"), fold("status")]).toEqual([
      "bus",
      "pas",
      "statu",
    ]);
  });
});

describe("titleWords", () => {
  it("matches the phrasings a duplicate takes", () => {
    const shared = (a: string, b: string) => {
      const have = new Set(titleWords(b));
      return titleWords(a).filter((w) => have.has(w)).length;
    };
    expect(
      shared("Reorder by dragging on the board", "Board drag reorders"),
    ).toBe(3);
    expect(shared("Social card", "Social cards for every page")).toBe(2);
  });
});

describe("similarWithin", () => {
  it("names earlier issues in the batch whose titles match, nearest first", () => {
    const made = [
      { title: "Board drag reorders", path: "issues/a.md", project: "" },
      { title: "Write the launch copy", path: "issues/b.md", project: "" },
      { title: "Board drag reorders", path: "issues/a-2.md", project: "" },
      {
        title: "Reorder by dragging on the board",
        path: "issues/c.md",
        project: "",
      },
    ];
    expect(similarWithin(made).map((s) => s.map((x) => x.path))).toEqual([
      [],
      [],
      ["issues/a.md"],
      ["issues/a-2.md", "issues/a.md"],
    ]);
  });
});
