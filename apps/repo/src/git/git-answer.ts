import type { ReadableStream } from "@cloudflare/workers-types";

/**
 * An NDJSON answer and the bytes after it, in order: each stream is piped natively. A stream that
 * fails mid-way aborts the answer, which reaches git through its service binding as a read error,
 * not a clean end (apps/git/test/node/repo-abort.test.ts holds that in workerd).
 */
export function answer(parts: readonly Part[]): Response {
  return answerAfter([], async () => parts);
}

/** A piece of an answer: bytes, or a stream piped as it comes. */
export type Part = Uint8Array | ReadableStream<Uint8Array>;

/**
 * An answer whose status leaves now: `first` at once, then what `rest` comes to, however long it
 * takes. git's Worker answers git when the first line comes, so a build that waits for room (up to
 * the engine gate's 120 s) holds no response headers back (clone-via-r2.md, Settled 2). `rest`
 * says its own failures as lines: one it throws aborts the answer, which git's Worker says on band 3.
 */
export function answerAfter(
  first: readonly Part[],
  rest: () => Promise<readonly Part[]>,
): Response {
  const { readable, writable } = new IdentityTransformStream();
  const pipe = async (parts: readonly Part[]): Promise<void> => {
    for (const part of parts) {
      if (part instanceof Uint8Array) {
        const writer = writable.getWriter();
        await writer.write(part);
        writer.releaseLock();
      } else await part.pipeTo(writable, { preventClose: true });
    }
  };
  const piped = async (): Promise<void> => {
    await pipe(first);
    await pipe(await rest());
    await writable.close();
  };
  piped().catch(async (error: unknown) => {
    await writable.abort(error).catch(() => undefined);
  });
  return new Response(readable, {
    headers: { "Content-Type": "application/x-ndjson" },
  });
}
