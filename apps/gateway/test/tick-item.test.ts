// A checklist item made a child issue (src/conversations/shape.ts tickItem): the first unticked
// item with that text, ticked and linked; front matter and fenced code never match.
import { describe, expect, it } from "vitest";
import { tickItem } from "../src/conversations/shape";

describe("tickItem", () => {
  it("ticks and links the first unticked item with that text, keeping its marker", () => {
    expect(
      tickItem("# E\n\n- [ ] A\n  * [ ] B  \n1. [ ] B\n", "B", "b.md"),
    ).toBe("# E\n\n- [ ] A\n  * [x] [B](b.md)\n1. [ ] B\n");
    expect(tickItem("# E\n\n3) [ ] C\n", " C ", "c.md")).toBe(
      "# E\n\n3) [x] [C](c.md)\n",
    );
  });
  it("escapes brackets in the link text and encodes the link", () => {
    expect(tickItem("- [ ] [x] y\n", "[x] y", "x y.md")).toBe(
      "- [x] [\\[x\\] y](x%20y.md)\n",
    );
  });
  it("finds no item ticked, inside fenced code, or in front matter", () => {
    expect(tickItem("- [x] A\n", "A", "a.md")).toBeUndefined();
    expect(tickItem("```\n- [ ] A\n```\n", "A", "a.md")).toBeUndefined();
    expect(tickItem("~~~md\n- [ ] A\n~~~\n", "A", "a.md")).toBeUndefined();
    expect(
      tickItem("---\nx: |\n  - [ ] A\n---\n# T\n", "A", "a.md"),
    ).toBeUndefined();
    expect(tickItem("- [ ] Ab\n", "A", "a.md")).toBeUndefined();
  });
});
