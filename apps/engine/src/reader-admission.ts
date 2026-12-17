// A reader's admission (program design/engine-reads.md §5): builds weighed by their memory, at
// most a budget in flight, a short queue past it. This is the reader object's fast pre-check, not
// the bound: an object's memory resets on a deploy while its Container's builds run on, so the
// engine process's own gate (eng-flight's) is what holds. Pure: time and timers come from outside.

/**
 * One build's memory: 400 MiB, and 256 bytes an object counted, as the engine's own gate weighs it
 * (crates/engine/src/flight.rs BUILD_BASE, BUILD_PER_OBJECT, where the measurements are): r112's
 * repack of 4.09M objects peaked at 893 MiB anon (2026-12-17), about 200 bytes an object, and a
 * clone of 191k objects at about 100 MiB. The 2 KiB first read was RSS, mostly the packs' mapped
 * pages.
 */
export const BUILD_BASE_BYTES = 400 * 2 ** 20;
export const BUILD_BYTES_PER_OBJECT = 256;
/** What every build shares once per process (eng-load: the block and object caches). */
export const SHARED_BYTES = 128 * 2 ** 20;
/** A reader's memory: standard-4's, the largest engine class (engine-classes.ts ENGINE_CLASSES takes it from here). */
export const READER_MEMORY = 12 * 2 ** 30;

/** How long a try that has a second choice waits for room before it's told the reader is busy. */
export const QUEUE_MS = 20_000;

/** A build's estimated memory, from the objects its listed packs hold (unknown: the base alone). */
export function buildWeight(objects: number | undefined): number {
  const n =
    objects !== undefined && Number.isFinite(objects) && objects > 0
      ? objects
      : 0;
  return BUILD_BASE_BYTES + BUILD_BYTES_PER_OBJECT * n;
}

/** The memory a reader of `memory` bytes admits builds into: less the shared caches and a tenth. */
export function readerBudget(memory: number): number {
  return Math.max(0, Math.floor((memory - SHARED_BYTES) * 0.9));
}

/** Whether a build over packs of `objects` could ever run on a reader; if not, the writer builds it. */
export function fitsReader(objects: number | undefined): boolean {
  return buildWeight(objects) <= readerBudget(READER_MEMORY);
}

/** Admitted: release it once the build's answer has been read (or failed). */
export type Release = () => void;

interface Waiter {
  readonly weight: number;
  readonly admit: (release: Release) => void;
}

/**
 * Builds in flight, by weight, against a budget. `enter` admits at once while there's room, else
 * queues until there is or `until` passes (then undefined: busy). A build heavier than the whole
 * budget is never admitted (`fits` says so before anyone waits): it belongs to the writer.
 */
export class Admission {
  private used = 0;
  private readonly waiting: Waiter[] = [];

  private readonly budget: number;

  constructor(budget: number) {
    this.budget = budget;
  }

  /** Whether a build of `weight` could ever run here. */
  fits(weight: number): boolean {
    return weight <= this.budget;
  }

  /** In flight, by weight (tests, logs). */
  inFlight(): number {
    return this.used;
  }

  /** Waiting for room (tests, logs). */
  queued(): number {
    return this.waiting.length;
  }

  async enter(
    weight: number,
    waitMs: number,
    timer: (ms: number, done: () => void) => () => void = defaultTimer,
  ): Promise<Release | undefined> {
    if (!this.fits(weight)) return undefined;
    // First come, first served: nobody overtakes a build already waiting.
    if (this.waiting.length === 0 && this.used + weight <= this.budget)
      return this.take(weight);
    if (waitMs <= 0) return undefined;
    return await new Promise<Release | undefined>((resolve) => {
      const waiter: Waiter = {
        weight,
        admit: (release) => {
          cancel();
          resolve(release);
        },
      };
      const cancel = timer(waitMs, () => {
        const i = this.waiting.indexOf(waiter);
        if (i >= 0) this.waiting.splice(i, 1);
        resolve(undefined);
        // Its place freed: those behind it may fit now.
        this.drain();
      });
      this.waiting.push(waiter);
    });
  }

  private take(weight: number): Release {
    this.used += weight;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.used -= weight;
      this.drain();
    };
  }

  /** Admit waiters in order while the first one fits. */
  private drain(): void {
    for (;;) {
      const next = this.waiting[0];
      if (next === undefined || this.used + next.weight > this.budget) return;
      this.waiting.shift();
      next.admit(this.take(next.weight));
    }
  }
}

function defaultTimer(ms: number, done: () => void): () => void {
  const t = setTimeout(done, ms);
  return () => {
    clearTimeout(t);
  };
}

/**
 * Rooms held for flights until each ends (program clone-via-r2.md): a flight's head answers at
 * once, and its room goes back when a follow sees it end, or at `capMs` from the head at most. A
 * second hold of a flight already held gives its room back at once: the engine builds it once.
 * Memory only, as Admission is: a reset forgets both together.
 */
export class FlightHolds {
  private readonly held = new Map<
    string,
    { release: () => void; cancel: () => void }
  >();
  private readonly capMs: number;
  private readonly timer: (ms: number, done: () => void) => () => void;

  constructor(
    capMs: number,
    timer: (ms: number, done: () => void) => () => void = defaultTimer,
  ) {
    this.capMs = capMs;
    this.timer = timer;
  }

  /** Hold `release` until flight `hash` ends, or give it back now if the flight is held already. */
  hold(hash: string, release: () => void): void {
    if (this.held.has(hash)) {
      release();
      return;
    }
    const cancel = this.timer(this.capMs, () => {
      this.end(hash);
    });
    this.held.set(hash, { release, cancel });
  }

  /** Flight `hash` ended (or its cap passed): its room goes back, once. */
  end(hash: string): void {
    const h = this.held.get(hash);
    if (h === undefined) return;
    this.held.delete(hash);
    h.cancel();
    h.release();
  }

  /** The flights holding room. */
  flights(): string[] {
    return [...this.held.keys()];
  }
}

/** How much of a follow's line is looked at: an end says so in its first few keys. */
const LOOKED_AT = 64;

/**
 * Whether the start of a follow's NDJSON line says the flight ended: `"done":true`, `"inline":`
 * or `"failed":true` in its first LOOKED_AT characters. Only the start is kept, so an `inline`
 * line of a megabyte of base64 costs nothing more than a short one (rev-eng).
 */
export function endsFlight(lineStart: string): boolean {
  const head = lineStart.slice(0, LOOKED_AT).replace(/\s/g, "");
  return (
    head.startsWith("{") &&
    (head.includes('"done":true') ||
      head.includes('"inline":') ||
      head.includes('"failed":true'))
  );
}

/**
 * `body`, NDJSON passed on unchanged, calling `end` at the first whole line that says the flight
 * ended (FlightEvent's `done`, `inline` or `failed`). Lines are only looked at, never trusted: the
 * follow's reader in RepoService judges them.
 */
export function watchingFollow(
  body: ReadableStream<Uint8Array>,
  end: () => void,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  // The current line's first LOOKED_AT characters, never more.
  let head = "";
  let ended = false;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        if (ended) return;
        const text = decoder.decode(chunk, { stream: true });
        let at = 0;
        for (;;) {
          const nl = text.indexOf("\n", at);
          const piece = nl === -1 ? text.slice(at) : text.slice(at, nl);
          if (head.length < LOOKED_AT)
            head += piece.slice(0, LOOKED_AT - head.length);
          if (nl === -1) break;
          if (endsFlight(head)) {
            ended = true;
            end();
            return;
          }
          head = "";
          at = nl + 1;
        }
      },
    }),
  );
}
