// The row meter's running count (row-meter.ts), apart from the runtime: what the actor queue needs to
// label a stretch of an invocation, importable where `cloudflare:workers` isn't (Node's tests).
import { AsyncLocalStorage } from "node:async_hooks";

/** Rows and statements, a whole invocation's or one part's. */
export interface Tally {
  read: number;
  written: number;
  statements: number;
}

/** A part's rows, over every run of its label: `runs` tells one costly message from many small ones. */
export interface Part extends Tally {
  runs: number;
}

/** One invocation's count while it runs. */
export interface Meter {
  /** Cursors still growing: summed when the invocation ends. */
  readonly cursors: {
    cursor: RowCounts;
    part: Tally | undefined;
    /** The statement's text, for the invocation's costliest (`rows.top`). */
    query: string;
  }[];
  /** Counts known at once (the key-value API, setAlarm), the invocation's own. */
  readonly direct: Tally;
  readonly parts: Map<string, Part>;
}

/** What the store carries: the invocation's meter, and the part it's in. */
export interface Slot {
  readonly meter: Meter;
  readonly part: Tally | undefined;
}

/** A cursor's counts, as SqlStorageCursor has them. */
export interface RowCounts {
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/** The running invocation's meter, carried through its awaits. */
export const store = new AsyncLocalStorage<Slot>();

export const tally = (): Tally => ({ read: 0, written: 0, statements: 0 });

/** Run `fn` with its rows also counted under `label`, within the running invocation's count. */
function meterPart<T>(label: string, fn: () => T): T {
  const slot = store.getStore();
  if (slot === undefined) return fn();
  let part = slot.meter.parts.get(label);
  if (part === undefined) {
    part = { ...tally(), runs: 0 };
    slot.meter.parts.set(label, part);
  }
  part.runs += 1;
  return store.run({ meter: slot.meter, part }, fn);
}

export { meterPart };
