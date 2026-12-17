// Byte streams in 1 MiB slices, the git Worker's GitDeps.slices (deps.ts): workerd hands a body to JS
// in pieces of about 4 KiB, and every hop that steps once a piece (git's Framed, its side-band
// framing, the push's count and replay) pays per piece. Stepping a fetch's pack once a piece cost
// git about 8 s of CPU a GiB where 1 MiB slices cost 0.5 s, and a third of the throughput (program
// projects/platform/tools/stream-cpu, 2026-12-15): past a 32 GiB stream's CPU limit
// (@githost/engine/contract MAX_STREAM_BYTES). The gateway's `sliced` (packstore.ts), ported.
//
// readAtLeast is workerd's own (the standard has no minimum read), so serveGit is given the slicer
// (GitDeps.slices), and Node's suites give it AS_IT_ARRIVES. A push is sliced before it's counted;
// repo's answers after their NDJSON lines and the protocol lines they count (Framed), so those pass
// at once and the pack (with an engine's progress inside it) in slices, as the gateway sliced after
// its own lines (`first`).

/** The size of a slice. */
const SLICE = 1 << 20;

/**
 * `body` in slices of up to SLICE bytes, each filled natively by a BYOB reader's `readAtLeast`. A
 * stream that isn't a byte stream passes as it is.
 */
export function sliced(
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamBYOBReader;
  try {
    reader = body.getReader({ mode: "byob" });
  } catch {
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
