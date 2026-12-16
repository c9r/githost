// An answer with some words taken out of it as it streams (key-egress.ts). What replaces each is exactly as
// long, so an answer's length stays true: programs ask a file's size first, resume a download, fetch a
// range. All the words are looked for in one pass that steps over most bytes unread (Wu and Manber's way
// with several words), because a key's answers include whole packages.

/** Fewest bytes a word has: shorter ones would be found in answers that don't have them. */
const MIN_WORD = 8;
const STAR = 0x2a;

interface Words {
  readonly words: readonly Uint8Array[];
  /** The longest. */
  readonly most: number;
  /** The shortest: how much of each the search looks at. */
  readonly least: number;
  /** By two bytes, how far a search that meets them at its end may step. 0: a word may end here. */
  readonly steps: Uint8Array;
}

/** `texts` made ready to look for; undefined when there's nothing to. */
function wordsOf(texts: readonly string[]): Words | undefined {
  const words = [...new Set(texts)]
    .map((text) => new TextEncoder().encode(text))
    .filter((word) => word.length >= MIN_WORD);
  if (words.length === 0) return undefined;
  const least = Math.min(255, ...words.map((word) => word.length));
  const steps = new Uint8Array(1 << 16).fill(least - 1);
  for (const word of words)
    for (let end = 1; end < least; end++) {
      const pair = ((word[end - 1] ?? 0) << 8) | (word[end] ?? 0);
      steps[pair] = Math.min(steps[pair] ?? 0, least - 1 - end);
    }
  return {
    words,
    most: Math.max(...words.map((word) => word.length)),
    least,
    steps,
  };
}

/** Whether `word` is at `at`, as far as `bytes` goes. */
function isAt(bytes: Uint8Array, at: number, word: Uint8Array): boolean {
  const span = Math.min(word.length, bytes.length - at);
  for (let i = 0; i < span; i++) if (bytes[at + i] !== word[i]) return false;
  return true;
}

/** Stars over every whole word in `bytes`, and where a word that runs off the end may start. */
function starOut(
  { words, most, least, steps }: Words,
  bytes: Uint8Array,
): number {
  let clear = 0;
  for (let end = least - 1; end < bytes.length;) {
    const step = steps[((bytes[end - 1] ?? 0) << 8) | (bytes[end] ?? 0)] ?? 0;
    if (step > 0) {
      end += step;
      continue;
    }
    const at = end - least + 1;
    const found = words
      .filter((w) => at + w.length <= bytes.length && isAt(bytes, at, w))
      .reduce((longest, w) => Math.max(longest, w.length), 0);
    if (found > 0) {
      bytes.fill(STAR, at, at + found);
      clear = at + found;
      end = clear + least - 1;
    } else end++;
  }
  for (
    let at = Math.max(clear, bytes.length - most + 1);
    at < bytes.length;
    at++
  )
    if (words.some((w) => isAt(bytes, at, w))) return at;
  return bytes.length;
}

/** The body, with stars for each word. Only bytes that may start one wait for the next chunk. */
function starring(words: Words): TransformStream {
  let held = new Uint8Array(0);
  return new TransformStream({
    transform(chunk: Uint8Array, out) {
      const bytes = new Uint8Array(held.length + chunk.length);
      bytes.set(held);
      bytes.set(chunk, held.length);
      const upTo = starOut(words, bytes);
      held = bytes.slice(upTo);
      if (upTo > 0) out.enqueue(bytes.subarray(0, upTo));
    },
    flush(out) {
      if (held.length > 0) out.enqueue(held);
    },
  });
}

/**
 * What's done to a body before it's searched: taken as it is, decompressed first, or refused because it
 * can't be read. Decided from the bytes themselves, never from the content-encoding header, because the
 * runtime leaves that header in place whether or not it decoded the body, and a body can reach here still
 * compressed (an answer the runtime didn't decode). Searching bytes that are still compressed would miss
 * the key and then drop the header, handing it back whole (keys-door's attacker, 2026-12-15).
 */
type HiddenRead =
  | { readonly how: "as-is" }
  | { readonly how: "decompress"; readonly format: "gzip" | "deflate" }
  | { readonly how: "refuse" };

/** The first bytes of a compressed stream, by its kind. */
const GZIP = [0x1f, 0x8b] as const;
const ZSTD = [0x28, 0xb5, 0x2f, 0xfd] as const;

const starts = (head: Uint8Array, magic: readonly number[]): boolean =>
  magic.every((b, i) => head[i] === b);

/** A zlib stream's two-byte header: a deflate window, and a checksum that divides by 31. */
function isZlib(head: Uint8Array): boolean {
  const [first, second] = head;
  return (
    first !== undefined &&
    second !== undefined &&
    (first & 0x0f) === 8 &&
    (first & 0x80) === 0 &&
    ((first << 8) | second) % 31 === 0
  );
}

