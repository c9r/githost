// web's subrequest budget: the count per request, its limit and what passing it does. Every call
// through a binding (repo, auth, the Cache API, KV) spends one, so a page's count is fixed by
// construction and a page that would pass the limit fails in tests, not in production.

/**
 * 24, a fixed count far inside the Workers Paid limit. Home sets it (lib/home/read.ts): who's signed
 * in and the unread dot (2); its first reads (6); for each owner whose agents the viewer answers for,
 * their agents' words (3 owners at most) and their totals (4 at most), and those owners' names (1);
 * the orders their work is in (4); the people and repositories all of it names (2) and which of those the agents name they may read (1); and the feed's
 * older page, only where that leaves room. Each page's own count is held by its ceiling, not by this.
 */
export const BUDGET = 24;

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
  /** When it was asked, in ms after the page began: which calls waited on which (timingLine). */
  readonly at: number;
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
  /** When the page began (Date.now()): each call's `at` counts from it. */
  began = Date.now();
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
  /** A call asked at `asked` (Date.now()) answered `ms` later. */
  timed(what: string, ms: number, asked: number): void {
    this.took.push({ what, ms, at: asked - this.began });
  }
  /** `call`, timed as `what` (a call the page's bindings don't time, such as its chrome's). */
  async time<T>(what: string, call: () => Promise<T>): Promise<T> {
    const asked = Date.now();
    try {
      return await call();
    } finally {
      this.timed(what, Date.now() - asked, asked);
    }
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

/** The most calls one timing line lists: a page makes at most BUDGET, and its chrome a few. */
const LOGGED = 40;

/**
 * One line per signed-in page, logged when its body has streamed (Workers Logs): its route, who
 * viewed it, its time to headers and to its last byte, and each call as [what, asked at, ms], in
 * the order asked. A component that reads while it renders finishes after the headers, so
 * Server-Timing can't name it; this can. Read for #393: is each start page under a second for the
 * person who leads the agents, and if not, which calls in a row made it slow. The viewer's login
 * and the calls' paths (an internal id, a login) are in it on purpose, to trace one person's slow
 * page: it belongs in Workers Logs, for operators, and is never copied anywhere public.
 */
export function timingLine(
  page: {
    readonly route: string;
    readonly status: number;
    readonly viewer: { readonly login: string; readonly kind: string };
    readonly headersMs: number;
    readonly doneMs: number;
    /** The viewer left before the body ended: `doneMs` is when. */
    readonly abandoned?: true;
    /** The page failed while its body streamed. */
    readonly failed?: true;
  },
  took: readonly Took[],
): string {
  return JSON.stringify({
    timing: "page",
    ...page,
    calls: took
      .toSorted((a, b) => a.at - b.at)
      .slice(0, LOGGED)
      .map((t) => [t.what, t.at, t.ms]),
    ...(took.length > LOGGED ? { more: took.length - LOGGED } : {}),
  });
}
