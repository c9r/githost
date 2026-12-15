// The pieces every Domain's edge and client use: routing by path segment, an HttpError's round
// trip from a route to a client with its type, and a call that fails to arrive. Moved with the
// modules from apps/gateway/test/util-domain.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fetchDomain,
  formatAuthorization,
  isNamed,
  statusOf,
} from "../src/domain-fetch.ts";
import { fetchDomainStream } from "../src/domain-fetch-stream.ts";
import { fromHttpErrorResponse, HttpError } from "../src/http-error.ts";
import { toHttpErrorResponse } from "../src/http-error-response.ts";
import { isPathEnd, nextPathSegment } from "../src/routing.ts";

void describe("nextPathSegment", () => {
  void it("peels one decoded segment at a time, and says when the path ends", () => {
    assert.deepEqual(nextPathSegment("/sessions/b%20o/tokens"), [
      "sessions",
      "/b%20o/tokens",
    ]);
    assert.deepEqual(nextPathSegment("/b%20o/tokens"), ["b o", "/tokens"]);
    assert.deepEqual(nextPathSegment("/tokens"), ["tokens", ""]);
    assert.deepEqual(nextPathSegment(""), [undefined, ""]);
    assert.deepEqual(nextPathSegment("/"), [undefined, ""]);
    assert.equal(isPathEnd(""), true);
    assert.equal(isPathEnd("/"), true);
    assert.equal(isPathEnd("/x"), false);
  });

  void it("a malformed percent-escape is HttpError 400 bad-path", () => {
    assert.throws(
      () => nextPathSegment("/%E0%A4%A"),
      (e) =>
        e instanceof HttpError && e.status === 400 && e.type === "bad-path",
    );
  });
});

void describe("HttpError's round trip", () => {
  void it("a route's HttpError reaches the client whole, its type included", async () => {
    const back = await fromHttpErrorResponse(
      toHttpErrorResponse(
        new HttpError({
          status: 409,
          type: "exists",
          message: "Already exists",
        }),
      ),
    );
    assert.ok(back instanceof HttpError);
    assert.deepEqual(
      { status: back.status, type: back.type, message: back.message },
      { status: 409, type: "exists", message: "Already exists" },
    );
    const plain = await fromHttpErrorResponse(
      toHttpErrorResponse(new HttpError({ status: 404, message: "Not found" })),
    );
    assert.equal(plain.status, 404);
    assert.equal(plain.type, undefined);
    assert.equal(plain.retryAfter, undefined);
  });

  void it("a refusal that ends on its own carries Retry-After across, in whole seconds", async () => {
    const response = toHttpErrorResponse(
      new HttpError({
        status: 503,
        type: "grant-pending",
        message: "Paused",
        retryAfter: 2,
      }),
    );
    assert.equal(response.headers.get("Retry-After"), "2");
    const back = await fromHttpErrorResponse(response);
    assert.deepEqual(
      { status: back.status, type: back.type, retryAfter: back.retryAfter },
      { status: 503, type: "grant-pending", retryAfter: 2 },
    );
  });

  void it("a body that isn't an HttpError's is the status alone", async () => {
    for (const body of ["<html>Bad gateway</html>", "", '{"error":"x"}']) {
      const back = await fromHttpErrorResponse(
        new Response(body, { status: 502, statusText: "Bad Gateway" }),
      );
      assert.deepEqual(
        { status: back.status, type: back.type, message: back.message },
        { status: 502, type: undefined, message: "Status 502" },
      );
    }
  });

  void it("only HttpError is honored: anything else, even an Error carrying a status, is a bare 500", async () => {
    const res = toHttpErrorResponse(
      Object.assign(new Error("secret detail"), { status: 404 }),
    );
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { message: "Internal error" });
  });
});

void describe("fetchDomain", () => {
  void it("a call that fails to arrive is HttpError 503 unavailable; a budget overrun stays itself", async () => {
    const down = {
      fetch: () => Promise.reject(new Error("Network connection lost.")),
    };
    await assert.rejects(
      fetchDomain(down, "https://account.local/x", { method: "GET" }),
      (e) =>
        e instanceof HttpError && e.status === 503 && e.type === "unavailable",
    );
    const overrun = Object.assign(new Error("over"), {
      name: "SubrequestBudgetExceeded",
    });
    const over = { fetch: () => Promise.reject(overrun) };
    await assert.rejects(
      fetchDomain(over, "https://account.local/x", { method: "GET" }),
      (e) => e === overrun,
    );
  });

  void it("fetchDomainStream maps a failed call the same way", async () => {
    const down = {
      fetch: () => Promise.reject(new Error("Network connection lost.")),
    };
    await assert.rejects(
      fetchDomainStream(down, "https://repo.local/git/fetch", {
        method: "POST",
      }),
      (e) =>
        e instanceof HttpError &&
        e.status === 503 &&
        e.type === "unavailable" &&
        e.message ===
          "POST https://repo.local/git/fetch: Network connection lost.",
    );
    const overrun = Object.assign(new Error("over"), {
      name: "SubrequestBudgetExceeded",
    });
    await assert.rejects(
      fetchDomainStream(
        { fetch: () => Promise.reject(overrun) },
        "https://repo.local/git/fetch",
        { method: "POST" },
      ),
      (e) => e === overrun,
    );
  });

  void it("formatAuthorization spreads to a bearer header, or to nothing", () => {
    assert.deepEqual(formatAuthorization("t"), { Authorization: "Bearer t" });
    assert.deepEqual(formatAuthorization(undefined), {});
  });
});

void describe("errors matched by name", () => {
  void it("isNamed matches name and message, whatever the class; statusOf reads 400-599 only", () => {
    const crossed = Object.assign(new Error("gone"), {
      name: "StoreError",
      status: 404,
    });
    assert.equal(isNamed(crossed, "StoreError"), true);
    assert.equal(isNamed(crossed, "BodyTooLarge"), false);
    assert.equal(isNamed({ name: "StoreError" }, "StoreError"), false);
    assert.equal(statusOf(crossed), 404);
    assert.equal(statusOf({ status: 200 }), undefined);
    assert.equal(statusOf({ status: 404.5 }), undefined);
    assert.equal(statusOf(undefined), undefined);
  });
});
