// A push's pack written to R2 as a multipart upload (program projects/platform/notebooks/push-via-r2.md):
// once git's bytes are in R2, nothing short of losing R2 loses them, and every later step (the engine's
// index and checks, the commit) is short and retried from there.
//
// R2's parts are uniform but for the last, at least 5 MiB, and a stream it takes must have a known
// length, so a part is gathered whole before it's put. The buffers come from one pool per isolate
// (PART_BUFFERS): an isolate serves many pushes within one 128 MB, so memory is bounded by the pool,
// never by the number of pushes. A push waiting for a buffer stops reading its body, which holds git
// back by TCP's own window: time, never memory or a failure.

/** Each part but the last: R2's least. 100 MB is 20 parts. */
export const PUSH_PART = 5 * 1024 * 1024;

/** Part buffers per isolate: 30 MiB at most, whatever the number of pushes. */
export const PART_BUFFERS = 6;

/** Where the parts go: R2's multipart upload, or a test's. */
export interface PartSink<Part> {
  uploadPart(partNumber: number, value: Uint8Array): Promise<Part>;
}

/** A fixed number of buffers of one size, lent one at a time, waited for in turn. */
export class BufferPool {
  readonly #size: number;
  readonly #free: Uint8Array[] = [];
  readonly #waiting: ((b: Uint8Array) => void)[] = [];
  #made = 0;
  readonly #most: number;

  constructor(size: number, most: number) {
    this.#size = size;
    this.#most = most;
  }

  /** A buffer, made on first need up to the pool's size, else the next one given back. */
  async take(): Promise<Uint8Array> {
    const free = this.#free.pop();
    if (free !== undefined) return free;
    if (this.#made < this.#most) {
      this.#made++;
      return new Uint8Array(this.#size);
    }
    return await new Promise<Uint8Array>((r) => this.#waiting.push(r));
  }

  give(b: Uint8Array): void {
    const next = this.#waiting.shift();
    if (next !== undefined) next(b);
    else this.#free.push(b);
  }

  /** Buffers made so far (tests): never more than the pool's size. */
  made(): number {
    return this.#made;
  }

  /** Buffers not lent out (tests): the pool's size again once every push has ended. */
  available(): number {
    return this.#free.length + this.#most - this.#made;
  }
}

/** The isolate's pool. */
export const partBuffers = new BufferPool(PUSH_PART, PART_BUFFERS);

/** A body longer than the push's cap: the parts written are left for the upload's abort. */
export class TooLarge extends Error {
  constructor(readonly most: number) {
    super(`The push is larger than ${String(most)} bytes`);
  }
}

/**
 * Write `body` to `sink` in uniform parts of the pool's size, each held in one of its buffers only
 * from its first byte to its put. → the parts in order, for `complete`, and the bytes written.
 */
export async function writeParts<Part>(
  body: ReadableStream<Uint8Array>,
  sink: PartSink<Part>,
  pool: BufferPool,
  partSize: number,
  most: number,
): Promise<{ parts: Part[]; bytes: number }> {
  const reader = body.getReader();
  const parts: Part[] = [];
  let bytes = 0;
  let buf: Uint8Array | undefined;
  let filled = 0;
  const put = async (): Promise<void> => {
    if (buf === undefined) return;
    const held = buf;
    buf = undefined;
    try {
      // A copy of what's filled only for the last, short part; a whole one goes as it is.
      const value = filled === partSize ? held : held.slice(0, filled);
      parts.push(await sink.uploadPart(parts.length + 1, value));
    } finally {
      filled = 0;
      pool.give(held);
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let at = 0;
      while (at < value.byteLength) {
        // The buffer is taken at a part's first byte, so a push that waits holds none.
        buf ??= await pool.take();
        const n = Math.min(partSize - filled, value.byteLength - at);
        buf.set(value.subarray(at, at + n), filled);
        filled += n;
        at += n;
        bytes += n;
        if (bytes > most) throw new TooLarge(most);
        if (filled === partSize) await put();
      }
    }
    if (filled > 0) await put();
    return { parts, bytes };
  } catch (e) {
    if (buf !== undefined) {
      pool.give(buf);
      buf = undefined;
    }
    await reader.cancel(e).catch(() => undefined);
    throw e;
  }
}
