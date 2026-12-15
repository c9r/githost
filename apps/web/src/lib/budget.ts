// web's subrequest budget: the count per request, its limit and what passing it does. Every call
// through a binding (repo, auth, the Cache API, KV) spends one, so a page's count is fixed by
// construction and a page that would pass the limit fails in tests, not in production.

export const BUDGET = 16;

export class SubrequestBudgetExceeded extends Error {
  constructor(
    readonly used: number,
    readonly limit: number,
    readonly what: string,
  ) {
    super(
      `subrequest budget exceeded: ${what} would be subrequest ${used} of ${limit}`,
    );
    this.name = "SubrequestBudgetExceeded";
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
  constructor(
    readonly limit = BUDGET,
    readonly enforce = false,
  ) {}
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
