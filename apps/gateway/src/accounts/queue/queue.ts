// The Account DO's actor queue: types (backend-actor). Producers enqueue from anywhere in the DO,
// synchronously; the alarm is the only consumer, one message at a time, so queued work never
// interleaves with other queued work.

/** Lower runs first. */
export const PRIORITY_FOREGROUND = 0;
export const PRIORITY_BACKGROUND = 1;

/** Messages one alarm handles before re-arming: each may make one outside call. */
export const DRAIN_BATCH = 5;

/** A queued message: `type` is `<aspect>/<action>`; the payload is the message as JSON. */
export interface Row {
  readonly messageId: number;
  readonly type: string;
  readonly payload: string;
  readonly priority: number;
  readonly scheduled: number;
  readonly attempts: number;
  readonly createdAt: number;
}

export interface Message {
  readonly type: `${string}/${string}`;
}

/** What a receiver says about a message: done (delete it), or try again at `at`. */
export type Receipt =
  | { readonly done: true }
  | { readonly done: false; readonly retryAt: number };
