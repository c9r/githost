// The push bytes a Container has taken in since it started (engine-size.ts `restartAfter`), kept so
// that no push's body touches the Engine DO's storage while it streams.
//
// Why: when a Durable Object shuts down (a deploy's code update reaching its max_delay, which the
// Engine object, never idle, always does), Cloudflare lets in-flight requests finish only if they
// don't access its storage; one that does "will be stopped immediately"
// (durable-objects/concepts/durable-object-lifecycle, "Shutdown behavior"). The count used to be
// read and written at every MiB of a push, so every push over 1 MiB in flight at a deploy was cut
// ("unpacker error"). Now a stream only adds to memory, and the count is read and written at a
// call's start, before any body streams; losing what a reset cuts short costs only a later restart.
//
// Kept apart from engine-domain.ts, which needs the Workers runtime, so node's tests can reach it.

/** Where the count persists: the Engine DO's KV ("ingested"). */
export interface IngestStore {
  get(): number | undefined;
  put(total: number): void;
}

export class Ingest {
  /** The count as last read or written; undefined until a call's start reads it. */
  #stored: number | undefined;
  /** Bytes streams have added since. */
  #pending = 0;

  readonly #store: IngestStore;

  constructor(store: IngestStore) {
    this.#store = store;
  }

  /** During a stream: memory only, never the store. */
  add(n: number): void {
    this.#pending += n;
  }

  /**
   * At a call's start, before its body streams: read the count once, write what streams have added
   * since, → the total.
   */
  settle(): number {
    const stored = this.#stored ?? this.#store.get() ?? 0;
    const total = stored + this.#pending;
    if (this.#pending > 0) this.#store.put(total);
    this.#stored = total;
    this.#pending = 0;
    return total;
  }

  /** A new Container started (at a call's start): nothing taken in yet. */
  reset(): void {
    this.#store.put(0);
    this.#stored = 0;
    this.#pending = 0;
  }
}
