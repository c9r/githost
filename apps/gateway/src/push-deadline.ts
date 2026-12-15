// A push's engine call, held to progress rather than to a total time. The push body streams to the
// engine; each chunk the engine takes re-arms the stall timer, and once the body has all gone, the
// engine has the same time again to answer. A 100 MB push over a slow link moves the whole time,
// so it finishes however long it takes; an engine that stops taking the body or never answers
// (githost.ai, 2026-12-15: r17's receive waited 51 minutes on an egress call that never answered,
// and so did the client) ends the push with git's own refusal, and no ref moves, since refs move
// only after the engine answers.
//
// The command list is read from the body's first bytes as they pass (crates/wire, through
// wire.ts), so the refusal names every ref in git's terms.

import { type Commands, receiveCommands } from "./wire";

/** How long a push's engine call may go without taking a body chunk or answering. */
export const ENGINE_STALL_MS = 10 * 60_000;

/** The most of the body's start kept to read the command list from. */
const COMMANDS_MAX = 1 << 20;

/** What a push's engine call came to. */
export type Watched<T> =
  | { ok: T }
  | {
      /** No progress for the stall time: the call was abandoned. */
      stalled: true;
      /** The push's command list, when its start had passed. */
      commands: Commands | null;
    };

/**
 * Run `call` with `body` passed through a watch: the call is abandoned (its signal aborted) once
 * `stallMs` pass with no chunk of the body taken and no answer. → its result, or the stall.
 *
 * `length`, the body's declared length, goes on with it (a FixedLengthStream), so the engine is
 * sent a Content-Length, as it was before the watch. A body the watch made chunked broke
 * githost.ai's pushes (2026-12-15): the engine's server (tiny_http) left an unread chunked body's
 * end in the connection, and the next call on it, of any kind, got a bare 400. The engine now
 * reads every body to its end (crates/engine answer), and engines still running the earlier image
 * are kept safe by this.
 */
export async function watchedEngineCall<T>(
  body: ReadableStream<Uint8Array>,
  call: (body: ReadableStream<Uint8Array>, signal: AbortSignal) => Promise<T>,
  stallMs: number = ENGINE_STALL_MS,
  length: number | null = null,
): Promise<Watched<T>> {
  const abort = new AbortController();
  let commands: Commands | null = null;
  let head: Uint8Array | null = new Uint8Array(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stalled = (): void => {};
  const stall = new Promise<"stalled">((resolve) => {
    stalled = () => resolve("stalled");
  });
  const arm = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      abort.abort(new Error("push stalled"));
      stalled();
    }, stallMs);
  };
  const watched = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        arm();
        if (head !== null) {
          const grown = new Uint8Array(head.length + chunk.length);
          grown.set(head);
          grown.set(chunk, head.length);
          try {
            commands = receiveCommands(grown);
            head =
              commands === null && grown.length < COMMANDS_MAX ? grown : null;
          } catch {
            head = null;
          }
        }
        c.enqueue(chunk);
      },
      // The body has all gone: the engine has the stall time again to answer.
      flush() {
        arm();
      },
    }),
  );
  const sent =
    length === null
      ? watched
      : watched.pipeThrough(new FixedLengthStream(length));
  arm();
  try {
    const answered = call(sent, abort.signal).then((v) => ({ ok: v }));
    const won = await Promise.race([answered, stall]);
    if (won === "stalled") {
      // The abandoned call ends with the abort, or never: either way, nobody waits on it.
      answered.catch(() => {});
      return { stalled: true, commands };
    }
    return won;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
