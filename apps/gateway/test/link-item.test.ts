// A checklist item made a child issue (src/conversations/shape.ts linkItem): the first unticked
// item with that text, made a plain link, no box; front matter and fenced code never match.
import { describe, expect, it } from "vitest";
import { linkItem } from "../src/conversations/shape";

describe("linkItem", () => {
  it("links the first unticked item with that text, keeping its marker", () => {
    expect(
      linkItem("# E\n\n- [ ] A\n  * [ ] B  \n1. [ ] B\n", "B", "b.md"),
    ).toBe("# E\n\n- [ ] A\n  * [B](b.md)\n1. [ ] B\n");
    expect(linkItem("# E\n\n3) [ ] C\n", " C ", "c.md")).toBe(
      "# E\n\n3) [C](c.md)\n",
    );
  });
  it("escapes brackets in the link text and encodes the link", () => {
    expect(linkItem("- [ ] [x] y\n", "[x] y", "x y.md")).toBe(
      "- [\\[x\\] y](x%20y.md)\n",
    );
  });
  it("finds no item ticked, inside fenced code, or in front matter", () => {
    expect(linkItem("- [x] A\n", "A", "a.md")).toBeUndefined();
    expect(linkItem("```\n- [ ] A\n```\n", "A", "a.md")).toBeUndefined();
    expect(linkItem("~~~md\n- [ ] A\n~~~\n", "A", "a.md")).toBeUndefined();
    expect(
      linkItem("---\nx: |\n  - [ ] A\n---\n# T\n", "A", "a.md"),
    ).toBeUndefined();
    expect(linkItem("- [ ] Ab\n", "A", "a.md")).toBeUndefined();
  });
});
