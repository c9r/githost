// Framed bodies (packs.ts, engine.ts): a 4-byte big-endian length, that many bytes of JSON, then
// the payload untouched. Reading takes the head with a BYOB reader, exactly, and pipes the
// rest of the same stream on as the payload, natively, never through JS.
import { sliced } from "@githost/lib/sliced";
import type {
  ReadableStream,
  ReadableStreamBYOBReader,
} from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";

/**
 * The largest head repo reads. git caps a push's command list at 1 MiB of pkt-lines
 * (apps/git/src/protocol.ts MAX_RECEIVE_HEAD); as JSON the same commands run about a fifth larger
 * (each `{"ref":…,"old":…,"new":…}`), so twice that leaves room for the options too. A head git
 * accepted is never refused here as a contract error (rev-git).
 */
const MAX_HEAD_BYTES = 2 << 20;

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
 * The payload: the rest of `body`, through a JS TransformStream. A stream once read is disturbed
 * and can't be a body itself, but it can be piped through. Not an IdentityTransformStream fed by
 * an unawaited pipeTo: handed on as another fetch's body (the engine's), workerd delivered none
 * of it and never ended it, so every push hung. A failure upstream errors the payload.
 */
function restOf(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  // In 1 MiB slices (@githost/lib/sliced): the body arrives in pieces of about 4 KiB, and every
  // later JS step (the push's stall watch) would pay once a piece.
  const slices = sliced(body);
  return slices === body
    ? body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>())
    : slices;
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
