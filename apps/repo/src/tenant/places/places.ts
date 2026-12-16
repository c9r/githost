// The places aspect's contract (program notebooks/what-runs.md, "The cap"): how much runs at once for
// one payer, jobs, agents' sessions and agents' containers counted apart. Nothing is refused for being
// over the number: it waits, and asks again when it's told a place is free, or on its own a few
// minutes later. A kind may also have hours a day (UTC): once they're spent, nothing of that kind is
// given a place or renewed until the next day, and whoever asks is told so rather than kept waiting.

/**
 * What takes a place: a CI job, an agent's session that's awake, or an agent's container (which costs
 * the operator's own account by the second). Each kind has its own numbers.
 */
type PlaceKind = "job" | "session" | "container";

/**
 * A holder's whole truth, every time it asks: what it has running and what it wants to start. So one
 * call renews, gives back and takes, and an answer that was lost mends itself at the next ask.
 */
interface PlacesAsk {
  readonly kind: PlaceKind;
  /** Who asks, and is told when a place is free: a job's repository id, or a session's. */
  readonly holder: string;
  /** Running now. Each keeps its place, whatever the number is. */
  readonly holds: readonly string[];
  /** Ready to start, the first first. */
  readonly wants: readonly string[];
}

interface PlacesAnswer {
  /** Which of `wants` may start: each has a place now. */
  readonly granted: readonly string[];
  /** How many of this kind may run at once for this payer. */
  readonly places: number;
  /** How many have a place now, every holder's together. */
  readonly taken: number;
  /** How many places those ahead of this holder in line want: what it waits behind. */
  readonly ahead: number;
  /**
   * When the places just answered for run out unless they're renewed. With the day's hours spent,
   * `holds` weren't renewed, and this is when the next day's hours begin.
   */
  readonly until: number;
  /** The kind's hours a day are spent: nothing was given or renewed, and nothing waits. */
  readonly spent: boolean;
  /** The kind's hours a day; null for none. */
  readonly hours: number | null;
}

/** The operator's numbers for a kind: one left out stays as it is, and null goes back to the default. */
interface PlacesSet {
  readonly kind: PlaceKind;
  readonly places?: number | null | undefined;
  readonly hours?: number | null | undefined;
}

/** Each kind's numbers and what's taken, waiting and used today, for whoever may see the payer's usage. */
type PlacesState = {
  readonly [K in PlaceKind]: {
    readonly places: number;
    readonly taken: number;
    readonly waiting: number;
    /** Hours a day (UTC); null for none. */
    readonly hours: number | null;
    /** The ms held today, every holder's together. */
    readonly usedMs: number;
  };
};

export type {
  PlaceKind as Kind,
  PlacesAnswer as Answer,
  PlacesAsk as Ask,
  PlacesSet as Set,
  PlacesState as State,
};
