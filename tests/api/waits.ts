// How long a check waits for a notification before it calls the wait a hang.
/**
 * A notification's ceiling. The system sends one from its repository's queue as soon as the event is
 * written, so a check that polls gets it within seconds. The queues it passes through are shared with
 * every part of the run, so two minutes bounds only a hang: a notification on time comes as soon as it's sent.
 */
export const NOTIFIED_MS = 120_000;
