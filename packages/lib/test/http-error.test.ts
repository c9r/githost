// HttpError's round trip between a Domain and its client: what a route threw is what its caller
// catches, a plan's refusal with its numbers included, and nothing a body merely resembles.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  acceptedPermissions,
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

  void it("says which refusal it is: its own code, its plan's, or its type's, and no code it doesn't know", async () => {
    const over = async (error: HttpError) =>
      (await fromHttpErrorResponse(toHttpErrorResponse(error))).code;
    const refusal = { status: 403, message: "no" };
    deepStrictEqual(
      [
        await over(
          new HttpError({
            ...refusal,
            type: "forbidden",
            code: "role_required",
          }),
        ),
        await over(
          new HttpError({ ...refusal, type: "over-limit", planLimit }),
        ),
        await over(new HttpError({ ...refusal, type: "budget" })),
        await over(new HttpError({ ...refusal, type: "forbidden" })),
        (
          await fromHttpErrorResponse(
            new Response(JSON.stringify({ message: "no", code: "made_up" }), {
              status: 403,
            }),
          )
        ).code,
      ],
      ["role_required", "storage_limit", "budget_spent", undefined, undefined],
    );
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

  void it("carries what a refused route takes as GitHub's X-Accepted-GitHub-Permissions, at every hop", async () => {
    const sent = toHttpErrorResponse(
      new HttpError({
        status: 403,
        type: "forbidden",
        message: "token lacks contents:write",
        code: "token_limit",
        accepted: "contents=write",
      }),
    );
    strictEqual(
      sent.headers.get("X-Accepted-GitHub-Permissions"),
      "contents=write",
    );
    strictEqual((await fromHttpErrorResponse(sent)).accepted, "contents=write");
    const forged = await fromHttpErrorResponse(
      new Response(JSON.stringify({ message: "no" }), {
        status: 403,
        headers: { "X-Accepted-GitHub-Permissions": "contents=admin" },
      }),
    );
    strictEqual(forged.accepted, undefined);
  });

  void it("writes the header as GitHub does: name=level by commas, alternatives by semicolons", () => {
    deepStrictEqual(
      [
        acceptedPermissions([
          [
            ["pull_requests", "read"],
            ["contents", "read"],
          ],
          [
            ["issues", "read"],
            ["contents", "read"],
          ],
        ]),
        acceptedPermissions([[["administration", "write"]]]),
        acceptedPermissions([]),
        acceptedPermissions([[]]),
        acceptedPermissions([[["Contents", "read"]]]),
      ],
      [
        "pull_requests=read,contents=read; issues=read,contents=read",
        "administration=write",
        undefined,
        undefined,
        undefined,
      ],
    );
  });
});
