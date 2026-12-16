// RepoDomain's fetch answer as NDJSON lines (git-routes.ts LINES), read one at a time by RepoService,
// which relays them. Each line is small (a plan, a progress note, an error); a line past
// MAX_LINE_BYTES is a broken answer, not one to buffer.
import type { ReadableStream } from "@cloudflare/workers-types";

/** The largest line read: a plan names its packs' keys, a few KiB even for many packs. */
const MAX_LINE_BYTES = 1 << 20;

/** The content type of an answer in lines, sent as `accept` to ask for one. */
const LINES = "application/x-githost-lines";

const decoder = new TextDecoder();

class Lines {
  private readonly reader: ReadableStreamDefaultReader<unknown>;
  private buffered = "";
  private ended = false;
  private readonly max: number;

  /**
   * A stub's body is untyped: each chunk is checked to be bytes as it's read. `max`: the longest
   * line taken, MAX_LINE_BYTES unless the answer's lines are known to run longer.
   */
  constructor(body: ReadableStream<unknown>, max: number = MAX_LINE_BYTES) {
    this.reader = body.getReader();
    this.max = max;
  }

  /** The next line, parsed (unchecked), or null when the answer has ended. */
  async next(): Promise<unknown> {
    for (;;) {
      const at = this.buffered.indexOf("\n");
      if (at >= 0) {
        const text = this.buffered.slice(0, at);
        this.buffered = this.buffered.slice(at + 1);
        if (text === "") continue;
        const parsed: unknown = JSON.parse(text);
        return parsed;
      }
      if (this.ended) {
        if (this.buffered !== "")
          throw new Error("repo's fetch answer ended inside a line");
        return null;
      }
      const read: { done: boolean; value?: unknown } = await this.reader.read();
      if (read.done) {
        this.ended = true;
        this.buffered += decoder.decode();
      } else if (read.value instanceof Uint8Array)
        this.buffered += decoder.decode(read.value, { stream: true });
      else throw new Error("repo's fetch answer has a chunk that isn't bytes");
      if (
        this.buffered.length > this.max &&
        !this.buffered.includes("\n")
      )
        throw new Error("repo's fetch answer has a line too long");
    }
  }

  async cancel(reason: unknown): Promise<void> {
    await this.reader.cancel(reason);
  }
}

export { Lines, LINES };
