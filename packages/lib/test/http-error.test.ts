// HttpError's round trip between a Domain and its client: what a route threw is what its caller
// catches, a plan's refusal with its numbers included, and nothing a body merely resembles.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fromHttpErrorResponse,
  HttpError,
  type PlanLimit,
} from "../src/http-error.ts";
import { toHttpErrorResponse } from "../src/http-error-response.ts";

const planLimit: PlanLimit = {
  code: "storage_limit",
  account: "mona",
  plan: "free",
  used: 900,
  included: 1000,
  refusedAt: 1100,
  page: "https://githost.test/settings/billing",
};

void describe("HttpError across a Domain's edge", () => {
  void it("keeps a plan's refusal whole", async () => {
    const got = await fromHttpErrorResponse(
      toHttpErrorResponse(
        new HttpError({
          status: 403,
          type: "over-limit",
          message: "no room",
          planLimit,
        }),
      ),
    );
    deepStrictEqual(
      [got.status, got.type, got.message, got.planLimit],
      [403, "over-limit", "no room", planLimit],
    );
  });

  void it("says nothing of a plan when there was none", async () => {
    const res = toHttpErrorResponse(
      new HttpError({ status: 404, type: "not-found", message: "Not Found" }),
    );
    deepStrictEqual(await res.clone().json(), {
      type: "not-found",
      message: "Not Found",
    });
    strictEqual((await fromHttpErrorResponse(res)).planLimit, undefined);
  });

  void it("drops numbers that aren't a plan's", async () => {
    const got = await fromHttpErrorResponse(
      new Response(
        JSON.stringify({
          message: "no",
          planLimit: { ...planLimit, used: "900" },
        }),
        { status: 403 },
      ),
    );
    strictEqual(got.planLimit, undefined);
  });
});
