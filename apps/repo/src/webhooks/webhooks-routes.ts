// The webhooks aspect's routes within the repository's object `r<repoId>`, and the
// githost-hook-deliveries consumer that calls two of them. Every hook route is hooks:admin, and
// Not Found to anyone else (as GitHub answers). prepare and record accept only repo's own
// hook-deliveries claim.
import {
  FRONTS,
  principal,
  service,
  type Consumer,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const admin = [principal, COLLAB];

/** The service claim repo's delivery consumer calls prepare and record under. */
const HOOK_DELIVERIES = { iss: ["repo"], purpose: "hook-deliveries" } as const;

const consumerOnly = [service(HOOK_DELIVERIES.iss, HOOK_DELIVERIES.purpose)];

const WEBHOOKS_ROUTES: readonly Route[] = [
  {
    aspect: "webhooks",
    method: "GET",
    path: "/webhooks",
    accepts: admin,
    subrequests: 1,
    summary:
      "The repository's webhooks, oldest first (hooks:admin, else 404): at most MAX_HOOKS Webhooks.Val.",
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks",
    accepts: admin,
    subrequests: 2,
    summary:
      "Create a webhook (hooks:admin, else 404): Webhooks.Write with its url. 201 with Webhooks.Val; 422 past MAX_HOOKS, for a URL that isn't public http(s), a secret past MAX_SECRET or events past MAX_EVENTS. An active hook is pinged: one send.",
  },
  {
    aspect: "webhooks",
    method: "GET",
    path: "/webhooks/:webhook_id(\\d+)",
    accepts: admin,
    subrequests: 1,
    summary: "One webhook (hooks:admin, else 404). 404 when there's none.",
  },
  {
    aspect: "webhooks",
    method: "PATCH",
    path: "/webhooks/:webhook_id(\\d+)",
    accepts: admin,
    subrequests: 1,
    summary:
      "Change a webhook (hooks:admin, else 404): Webhooks.Write, absent fields kept, checked as on create. 200 with Webhooks.Val.",
  },
  {
    aspect: "webhooks",
    method: "DELETE",
    path: "/webhooks/:webhook_id(\\d+)",
    accepts: admin,
    subrequests: 1,
    summary:
      "Delete a webhook and its deliveries (hooks:admin, else 404). 204.",
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/pings",
    accepts: admin,
    subrequests: 2,
    summary: "Ping a webhook (hooks:admin, else 404): one send. 204.",
  },
  {
    aspect: "webhooks",
    method: "GET",
    path: "/webhooks/:webhook_id(\\d+)/deliveries",
    accepts: admin,
    subrequests: 1,
    summary:
      "A page of the hook's deliveries, newest first (hooks:admin, else 404): ?limit (at most MAX_DELIVERY_PAGE) and ?cursor (a delivery id). Repo.Page of Webhooks.DeliverySummary.",
  },
  {
    aspect: "webhooks",
    method: "GET",
    path: "/webhooks/:webhook_id(\\d+)/deliveries/:delivery_id(\\d+)",
    accepts: admin,
    subrequests: 1,
    summary:
      "One delivery with its request and response (hooks:admin, else 404): Webhooks.DeliveryVal.",
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/deliveries/:delivery_id(\\d+)/attempts",
    accepts: admin,
    subrequests: 2,
    summary:
      "Send a delivery again, under its guid (hooks:admin, else 404): one send. 202; 422 when its body was cut and its event has gone.",
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/prepare",
    accepts: consumerOnly,
    subrequests: 3,
    summary:
      "For the delivery consumer: Webhooks.DeliveryMessage in, the signed request out (WebhooksOps.Prepared), or 204 when there's nothing to send. One directory read for the names the body carries; a push reads its commits from the engine in 1 or 2 more, and a workflow_run, check_suite or status its commit in 1, or 2 when a fork's pull is at it.",
  },
  {
    aspect: "webhooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/deliveries",
    accepts: consumerOnly,
    subrequests: 0,
    summary:
      "For the delivery consumer: record what a delivery saw (Webhooks.DeliveryResult). 201 with its id, or 204 when the hook has gone.",
  },
];

/** Per delivery: prepare, the POST to the hook's URL, record. */
const DELIVERY_SUBREQUESTS = 3;
/** Deliveries per invocation: main's HOOK_DELIVERY_BATCH. */
const DELIVERY_BATCH = 4;

const WEBHOOKS_CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-hook-deliveries",
    maxBatchSize: DELIVERY_BATCH,
    subrequestsPerMessage: DELIVERY_SUBREQUESTS,
    summary:
      "Webhook deliveries: per message, RepoDomain's prepare, the POST to the hook's URL (re-checked first), and RepoDomain's record.",
  },
];

export {
  DELIVERY_BATCH,
  DELIVERY_SUBREQUESTS,
  HOOK_DELIVERIES,
  WEBHOOKS_CONSUMERS,
  WEBHOOKS_ROUTES,
};
