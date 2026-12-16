// The route table's shape (src/route-table.ts): a route's service acceptance is the Accept that
// requireService takes, and a table's bound is its most expensive route or consumer batch.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Accept } from "../src/claims.ts";
import {
  anonymous,
  hiddenRoutes,
  maxSubrequests,
  type Route,
  service,
} from "../src/route-table.ts";

void describe("a route table", () => {
  void it("declares a service acceptance as requireService's Accept", () => {
    const accept: Accept = { iss: ["api", "web"], purpose: "read" };
    const accepts = service(accept.iss, accept.purpose);
    assert.deepEqual(accepts, { kind: "service", ...accept });
  });

  void it("says which routes an earlier one of the same shape hides", () => {
    const get = (path: string) => ({ method: "GET", path }) as const;
    assert.deepEqual(
      hiddenRoutes([
        get("/grants/:accountId"),
        get("/grants/:repoId"),
        { method: "PUT", path: "/grants/:repoId" },
        get("/grants/:repoId/teams"),
        get("/pulls/:number(\\d+)"),
        get("/pulls/:name"),
      ]),
      ["GET /grants/:accountId hides /grants/:repoId"],
    );
  });

  void it("is bounded by its most expensive route or consumer batch", () => {
    const route = (subrequests: number): Route => ({
      aspect: "repo",
      method: "GET",
      path: "/",
      accepts: [anonymous],
      subrequests,
      summary: "",
    });
    assert.equal(maxSubrequests([], []), 0);
    assert.equal(maxSubrequests([route(3), route(5)], []), 5);
    assert.equal(
      maxSubrequests(
        [route(3)],
        [
          {
            queue: "q",
            maxBatchSize: 4,
            subrequestsPerMessage: 2,
            summary: "",
          },
        ],
      ),
      8,
    );
  });
});
