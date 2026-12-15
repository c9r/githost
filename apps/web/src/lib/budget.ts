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

export class Budget implements Spender {
  used = 0;
  readonly log: string[] = [];
  /** What the budget is for, e.g. "GET /repo.git/info/refs", for messages. */
  label = "";
  // Declared, not parameter properties, so Node runs this module as it is (type stripping).
  readonly limit: number;
  readonly enforce: boolean;
  constructor(limit = BUDGET, enforce = false) {
    this.limit = limit;
    this.enforce = enforce;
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
