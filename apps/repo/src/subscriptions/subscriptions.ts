// The subscriptions aspect's contract: who watches this repository, as GitHub's watching. Watching
// paths (or one thing until it's done) is the watches aspect's.

/** The caller's own: watching or not, and since when. */
interface Subscription {
  readonly subscribed: boolean;
  readonly at: number | null;
}

/** One watcher. */
interface Subscriber {
  readonly accountId: number;
  readonly at: number;
}

/** A page of watchers by account id; `next` is the id to read on after, null at the end. */
interface SubscribersPage {
  readonly subscribers: readonly Subscriber[];
  readonly next: number | null;
}

/** The most watchers one page gives. */
const MAX_PAGE = 100;

export type { SubscribersPage as Page, Subscriber, Subscription as Val };
export { MAX_PAGE };
