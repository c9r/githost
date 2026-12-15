// Body caps (charter; PLAN.md "Bounded bodies"). Production enforces them at Cloudflare's edge
// and runtime; local development doesn't, so the gateway enforces them itself, always: local
// serve refuses what production refuses. In production the edge answers first: it takes a whole
// chunked push of over 100 MB and refuses it with its own 413 before the Worker reads any of it
// (measured on githost.ai, 2026-12-15).

/** Incoming Worker request bodies (Free and Pro zone plans). */
export const MAX_REQUEST_BODY = 100_000_000;
/** Bodies a Durable Object or Container sends out. */
export const MAX_OUTGOING_BODY = 100 * 2 ** 20;

export class BodyTooLarge extends Error {
  constructor(
    readonly what: string,
    readonly limit: number,
  ) {
    super(`${what} exceeds ${limit} bytes`);
    this.name = "BodyTooLarge";
  }
}

/** Pass `body` through, erroring past `max` bytes; `over()` tells whether it did. */
export function capped(
  body: ReadableStream<Uint8Array>,
  max: number,
  what: string,
): { body: ReadableStream<Uint8Array>; over: () => boolean } {
  let n = 0;
  let over = false;
  const t = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, c) {
      n += chunk.byteLength;
      if (n > max) {
        over = true;
        c.error(new BodyTooLarge(what, max));
        return;
      }
      c.enqueue(chunk);
    },
  });
  return { body: body.pipeThrough(t), over: () => over };
}

/** Git shows this text for a push refused for its size. */
export const PUSH_TOO_LARGE =
  `push refused: the request body exceeds ${MAX_REQUEST_BODY / 1e6} MB, the most one HTTP request may carry.\n` +
  `Push in steps of under 95 MB, or import it in parts (docs/using/repositories.md, "Large pushes").\n`;
