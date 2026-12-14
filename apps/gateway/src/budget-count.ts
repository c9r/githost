// The subrequest budget itself: the count, its limit and what passing it does. Kept apart
// from budget.ts, whose counting bindings and engine fetch are the gateway's own, so that
// apps/web's middleware, which counts its own subrequests the same way, imports only this.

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
  /** The instance whose invocation this budget is (budgetEntryPoints), or null. */
  scope: object | null = null;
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
