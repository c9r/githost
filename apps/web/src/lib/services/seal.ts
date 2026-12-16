// The viewer's seal for one request, and the grant refusals it outlives (lib/grant.ts): every call
// a page makes with the seal goes through withSeal, so a stale grant gets one fresh seal from auth
// and later calls in the request carry it.

import { withGrant } from "../grant.ts";

export interface SealHolder {
  /** identify()'s seal, or the fresh one a grant refusal got; null for a stranger. */
  readonly seal: string | null;
  /**
   * `call` with the seal, re-made as a grant refusal allows: `grant-pending` waits and calls again,
   * `grant-stale` asks auth for a fresh seal and calls again, once. A stranger's call is made once.
   */
  withSeal<T>(call: (seal: string | null) => Promise<T>): Promise<T>;
}

export function sealHolder(
  initial: string | null,
  /** A fresh seal from auth for the request's session cookie; null when auth refuses it now. */
  reverify: () => Promise<string | null>,
  /** The page's retries, counted apart from its own calls (lib/budget.ts Budget.retry). */
  retry: (why: string, calls: number) => boolean,
): SealHolder {
  let seal = initial;
  return {
    get seal() {
      return seal;
    },
    async withSeal<T>(call: (on: string | null) => Promise<T>): Promise<T> {
      if (seal === null) return call(null);
      const r = await withGrant(
        {
          seal,
          // Its call is counted by the retry that asked for it (2: this verify, then the call).
          reverify,
          sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
          retry,
        },
        call,
      );
      seal = r.seal;
      return r.value;
    },
  };
}
