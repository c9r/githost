// MCP's read bounds (program read-bounds notebook): an inner answer is read only up to MAX_INNER;
// a result over MAX_TEXT has its longest text fields cut to fit and says how many, instead of being
// refused whole; read_file's parts fit with escaping counted, and `next_offset` reads on.
import { describe, expect, it } from "vitest";
import { boundedText, MAX_INNER } from "../src/mcp/mcp";
import { fitPart, fitResult, MAX_TEXT, toolResult } from "../src/mcp/tools";

describe("MCP read bounds", () => {
  it("reads an inner answer up to MAX_INNER, and refuses past it without reading on", async () => {
    expect(await boundedText(new Response("x".repeat(1000)), 1000)).toBe(
      "x".repeat(1000),
    );
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(64 << 10));
      },
    });
    expect(await boundedText(new Response(endless), MAX_INNER)).toBeUndefined();
    // It stopped at the first chunk past the cap: 8 MiB in 64 KiB chunks is 128, plus one.
    expect(pulled).toBeLessThanOrEqual((MAX_INNER >> 16) + 2);
    const declared = new Response("small", {
      headers: { "content-length": String(MAX_INNER + 1) },
    });
    expect(await boundedText(declared, MAX_INNER)).toBeUndefined();
  });

  it("cuts the longest fields of a result over MAX_TEXT to fit, and counts them", () => {
    const comments = Array.from({ length: 50 }, (_, i) => ({
      id: i,
      body: "b".repeat(64 << 10),
    }));
    const r = toolResult(false, { title: "t", comments });
    expect(r.isError).toBeUndefined();
    const text = r.content[0]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(MAX_TEXT);
    const d = r.structuredContent as {
      comments: { id: number; body: string }[];
      cut: { fields: number };
    };
    // Every item is kept; each body is cut, said in the body and counted.
    expect(d.comments).toHaveLength(50);
    expect(d.cut.fields).toBe(50);
    for (const c of d.comments)
      expect(c.body).toMatch(/… \(cut: \d+ more characters\)$/);
    // A short field isn't touched.
    expect((r.structuredContent as { title: string }).title).toBe("t");
  });

  it("refuses only a result whose structure alone is over", () => {
    const many = Array.from({ length: 20_000 }, (_, i) => ({ id: i }));
    expect(fitResult({ many }, MAX_TEXT)).toBeUndefined();
    expect(toolResult(false, { many }).isError).toBe(true);
    const small = { a: "x".repeat(10) };
    expect(fitResult(small, MAX_TEXT)).toEqual({ data: small, cut: 0 });
  });

  it("reads a file in parts that fit with escaping counted", () => {
    // Quotes and newlines escape to two characters each: a raw slice would overflow.
    const text = '"\n'.repeat(60_000);
    const max = MAX_TEXT - 2000;
    let at = 0;
    let parts = 0;
    let read = "";
    while (at < text.length) {
      const part = fitPart(text, at, max);
      expect(JSON.stringify(part).length).toBeLessThanOrEqual(max);
      expect(part.length).toBeGreaterThan(0);
      read += part;
      at += part.length;
      parts++;
    }
    expect(read).toBe(text);
    // 120,000 characters escaping to ~240,000: three parts of ≤ 88,000.
    expect(parts).toBe(3);
  });
});
