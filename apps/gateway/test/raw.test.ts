import { describe, expect, it } from "vitest";
import { rawResponse } from "../src/code/routes";

/** A stream of these chunks, and how many of them were read. */
function chunks(parts: Uint8Array[]) {
  let read = 0;
  // No read-ahead of its own: a chunk is read only when asked for.
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(ctl) {
        const next = parts[read];
        if (next === undefined) ctl.close();
        else {
          read++;
          ctl.enqueue(next);
        }
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, read: () => read };
}

const bytes = (n: number, fill = 0x61) => new Uint8Array(n).fill(fill);
const type = (r: Response) => r.headers.get("content-type");

describe("raw files: text or binary, as git tells them", () => {
  it("text is text/plain whatever its extension; a NUL in the first 8000 bytes is binary", async () => {
    const text = await rawResponse(
      chunks([bytes(10)]).stream,
      "page.html",
      "o",
    );
    expect(type(text)).toBe("text/plain; charset=utf-8");
    expect((await text.arrayBuffer()).byteLength).toBe(10);
    const nul = bytes(5000);
    nul[4999] = 0;
    const bin = await rawResponse(
      chunks([bytes(3000), nul]).stream,
      "x.sh",
      "o",
    );
    expect(type(bin)).toBe("application/octet-stream");
    expect((await bin.arrayBuffer()).byteLength).toBe(8000);
  });

  it("a NUL past 8000 bytes doesn't count, and only what the test needs is read first", async () => {
    const late = bytes(4000);
    late[100] = 0;
    const src = chunks([bytes(4000), bytes(4000), late, bytes(4000)]);
    const r = await rawResponse(src.stream, "big.txt", "o");
    expect(type(r)).toBe("text/plain; charset=utf-8");
    // Two chunks make 8000 bytes (the response's own stream may ask for one more): the rest
    // streams only as the body is read.
    expect(src.read()).toBeLessThan(4);
    expect((await r.arrayBuffer()).byteLength).toBe(16000);
    expect(src.read()).toBe(4);
  });

  it("images keep their type, unpeeked; an empty file is text", async () => {
    const src = chunks([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0])]);
    const img = await rawResponse(src.stream, "logo.PNG", "o");
    expect(type(img)).toBe("image/png");
    expect(src.read()).toBe(0);
    const empty = await rawResponse(chunks([]).stream, "empty", "o");
    expect(type(empty)).toBe("text/plain; charset=utf-8");
    expect(await empty.text()).toBe("");
    for (const r of [img, empty])
      expect(r.headers.get("content-security-policy")).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );
  });
});
