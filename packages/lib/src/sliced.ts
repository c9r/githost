// Byte streams in 1 MiB slices, for a hop that steps once per chunk (a count, a stall watch). workerd
// hands a body to JS in pieces of about 4 KiB at every hop, a service binding's or a Durable
// Object's included, so slices one Worker made don't reach the next: each hop that reads in JS
// slices for itself. Stepping once a piece held a push through repo to about 7 MB/s under
// miniflare (63 MB in 15,365 pieces took 9 s; plat-actors, 2026-12-15), where the native indexer
// behind it keeps up with hundreds. apps/git's sliced.ts and the gateway's packstore.ts, the same.
//
// readAtLeast is workerd's own (the standard has no minimum read): a stream without a BYOB reader
// passes as it is.

/** The size of a slice. */
const SLICE = 1 << 20;

/** `body` in slices of up to SLICE bytes, each filled natively by a BYOB reader's `readAtLeast`. */
export function sliced(
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamBYOBReader;
  try {
    reader = body.getReader({ mode: "byob" });
  } catch {
    return body;
  }
  if (typeof Reflect.get(reader, "readAtLeast") !== "function") {
    reader.releaseLock();
    return body;
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        const { value, done } = await reader.readAtLeast(
          SLICE,
          new Uint8Array(SLICE),
        );
        if (value !== undefined && value.byteLength > 0) c.enqueue(value);
        if (done) c.close();
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}
