// GET /api/v3/rate_limit (GitHub's shape; docs/api/rate-limits.md "Rate limits"): the caller's limits, from
// the state the router's meter got when the request was verified (accounts/ratelimit.ts). Free:
// it costs nothing against the limit, and no call past authentication.
import type { Bucket } from "../accounts/ratelimit";
import { currentMeter } from "../auth/meter";
import { ghJson, type Route } from "./v3";

const shape = (b: Bucket, used = b.used, remaining = b.remaining) => ({
  limit: b.limit,
  used,
  remaining,
  reset: b.reset,
});

export const routes: Route[] = [
  {
    method: "GET",
    pattern: "/rate_limit",
    action: "any",
    handler: async () => {
      const r = currentMeter()?.rate ?? null;
      if (r === null)
        return ghJson(
          {
            message: "rate limit state unavailable",
            documentation_url: "https://docs.github.com/rest/rate-limit",
          },
          500,
        );
      // Anonymous callers: the binding tracks no counts; the limit and its window are what there is.
      const core = r.anonymous ? shape(r.core, 0, r.core.limit) : shape(r.core);
      return ghJson({
        resources: { core, graphql: shape(r.graphql) },
        rate: core,
      });
    },
  },
];
