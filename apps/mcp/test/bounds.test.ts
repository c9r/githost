// A tool result's bound (tools/tool.ts toolResult): over MAX_TEXT, the longest text fields are
// cut, all to one length, so the result fits and says how many went; only a result whose
// structure alone is over is refused. So a large issue, inbox or transcript reads cut, not refused.
import { describe, expect, it } from "vitest";
import { fitResult, MAX_TEXT, toolResult } from "../src/tools/tool.ts";

describe("a tool result's bound", () => {
  it("cuts the longest fields of a result over MAX_TEXT to fit, and counts them", () => {
    const comments = Array.from({ length: 50 }, (_, i) => ({
      id: i,
      body: "b".repeat(65_536),
    }));
    const r = toolResult(false, { title: "t", comments });
    expect(r.isError).toBeUndefined();
    expect(r.content[0]?.text.length).toBeLessThanOrEqual(MAX_TEXT);
    const d = r.structuredContent as {
      title: string;
      comments: { id: number; body: string }[];
      cut: { fields: number };
    };
    expect(d.comments).toHaveLength(50);
    expect(d.cut.fields).toBe(50);
    for (const c of d.comments)
      expect(c.body).toMatch(/… \(cut: \d+ more characters\)$/);
    expect(d.title).toBe("t");
  });

  it("refuses only a result whose structure alone is over, and leaves a small one whole", () => {
    const many = Array.from({ length: 20_000 }, (_, i) => ({ id: i }));
    expect(fitResult({ many }, MAX_TEXT)).toBeUndefined();
    expect(toolResult(false, { many }).isError).toBe(true);
    expect(fitResult({ a: "x" }, MAX_TEXT)).toEqual({
      data: { a: "x" },
      cut: 0,
    });
  });
});
