// What web does when a Domain refuses a seal for its grant (lib claims.ts checkGrantVersion): the two
// refusals that end on their own, handled once here for every call a page makes with the viewer's
// seal (platform-lead, 2026-12-15).
//
// - 503 `grant-pending`: auth has changed the agent's grant and its home Tenant hasn't received it
//   yet. Wait out Retry-After and call again with the same seal, at most PENDING_TRIES times; never
//   re-verify, since auth's seal is already the newer one.
// - 401 `grant-stale`: the seal predates a narrowing the Tenant holds. Ask auth for a fresh seal and
//   call again, once. A second one is the refusal it says, never a loop.
//
// Each retry is one more call, so a page's subrequests stay fixed: at most 1 + PENDING_TRIES + 1
// calls and one more verify, whatever happens. A retry asks first (`retry`): the page counts its
// retries apart from its own calls, with a cap for the whole page (lib/budget.ts RETRIES), and
// once that's spent the refusal stands.

import { HttpError } from "@githost/lib/http-error";
import { GrantStale } from "./code/reads.ts";
import { isChangeover } from "./changeover.ts";

/** Most retries of a `grant-pending` refusal: auth's delivery retries are of the order of its wait. */
export const PENDING_TRIES = 2;

/** Longest a page waits on one Retry-After, seconds: a page holds a connection, so the wait is short. */
export const PENDING_WAIT_MAX_S = 5;

export interface GrantDeps {
  /** The viewer's seal, as identify() verified it. */
  seal: string;
  /** A fresh seal from auth for the same cookie; null when auth refuses it now (then the refusal stands). */
  reverify(): Promise<string | null>;
  /** Waits `ms`; a test's is instant. */
  sleep(ms: number): Promise<void>;
  /**
   * Whether the call may be made again, `calls` more of them (a fresh seal's verify counts):
   * false once the page's retries are spent. Absent: always.
   */
  retry?(why: "grant-pending" | "grant-stale", calls: number): boolean;
}

/** Seconds a `grant-pending` refusal, or a deploy's changeover, says to wait; undefined when `e` is neither. */
function pendingWait(e: unknown): number | undefined {
  if (!(e instanceof HttpError) || e.status !== 503) return undefined;
  // A deploy's changeover (lib/changeover.ts) waits the same way: once, then the page says updating.
  if (e.type !== "grant-pending" && !isChangeover(e)) return undefined;
  return Math.min(e.retryAfter ?? 1, PENDING_WAIT_MAX_S);
}

function isStale(e: unknown): boolean {
  return (
    e instanceof GrantStale ||
    (e instanceof HttpError && e.status === 401 && e.type === "grant-stale")
  );
}

/**
 * `call` with the viewer's seal, re-made as a grant refusal allows. The seal the last call carried is
 * the one a later call in the same request should carry: `withGrant` answers it with the result.
 */
export async function withGrant<T>(
  d: GrantDeps,
  call: (seal: string) => Promise<T>,
): Promise<{ value: T; seal: string }> {
  let seal = d.seal;
  let pending = 0;
  let reverified = false;
  for (;;) {
    try {
      return { value: await call(seal), seal };
    } catch (e) {
      const wait = pendingWait(e);
      if (
        wait !== undefined &&
        pending < (isChangeover(e) ? 1 : PENDING_TRIES) &&
        (d.retry?.("grant-pending", 1) ?? true)
      ) {
        pending++;
        await d.sleep(wait * 1000);
        continue;
      }
      if (isStale(e) && !reverified && (d.retry?.("grant-stale", 2) ?? true)) {
        reverified = true;
        const fresh = await d.reverify();
        if (fresh === null) throw e;
        seal = fresh;
        continue;
      }
      throw e;
    }
  }
}
