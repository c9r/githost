// A streamed fetch pack's split (main.rs upload_pack, engine-client.ts uploadPack): the engine
// answers its protocol lines, then the raw pack as it writes it, and names the lines' length.
// Kept apart from engine-client.ts, whose ReadableStream is workers-types' type only.
import { HttpError } from "@githost/lib/http-error";

/** The longest protocol head before a streamed pack (acknowledgments, shallow lines): far over any real one. */
export const MAX_PACK_HEAD = 1024 * 1024;

/**
 * The first `n` bytes of `body`, read now, and the rest as a stream that reads on as it's read.
 * A body that ends inside the first `n` is the engine's failure.
 */
export async function splitAt(
  body: ReadableStream<Uint8Array>,
  n: number,
): Promise<{ first: Uint8Array; rest: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const first = new Uint8Array(n);
  let have = 0;
  let over: Uint8Array | undefined;
  while (have < n) {
    const { done, value } = await reader.read();
    if (done) {
      throw new HttpError({
        status: 502,
        message: "The engine's answer ended in its protocol lines",
      });
    }
    const take = Math.min(value.byteLength, n - have);
    first.set(value.subarray(0, take), have);
    have += take;
    if (take < value.byteLength) over = value.subarray(take);
  }
  const rest = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        if (over !== undefined) {
          c.enqueue(over);
          over = undefined;
          return;
        }
        const { done, value } = await reader.read();
        if (done) c.close();
        else c.enqueue(value);
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return { first, rest };
}
