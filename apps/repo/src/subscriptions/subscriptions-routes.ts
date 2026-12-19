// The subscriptions aspect's routes, within the repository's object `r<repoId>`: can() once (one
// subrequest), then local SQL, and for the watchers of one that isn't public, who reads it. A write's Inbox copy follows on the outbox stream, in its transaction.
import {
  FRONTS,
  anonymous,
  job,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";

const mine = [principal, service(FRONTS, "collab")];

const SUBSCRIPTIONS_ROUTES: readonly Route[] = [
  {
    aspect: "subscriptions",
    method: "GET",
    path: "/subscription",
    accepts: mine,
    subrequests: 1,
    summary:
      "Whether the caller watches this repository, and since when (metadata:read). Subscriptions.Val.",
  },
  {
    aspect: "subscriptions",
    method: "PUT",
    path: "/subscription",
    accepts: mine,
    subrequests: 1,
    summary:
      "The caller watches this repository, as GitHub's watching (metadata:read); again changes nothing. Subscriptions.Val.",
  },
  {
    aspect: "subscriptions",
    method: "DELETE",
    path: "/subscription",
    accepts: mine,
    subrequests: 1,
    summary:
      "The caller stops watching this repository (metadata:read). 204, also when they weren't.",
  },
  {
    aspect: "subscriptions",
    method: "GET",
    path: "/subscribers",
    accepts: [anonymous, job, ...mine],
    subrequests: 3,
    summary:
      "Who watches this repository, by account id (metadata:read): ?after=&limit=≤100&skip=. Unless it's public, only those who read it now: the Tenant's roles, 64 accounts a call (≤2). Subscriptions.Page.",
  },
];

export { SUBSCRIPTIONS_ROUTES };
