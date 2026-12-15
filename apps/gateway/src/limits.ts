// Body caps (charter; PLAN.md "Bounded bodies"). Production enforces them at Cloudflare's edge
// and runtime; local development doesn't, so strict mode (STRICT=1) enforces them here first.
// Production runs with STRICT=1 too (cloudflare.config.ts): the edge cuts a chunked push past
// 100 MiB with nothing git can show, so the gateway counts it and answers 413 first.
// Follow-up (plat-pack, 2026-12-14): once the battery's single large push is under 100 MB, or
// tests the refusal instead, the request cap applies always, so local serve refuses what
// production refuses. Until then it is STRICT-only, because that push is over the cap.

/** Incoming Worker request bodies (Free and Pro zone plans). */
export const MAX_REQUEST_BODY = 100_000_000;
/** Bodies a Durable Object or Container sends out. */
export const MAX_OUTGOING_BODY = 100 * 2 ** 20;

export const isStrict = (env: object) =>
  (env as { STRICT?: string }).STRICT === "1";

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
  `Push in steps of fewer commits (see docs/using/repositories.md, "Large pushes").\n`;
