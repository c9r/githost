// Framed bodies (packs.ts, engine.ts): a 4-byte big-endian length, that many bytes of JSON, then
// the payload untouched. Reading takes the head with a BYOB reader, exactly, and pipes the
// rest of the same stream on as the payload, natively, never through JS.
import type {
  ReadableStream,
  ReadableStreamBYOBReader,
} from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";

/** The largest head repo reads (git refuses to send one larger). */
const MAX_HEAD_BYTES = 1 << 20;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const decoder = new TextDecoder();

/** The head, parsed (unchecked), and the rest of `body`: the payload. */
async function readFrame(
  body: ReadableStream<Uint8Array> | null,
): Promise<{ head: unknown; rest: ReadableStream<Uint8Array> }> {
  if (body === null) return contract("Body must be framed");
  const reader = body.getReader({ mode: "byob" });
  let json: Uint8Array;
  try {
    const size = await exactly(reader, 4);
    const length = new DataView(
      size.buffer,
      size.byteOffset,
      size.byteLength,
    ).getUint32(0);
    if (length === 0 || length > MAX_HEAD_BYTES)
      return contract("The head must be 1 to " + MAX_HEAD_BYTES + " bytes");
    json = await exactly(reader, length);
  } finally {
    reader.releaseLock();
  }
  let head: unknown;
  try {
    head = JSON.parse(decoder.decode(json));
  } catch {
    return contract("The head is not JSON");
  }
  // Released first: a locked stream can't be piped.
  return { head, rest: restOf(body) };
}

/**
 * The payload: `body` piped on natively. A stream once read is disturbed and can't be a body
 * itself, but it can still be piped. A failure upstream aborts the payload, which its reader sees.
 */
function restOf(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const { readable, writable } = new IdentityTransformStream();
  body.pipeTo(writable).catch(() => undefined);
  return readable;
}

/** `n` bytes from `reader`, or 400 when the body ends first. */
async function exactly(
  reader: ReadableStreamBYOBReader,
  n: number,
): Promise<Uint8Array> {
  const { value } = await reader.readAtLeast(n, new Uint8Array(n));
  if (value === undefined || value.byteLength < n)
    return contract("The body ends inside its head");
  return value;
}

export { MAX_HEAD_BYTES, readFrame };
