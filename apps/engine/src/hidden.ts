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
 * can't be read as text (keys-door's attacker, 2026-12-15 — a body searched while still compressed misses
 * the key and is then handed back whole).
 */
type HiddenRead =
  | { readonly how: "as-is" }
  | { readonly how: "decompress"; readonly format: "gzip" | "deflate" }
  | { readonly how: "refuse" };

/** The first bytes of a gzip stream. */
const GZIP = [0x1f, 0x8b] as const;
/** Enough of a body to tell its kind: gzip's mark is two bytes, a zlib header two, zstd's four. */
const HEAD = 4;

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

/** The encodings a content-encoding header names, lowercased, with the no-op `identity` dropped. */
function encodingsOf(encoding: string): string[] {
  return encoding
    .toLowerCase()
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token !== "" && token !== "identity");
}

/**
 * How to read a body with these first bytes and this content-encoding. Whether to decode turns on whether
 * the service declared a `content-encoding` — a way of sending, to be undone — never on the bytes alone:
 *
 * - **No content-encoding** (none, or only `identity`): the bytes are the file itself. Much of what a key
 *   fetches is compressed by its own nature and says nothing of it — an npm tarball is gzip, a wheel a zip,
 *   an image layer gzip or zstd — and is checked by a hash of exactly these bytes. So they're searched as
 *   they are and passed on untouched. A key hidden inside such a file isn't caught; nor could it be in
 *   base64 or reversed. What keeps a key safe is the services it may go to, not this.
 * - **One encoding we know, its bytes agreeing:** gzip (its bytes begin 1f 8b) and a zlib/deflate stream
 *   (its two-byte header) are undone here. The label alone is never enough: a `gzip` label whose bytes
 *   don't begin with the mark is refused, not searched blind — on the egress path the request forces
 *   `accept-encoding: identity`, so a `content-encoding` that comes back at all means the runtime left the
 *   body compressed, and bytes that don't match the label are something we can't read.
 * - **Anything else is refused:** a label we can't undo (brotli — which has no mark — zstd, compress, an
 *   unknown token), and a chain of more than one encoding, of which we'd undo only the outer and search the
 *   rest while they're still compressed. Refusing is a 502 the caller sees, never a key searched blind.
 */
function readOf(head: Uint8Array, encoding: string): HiddenRead {
  const named = encodingsOf(encoding);
  if (named.length === 0) return { how: "as-is" };
  if (named.length > 1) return { how: "refuse" };
  const one = named[0];
  if (one === "gzip" || one === "x-gzip")
    return starts(head, GZIP)
      ? { how: "decompress", format: "gzip" }
      : { how: "refuse" };
  if (one === "deflate")
    return isZlib(head)
      ? { how: "decompress", format: "deflate" }
      : { how: "refuse" };
  return { how: "refuse" };
}

/**
 * A stream that passes exactly so many bytes (workerd's FixedLengthStream): without one, the runtime sends
 * a streamed answer with no length, whatever its headers say.
 */
type HiddenSized = (bytes: number) => TransformStream;

/**
 * `response` with stars for each of `texts`, in its headers and its body. The body is read as text, decoded
 * first if the service declared an encoding its bytes confirm; undefined (so the caller refuses) when it
 * can't be read as text — a declared encoding we can't undo, or a chain of them. One read of the body at most.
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
  // The body starred, kept to its length when one is true of it (a resumed download, a range read it, and
  // starring leaves the length untouched). The runtime drops a streamed answer's length without this.
  const starred = (body: ReadableStream<Uint8Array>): Response => {
    const stars = body.pipeThrough(starring(words));
    const length = headers.get("content-length");
    return new Response(
      length === null ? stars : stars.pipeThrough(sized(Number(length))),
      { status: response.status, statusText: response.statusText, headers },
    );
  };
  if (response.body === null)
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  // No encoding declared: the bytes are the payload, so they're starred as they stream, without first
  // gathering any. A service that sends its headers and then its events slowly (an event stream, a long
  // poll) must not be held waiting for bytes that decide nothing here.
  const encoding = headers.get("content-encoding") ?? "";
  if (encodingsOf(encoding).length === 0) return starred(response.body);
  // An encoding is declared: look at the first bytes to decide whether we can undo it or must refuse.
  const [head, body] = await peek(response.body);
  const read = readOf(head, encoding);
  if (read.how === "refuse") {
    await body.cancel();
    return undefined;
  }
  // What we decode is no longer the encoding the header names, nor that length; both go.
  if (read.how !== "decompress") return starred(body);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return starred(body.pipeThrough(new DecompressionStream(read.format)));
}

/**
 * `body`'s first `HEAD` bytes, and `body` whole again from one held reader. It reads as many chunks as it
 * takes to have that many bytes (or to the end), never just the first: how a body is split into chunks is
 * the service's and the network's to decide, so a one- or zero-byte first chunk must not be mistaken for a
 * short body and let a still-compressed answer through unread.
 */
async function peek(
  body: ReadableStream<Uint8Array>,
): Promise<[Uint8Array, ReadableStream<Uint8Array>]> {
  const reader = body.getReader();
  const read: Uint8Array[] = [];
  let have = 0;
  let ended = false;
  while (have < HEAD) {
    const next = await reader.read();
    if (next.done) {
      ended = true;
      break;
    }
    if (next.value.length > 0) {
      read.push(next.value);
      have += next.value.length;
    }
  }
  const head = new Uint8Array(Math.min(have, HEAD));
  let at = 0;
  for (const chunk of read) {
    if (at >= head.length) break;
    const take = Math.min(chunk.length, head.length - at);
    head.set(chunk.subarray(0, take), at);
    at += take;
  }
  let sent = 0;
  return [
    head,
    new ReadableStream({
      async pull(controller) {
        const queued = read[sent];
        if (queued !== undefined) {
          sent++;
          controller.enqueue(queued);
          return;
        }
        if (ended) {
          controller.close();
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
