// Which reader builds a fetch (program design/engine-reads.md §2): RepoService's choice, since
// RepoDomain's plan says what a fetch gets and needn't know where it runs.
//
// - The pool is `reader-0` … `reader-<N-1>`, N from ENGINE_READERS; 0 is none, and every build goes
//   to the repository's own EngineDomain, as before readers.
// - A plan's `affinity` (the fork network, else the repository) is rendezvous-hashed over the pool:
//   the same network goes to the same reader, whose cache and single-flight it shares, and changing
//   N moves 1/N of networks. A repository's affinity moves once, from `r<id>` to `n<network>`, when
//   it's first forked: its cache moves with it, once. Only the first two are ever tried: one spill, so the route's
//   subrequests stay fixed whatever N is.
// - A build too large for any reader (fitsReader) goes to the writer instead.
// - The client's request is read up to SPILL_BYTES + 1 before the first try, so a busy first
//   choice can be retried on the second. A larger request can't be replayed: it goes once, as the
//   last choice, which waits for room rather than be refused at once.

/** The most of a client's upload-pack request RepoService holds to resend it to a second reader. */
const SPILL_BYTES = 1 << 20;

/** ENGINE_READERS as a count: a whole number of at least 0; anything else is 0, none. */
function readerCount(value: string | undefined): number {
  if (value === undefined || value === "") return 0;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/**
 * A 32-bit hash of `s`'s UTF-16 code units, stable everywhere: FNV-1a, then murmur3's finalizer.
 * FNV-1a alone scores names that differ only in their last character (`n7:0`, `n7:1`…) too much
 * alike for rendezvous; the finalizer spreads them.
 */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** The readers `affinity` tries, first choice first: at most two of the pool of `n`. */
function readerChoices(affinity: string, n: number): string[] {
  const scored: { i: number; score: number }[] = [];
  for (let i = 0; i < n; i++)
    scored.push({ i, score: hash32(affinity + ":" + String(i)) });
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.i - b.i));
  return scored.slice(0, 2).map((s) => "reader-" + String(s.i));
}

/** A client's request: held whole when it's at most SPILL_BYTES, else the stream as it was. */
type Held =
  | { readonly kind: "bytes"; readonly bytes: Uint8Array }
  | { readonly kind: "stream"; readonly stream: ReadableStream<Uint8Array> };

/**
 * `body` read up to `limit` + 1 bytes: whole if it ends by then; else a stream of what was read and
 * the rest after it, unread.
 */
async function holdUpTo(
  body: ReadableStream<Uint8Array>,
  limit = SPILL_BYTES,
): Promise<Held> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.byteLength;
      }
      return { kind: "bytes", bytes };
    }
    chunks.push(value);
    total += value.byteLength;
    if (total > limit) break;
  }
  const read = chunks;
  return {
    kind: "stream",
    stream: new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const next = read.shift();
        if (next !== undefined) {
          controller.enqueue(next);
          return;
        }
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: async (reason) => {
        await reader.cancel(reason);
      },
    }),
  };
}

export type { Held };
export { holdUpTo, readerChoices, readerCount, SPILL_BYTES };
