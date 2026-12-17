// web's subrequest budget: the count per request, its limit and what passing it does. Every call
// through a binding (repo, auth, the Cache API, KV) spends one, so a page's count is fixed by
// construction and a page that would pass the limit fails in tests, not in production.

/**
 * 20, a fixed count far inside the Workers Paid limit. Home sets it: identity, unread and its 6
 * calls (8), its feed's 4 older pages back to the marker as main's read (lib/home/feed.ts), and
 * then the names it shows (2), which of its decisions' repositories the viewer still reads (1)
 * and up to 5 merge boxes: 20 at most, so Home always reads the feed's full depth. Each page's own
 * count is held by its ceiling, not by this.
 */
export const BUDGET = 20;

/**
 * Calls a page may make again, apart from its BUDGET, when a seal is refused for its grant
 * (lib/grant.ts): a `grant-stale` costs 2 (auth's fresh seal, then the call), a `grant-pending` 1.
 * Past it, the refusal stands instead, so a page at its full count still answers an agent whose
 * grant just changed, and its calls stay at most BUDGET + RETRIES.
 */
export const RETRIES = 4;

export class SubrequestBudgetExceeded extends Error {
  readonly used: number;
  readonly limit: number;
  readonly what: string;
  constructor(used: number, limit: number, what: string) {
    super(
      `subrequest budget exceeded: ${what} would be subrequest ${used} of ${limit}`,
    );
    this.name = "SubrequestBudgetExceeded";
    this.used = used;
    this.limit = limit;
    this.what = what;
  }
}

/** What a counting binding charges for each call: a Budget, or AMBIENT. */
export interface Spender {
  spend(what: string): void;
}

/** One call's time, from asking to its answer's headers: what a page waited on (Server-Timing). */
export interface Took {
  readonly what: string;
  readonly ms: number;
}

/** The most calls a Server-Timing header names: each call's own entry, then one for the rest. */
export const TIMED = 24;

export class Budget implements Spender {
  used = 0;
  readonly log: string[] = [];
  /** Each timed call, in the order its answer came. */
  readonly took: Took[] = [];
  /** What the budget is for, e.g. "GET /repo.git/info/refs", for messages. */
  label = "";
  // Declared, not parameter properties, so Node runs this module as it is (type stripping).
  readonly limit: number;
  readonly enforce: boolean;
  /** Calls made again for a refused grant, counted apart from `used` (RETRIES). */
  retried = 0;
  readonly retryLimit: number;
  constructor(limit = BUDGET, enforce = false, retryLimit = RETRIES) {
    this.limit = limit;
    this.enforce = enforce;
    this.retryLimit = retryLimit;
  }
  /**
   * Before a refused call is made again: `calls` more go to the retries' count, and the refused
   * call leaves the page's own (its repeat spends it again). False, counting nothing, when the
   * retries' count would pass its limit: then the refusal stands.
   */
  retry(what: string, calls: number): boolean {
    if (this.retried + calls > this.retryLimit) return false;
    this.retried += calls;
    this.used = Math.max(0, this.used - 1);
    this.log.push(`retry (${String(calls)}): ${what}`);
    return true;
  }
  /** A call's answer came `ms` after it was asked. */
  timed(what: string, ms: number): void {
    this.took.push({ what, ms });
  }
  spend(what: string): void {
    this.used++;
    this.log.push(what);
    if (this.used <= this.limit) return;
    if (this.enforce)
      throw new SubrequestBudgetExceeded(this.used, this.limit, what);
    if (this.used === this.limit + 1)
      console.warn(
        `subrequests over budget (${this.limit}) at ${what} [${this.label}]: ${this.log.join(", ")}`,
      );
  }
}

/**
 * A Server-Timing header for a page that took `totalMs` and the calls `took`: the slowest
 * first, at most TIMED of them, then how many more and their time together. A browser's devtools
 * shows it; a page someone finds slow says which call it waited on.
 */
export function serverTiming(totalMs: number, took: readonly Took[]): string {
  const quote = (s: string): string =>
    '"' +
    s
      .replace(/[\\"]/g, "")
      .replace(/[^\x20-\x7e]/g, "?")
      .slice(0, 120) +
    '"';
  const slowest = took.toSorted((a, b) => b.ms - a.ms);
  const shown = slowest.slice(0, TIMED);
  const rest = slowest.slice(TIMED);
  return [
    `total;dur=${String(totalMs)}`,
    ...shown.map(
      (t, i) => `c${String(i + 1)};desc=${quote(t.what)};dur=${String(t.ms)}`,
    ),
    ...(rest.length === 0
      ? []
      : [
          `more;desc=${quote(String(rest.length) + " more")};dur=${String(rest.reduce((n, t) => n + t.ms, 0))}`,
        ]),
  ].join(", ");
}
