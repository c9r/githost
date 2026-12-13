// Read-your-writes for the browser (program reads.md, "Fresh reads stay with the write"). The
// gateway's D1 reads may come from a replica that lags a write by a moment. A write's answer
// carries `x-githost-bookmark` (src/d1.ts), and a client that sends it back reads from at least
// that point. Agents and gh send the header themselves. A browser can't, so the web UI keeps it
// for the browser in a short-lived cookie: a page whose API calls wrote sets it, and the next
// renders send it on every API call (a form post, then its redirect, sees the write).

export const BOOKMARK_COOKIE = "githost_bookmark";
export const BOOKMARK_HEADER = "x-githost-bookmark";
/** Long enough for a redirect and the pages after it; replicas catch up well within it. */
export const BOOKMARK_MAX_AGE = 60;

/** One render's bookmark: what the browser brought (its cookie), and what this render's writes made. */
export class Bookmarks {
  wrote: string | null = null;
  readonly from: string | null;
  constructor(from: string | null) {
    this.from = from;
  }

  /** The bookmark for an API call: this render's newest write, else the browser's. */
  header(): string | null {
    return this.wrote ?? this.from;
  }

  /** After an API call: a write's answer moves the bookmark on (a read's doesn't need to). */
  saw(method: string, res: Response): void {
    const b = res.headers.get(BOOKMARK_HEADER);
    if (b !== null && b !== "" && method !== "GET" && method !== "HEAD")
      this.wrote = b;
  }

  /** The Set-Cookie for this page's answer, if its calls wrote; append it (sign-in sets others). */
  cookie(secure: boolean): string | null {
    if (this.wrote === null) return null;
    return `${BOOKMARK_COOKIE}=${encodeURIComponent(this.wrote)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${BOOKMARK_MAX_AGE}${secure ? "; Secure" : ""}`;
  }
}
