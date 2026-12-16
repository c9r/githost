// Which reader builds a fetch (src/git/readers.ts; design/engine-reads.md §2).
import { describe, expect, it } from "vitest";
import { holdUpTo, readerChoices, readerCount } from "../src/git/readers.ts";

function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const s of chunks) c.enqueue(encoder.encode(s));
      c.close();
    },
  });
}

describe("readerCount", () => {
  it("reads a positive whole number, and anything else as none", () => {
    expect(readerCount("4")).toBe(4);
    for (const v of [undefined, "", "0", "-1", "2.5", "four"])
      expect(readerCount(v)).toBe(0);
  });
});

describe("readerChoices", () => {
  it("gives two distinct readers of the pool, the same each time", () => {
    const a = readerChoices("n7", 8);
    expect(a).toHaveLength(2);
    expect(new Set(a).size).toBe(2);
    expect(readerChoices("n7", 8)).toEqual(a);
    for (const r of a) expect(r).toMatch(/^reader-[0-7]$/);
  });

  it("gives one reader of a pool of one", () => {
    expect(readerChoices("r1", 1)).toEqual(["reader-0"]);
  });

  it("spreads affinities over the pool", () => {
    const firsts = new Set<string | undefined>();
    for (let i = 0; i < 200; i++)
      firsts.add(readerChoices("r" + String(i), 4)[0]);
    expect(firsts.size).toBe(4);
  });

  it("moves only the affinities whose first choice is the new reader when the pool grows", () => {
    let moved = 0;
    for (let i = 0; i < 1000; i++) {
      const before = readerChoices("r" + String(i), 4)[0];
      const after = readerChoices("r" + String(i), 5)[0];
      if (before !== after) {
        moved++;
        expect(after).toBe("reader-4");
      }
    }
    // About a fifth: 1/N of them, the rendezvous property.
    expect(moved).toBeGreaterThan(120);
    expect(moved).toBeLessThan(280);
  });
});

describe("holdUpTo", () => {
  it("holds a request at most the limit whole", async () => {
    const held = await holdUpTo(streamOf(["ab", "cd"]), 4);
    expect(held.kind).toBe("bytes");
    if (held.kind === "bytes")
      expect(new TextDecoder().decode(held.bytes)).toBe("abcd");
  });

  it("gives a larger one back as a stream, every byte in order", async () => {
    const held = await holdUpTo(streamOf(["ab", "cd", "ef", "gh"]), 4);
    expect(held.kind).toBe("stream");
    if (held.kind === "stream")
      expect(await new Response(held.stream).text()).toBe("abcdefgh");
  });
});
