import { describe, expect, it } from "vitest";
import { engineStream } from "../src/git";
import { pkt, sideband } from "../src/wire";

const enc = new TextEncoder();
const text = (b: Uint8Array[]): string =>
  new TextDecoder().decode(
    b.reduce((a, x) => {
      const o = new Uint8Array(a.length + x.length);
      o.set(a);
      o.set(x, a.length);
      return o;
    }, new Uint8Array(0)),
  );

/**
 * An engine-built fetch reaches git as the engine writes it: the protocol lines and a progress
 * line before the engine has written any of the pack (a large clone used to send nothing until the
 * whole pack was built and stored), then the pack framed in side-band as it arrives.
 */
describe("engineStream", () => {
  it("sends the protocol lines and progress before the pack exists, then the pack as it comes", async () => {
    const head = enc.encode("000dpackfile\n");
    const { readable: body, writable } = new TransformStream<
      Uint8Array,
      Uint8Array
    >();
    const engine = writable.getWriter();
    const out = engineStream(body, head.byteLength, 65515, true).getReader();
    // The engine has sent its protocol lines and nothing of the pack yet (it is still counting).
    void engine.write(head);
    const got: Uint8Array[] = [];
    for (;;) {
      const { value } = await out.read();
      if (value === undefined) break;
      got.push(value);
      if (text(got).includes("githost:")) break;
    }
    expect(text(got)).toBe(
      "000dpackfile\n" +
        new TextDecoder().decode(pkt("\x02githost: building the pack\n")),
    );
    // The pack, in two pieces as the engine writes it: each framed as it arrives, then the flush.
    const a = enc.encode("PACK\0\0\0\x02"),
      b = enc.encode("rest");
    void engine.write(a);
    expect(text([(await out.read()).value!])).toBe(text([sideband(a, 65515)]));
    void engine.write(b);
    void engine.close();
    const tail: Uint8Array[] = [];
    for (let r = await out.read(); !r.done; r = await out.read())
      tail.push(r.value);
    expect(text(tail)).toBe(text([sideband(b, 65515)]) + "0000");
  });

  it("sends no progress line when git asked for none, and fails an answer cut in its protocol lines", async () => {
    const quiet = engineStream(
      new Blob(["000dpackfile\n", "PACK"]).stream(),
      13,
      65515,
      false,
    );
    expect(await new Response(quiet).text()).toBe(
      "000dpackfile\n" + text([sideband(enc.encode("PACK"), 65515)]) + "0000",
    );
    const cut = engineStream(new Blob(["000dpack"]).stream(), 13, 65515, true);
    await expect(new Response(cut).text()).rejects.toThrow(/protocol lines/);
  });
  // The dogfood, 2026-12-15: fetches through the engine crawled at 111 KB/s each while the engine
  // sat far ahead. workerd hands a fetch's body to JS in pieces of about 4 KiB, and this stream
  // stepped once per piece. It steps once per MiB now, the protocol lines first and on their own.
  it("passes the pack on in 1 MiB slices, however small the pieces it arrives in", async () => {
    const head = enc.encode("000dpackfile\n");
    const piece = 4096;
    const pieces = 3 * 256 + 10; // 3 MiB and 40 KiB of pack
    let sent = -1;
    const body = new ReadableStream({
      type: "bytes",
      pull(c) {
        if (sent === -1) c.enqueue(head.slice());
        else if (sent < pieces)
          c.enqueue(new Uint8Array(piece).fill(sent % 251));
        else c.close();
        sent++;
      },
    });
    const chunks: Uint8Array[] = [];
    const r = engineStream(body, head.byteLength, 65515, true).getReader();
    for (let x = await r.read(); !x.done; x = await r.read())
      chunks.push(x.value);
    // The protocol lines, the progress line, four slices (three whole, one of 40 KiB), the flush.
    expect(chunks.length).toBe(2 + 4 + 1);
    expect(text([chunks[0]!])).toBe("000dpackfile\n");
    // Each slice framed whole: 1 MiB is 17 side-band packets, 40 KiB one.
    const framed = (n: number) => n + 5 * Math.ceil(n / 65515);
    expect(chunks.slice(2, 6).map((c) => c.length)).toEqual([
      framed(2 ** 20),
      framed(2 ** 20),
      framed(2 ** 20),
      framed(10 * piece),
    ]);
  });
});
