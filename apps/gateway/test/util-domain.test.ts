// The shared pieces every Domain's edge and client use (src/util): routing by path segment, an
// HttpError's round trip from a route to a client with its type, and a call that fails to arrive.
import { describe, expect, it } from "vitest";
import { fetchDomain, formatAuthorization } from "../src/util/domain-fetch";
import {
  fromHttpErrorResponse,
  HttpError,
  toHttpErrorResponse,
} from "../src/util/http-error";
import { isPathEnd, nextPathSegment } from "../src/util/routing";

describe("nextPathSegment", () => {
  it("peels one decoded segment at a time, and says when the path ends", () => {
    expect(nextPathSegment("/sessions/b%20o/tokens")).toEqual([
      "sessions",
      "/b%20o/tokens",
    ]);
    expect(nextPathSegment("/b%20o/tokens")).toEqual(["b o", "/tokens"]);
    expect(nextPathSegment("/tokens")).toEqual(["tokens", ""]);
    expect(nextPathSegment("")).toEqual([undefined, ""]);
    expect(nextPathSegment("/")).toEqual([undefined, ""]);
    expect(isPathEnd("")).toBe(true);
    expect(isPathEnd("/")).toBe(true);
    expect(isPathEnd("/x")).toBe(false);
  });

  it("a malformed percent-escape is HttpError 400 bad-path", () => {
    expect(() => nextPathSegment("/%E0%A4%A")).toThrow(HttpError);
    try {
      nextPathSegment("/%E0%A4%A");
    } catch (e) {
      expect(e).toMatchObject({ status: 400, type: "bad-path" });
    }
  });
});

describe("HttpError's round trip", () => {
  it("a route's HttpError reaches the client whole, its type included", async () => {
    const back = await fromHttpErrorResponse(
      toHttpErrorResponse(
        new HttpError({
          status: 409,
          type: "exists",
          message: "Already exists",
        }),
      ),
    );
    expect(back).toBeInstanceOf(HttpError);
    expect(back).toMatchObject({
      status: 409,
      type: "exists",
      message: "Already exists",
    });
    const plain = await fromHttpErrorResponse(
      toHttpErrorResponse(new HttpError({ status: 404, message: "Not found" })),
    );
    expect(plain).toMatchObject({ status: 404, type: undefined });
  });

  it("only HttpError is honored: anything else, even an Error carrying a status, is a bare 500", async () => {
    const res = toHttpErrorResponse(
      Object.assign(new Error("secret detail"), { status: 404 }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ message: "Internal error" });
  });
});

describe("fetchDomain", () => {
  it("a call that fails to arrive is HttpError 503 unavailable; a budget overrun stays itself", async () => {
    const down = {
      fetch: () => Promise.reject(new Error("Network connection lost.")),
    };
    await expect(
      fetchDomain(down, "https://account.local/x", { method: "GET" }),
    ).rejects.toMatchObject({ status: 503, type: "unavailable" });
    const overrun = Object.assign(new Error("over"), {
      name: "SubrequestBudgetExceeded",
    });
    const over = { fetch: () => Promise.reject(overrun) };
    await expect(
      fetchDomain(over, "https://account.local/x", { method: "GET" }),
    ).rejects.toBe(overrun);
  });

  it("formatAuthorization spreads to a bearer header, or to nothing", () => {
    expect(formatAuthorization("t")).toEqual({ Authorization: "Bearer t" });
    expect(formatAuthorization(undefined)).toEqual({});
  });
});
