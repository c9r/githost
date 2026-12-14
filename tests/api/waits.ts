// How long a check waits for a notification, from how long githost may take to send one.
import { CATCH_UP_MS } from "../../apps/gateway/src/events/catch-up.ts";

/**
 * A notification's ceiling. notify holds an event up to CATCH_UP_MS while its repository's Tenant
 * catches up (a loaded gate lags the index), and the events, notify and deliver queues it passes
 * through are shared with every suite: a minute more for those. A check polls for the notification
 * itself, so this only bounds a hang; a notification on time comes as soon as it's sent.
 */
export const NOTIFIED_MS = CATCH_UP_MS + 60_000;
