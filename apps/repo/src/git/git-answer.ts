import type { ReadableStream } from "@cloudflare/workers-types";

/**
 * An NDJSON answer and the bytes after it, in order: each stream is piped natively. A stream that
 * fails mid-way aborts the answer, which reaches git through its service binding as a read error,
 * not a clean end (apps/git/test/node/repo-abort.test.ts holds that in workerd).
 */
export function answer(
  parts: readonly (Uint8Array | ReadableStream<Uint8Array>)[],
): Response {
  const { readable, writable } = new IdentityTransformStream();
  const piped = async (): Promise<void> => {
    for (const part of parts) {
      if (part instanceof Uint8Array) {
        const writer = writable.getWriter();
        await writer.write(part);
        writer.releaseLock();
      } else await part.pipeTo(writable, { preventClose: true });
    }
    await writable.close();
  };
  piped().catch(async (error: unknown) => {
    await writable.abort(error).catch(() => undefined);
  });
  return new Response(readable, {
    headers: { "Content-Type": "application/x-ndjson" },
  });
}
