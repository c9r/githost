// How auth's entries answer what's thrown: the schema guard's refusal is a 503 to retry, not a 500.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Refused } from "@githost/directory/d1";
import { HttpError } from "@githost/lib/http-error";
import { errorResponse, isUpgrading } from "../src/error-response.ts";

const quietly = (error: unknown): Response => {
  const log = console.error;
  console.error = (): void => {};
  try {
    return errorResponse(error);
  } finally {
    console.error = log;
  }
};

void describe("errorResponse", () => {
  void it("answers a D1 write refused while it upgrades with 503 and Retry-After", async () => {
    const response = quietly(new Refused("upgrading"));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Retry-After"), "5");
    const body: unknown = await response.json();
    assert.equal(
      typeof body === "object" && body !== null
        ? Reflect.get(body, "type")
        : undefined,
      "upgrading",
    );
  });

  void it("leaves every other refusal and error as it was", () => {
    assert.equal(isUpgrading(new Refused("claimed")), false);
    assert.equal(quietly(new Refused("claimed")).status, 500);
    assert.equal(quietly(new Error("boom")).status, 500);
    assert.equal(
      quietly(new HttpError({ status: 404, message: "Not Found" })).status,
      404,
    );
  });
});