/**
 * How to read a body with these first bytes and this content-encoding. Whether to decode turns on whether
 * the service said it encoded the answer for sending (`content-encoding`), never on the bytes alone:
 *
 * - **No content-encoding:** the bytes are the file itself. Much of what a key fetches is compressed by
 *   nature and says nothing of it — an npm tarball is gzip, a wheel a zip, an image layer gzip or zstd —
 *   and is checked by a hash of exactly these bytes. So they're searched as they are and passed on
 *   untouched. A key hidden inside such a file isn't caught; nor could it be in base64 or reversed. What
 *   keeps a key safe is the services it may go to, not this.
 * - **A content-encoding is named:** it's a way of sending, to be undone. The name is never believed on
 *   its own, because the runtime leaves it in place whether or not it decoded the body. gzip (its bytes
 *   begin 1f 8b) and a declared zlib/deflate stream are undone here; zstd bytes we can't undo are refused.
 *   Past that the bytes no longer tell us: brotli has no mark, so brotli-compressed bytes and the plaintext
 *   the runtime would leave under a stale header look alike. So the label decides the rest. gzip always
 *   carries its mark, so a gzip label with no mark is text the runtime decoded, and is searched. A label
 *   naming anything we can't undo and can't rule out — brotli, zstd, compress, something unknown — is
 *   refused rather than searched blind: on the egress path the runtime leaves such a header only when it
 *   didn't decode (the caller asked for that encoding), so the bytes really are compressed.
 */
const SEARCHABLE = new Set(["gzip", "x-gzip"]);

function readOf(head: Uint8Array, encoding: string): HiddenRead {
  const e = encoding.trim().toLowerCase();
  if (e === "" || e === "identity") return { how: "as-is" };
  // gzip's mark isn't printable text, so its bytes are enough. A zlib stream begins 0x78, which is also
  // "x", and its checksum matches one text in 31, so it's undone only where the header names deflate too.
  if (starts(head, GZIP)) return { how: "decompress", format: "gzip" };
  if (starts(head, ZSTD)) return { how: "refuse" };
  if (e.includes("deflate") && isZlib(head))
    return { how: "decompress", format: "deflate" };
  return SEARCHABLE.has(e) ? { how: "as-is" } : { how: "refuse" };
}

/**
 * A stream that passes exactly so many bytes (workerd's FixedLengthStream): without one, the runtime sends
 * a streamed answer with no length, whatever its headers say.
 */
type HiddenSized = (bytes: number) => TransformStream;

/**
 * `response` with stars for each of `texts`, in its headers and its body. The body is read as text, decoded
 * first if it's still compressed; undefined (so the caller refuses) when it can't be read as text. Only the
 * actual bytes decide, never the content-encoding header. One read of the body at most.
 */
async function hidden(
  response: Response,
  texts: readonly string[],
  sized: HiddenSized,
): Promise<Response | undefined> {
  const words = wordsOf(texts);
  if (words === undefined) return response;
  const headers = new Headers();
  for (const [name, value] of response.headers)
    headers.append(
      name,
      texts.reduce(
        (text, word) => text.replaceAll(word, "*".repeat(word.length)),
        value,
      ),
    );
  if (response.body === null)
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  const [head, body] = await peek(response.body);
  const read = readOf(head, headers.get("content-encoding") ?? "");
  if (read.how === "refuse") {
    await body.cancel();
    return undefined;
  }
  // What we send on is text (decoded here, or already text), so no content-encoding is true of it, and
  // its compressed length isn't either. The length header is kept only when nothing was encoded, for the
  // programs that read it (a resumed download, a range).
  let text = body;
  if (read.how === "decompress")
    text = body.pipeThrough(new DecompressionStream(read.format));
  if (read.how === "decompress" || headers.has("content-encoding")) {
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  const stars = text.pipeThrough(starring(words));
  const length = headers.get("content-length");
  return new Response(
    length === null ? stars : stars.pipeThrough(sized(Number(length))),
    { status: response.status, statusText: response.statusText, headers },
  );
}

/** `body`'s first chunk's bytes, and `body` whole again from one held reader. */
async function peek(
  body: ReadableStream<Uint8Array>,
): Promise<[Uint8Array, ReadableStream<Uint8Array>]> {
  const reader = body.getReader();
  const first = await reader.read();
  const head = first.value ?? new Uint8Array(0);
  let sentHead = first.done;
  return [
    head,
    new ReadableStream({
      async pull(controller) {
        if (!sentHead) {
          sentHead = true;
          controller.enqueue(head);
          return;
        }
        try {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    }),
  ];
}

export type { HiddenSized as Sized };
export { hidden };
