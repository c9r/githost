// A reader's admission (program design/engine-reads.md §5): builds weighed by their memory, at
// most a budget in flight, a short queue past it. This is the reader object's fast pre-check, not
// the bound: an object's memory resets on a deploy while its Container's builds run on, so the
// engine process's own gate (eng-flight's) is what holds. Pure: time and timers come from outside.

/**
 * One build's memory: 100 MiB, and 2 KiB an object sent. eng-load measured a clone of 132k objects
 * at 464–473 MB peak RSS over a ~180 MB baseline (2026-12-16): gix's count holds more per object
 * than the 400 bytes first estimated.
 */
export const BUILD_BASE_BYTES = 100 * 2 ** 20;
export const BUILD_BYTES_PER_OBJECT = 2048;
/** What every build shares once per process (eng-load: the block and object caches). */
export const SHARED_BYTES = 128 * 2 ** 20;
/** A reader's memory: standard-4's, the largest engine class (engine-size.ts ENGINE_CLASSES takes it from here). */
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
