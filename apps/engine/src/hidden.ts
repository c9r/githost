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
 * A stream that passes exactly so many bytes (workerd's FixedLengthStream): without one, the runtime sends
 * a streamed answer with no length, whatever its headers say.
 */
type HiddenSized = (bytes: number) => TransformStream;

/** Encodings the runtime undoes as an answer's body is read (test/hidden-workerd.test.ts). */
const DECODED: readonly string[] = ["gzip", "br"];

/**
 * `response` with stars for each of `texts`, in its headers and its body. Undefined when the service
 * compressed it, though it was asked not to, in a way that can't be read here.
 */
function hidden(
  response: Response,
  texts: readonly string[],
  sized: HiddenSized,
): Response | undefined {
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
  const encoding = headers.get("content-encoding") ?? "identity";
  if (encoding !== "identity" && response.body !== null) {
    if (!DECODED.includes(encoding)) return undefined;
    // Read decoded, so neither is true of what's sent on.
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  const { body } = response;
  const stars = body?.pipeThrough(starring(words)) ?? null;
  const length = headers.get("content-length");
  return new Response(
    stars === null || length === null
      ? stars
      : stars.pipeThrough(sized(Number(length))),
    { status: response.status, statusText: response.statusText, headers },
  );
}

export type { HiddenSized as Sized };
export { hidden };
