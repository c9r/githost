// Errors matched by name (src/crossed.ts): thrown here, or as they arrive from a Durable Object's
// stub, where Workers RPC keeps name, message and own fields but not the class.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isNamed, statusOf } from "../src/crossed";
import { SubrequestBudgetExceeded } from "../src/budget";
import { BodyTooLarge } from "../src/limits";
import { StoreError } from "../src/issues/store";
import { Repo } from "../src/repo";

/** What a caller holds for `e` thrown behind a stub: a new Error, its name, message and own fields. */
const crossed = (e: Error): Error =>
  Object.assign(new Error(e.message), Object.fromEntries(Object.entries(e)), {
    name: e.name,
  });

describe("errors matched by name", () => {
  const thrown = [
    new BodyTooLarge("engine response for /x", 10),
    new SubrequestBudgetExceeded(51, 50, "R2.get"),
    new StoreError(404, "issue not found"),
  ];

  it("names each class its matchers look for", () => {
    expect(thrown.map((e) => e.name)).toEqual([
      "BodyTooLarge",
      "SubrequestBudgetExceeded",
      "StoreError",
    ]);
  });

  it("matches one thrown here and one that crossed a stub alike", () => {
    for (const e of thrown) {
      const far = crossed(e);
      expect(far instanceof e.constructor).toBe(false);
      expect(isNamed(e, e.name)).toBe(true);
      expect(isNamed(far, e.name)).toBe(true);
      expect(isNamed(far, "SomethingElse")).toBe(false);
    }
  });

  it("reads a refusal's status across the stub, and only an HTTP error status", () => {
    expect(statusOf(crossed(new StoreError(422, "no")))).toBe(422);
    expect(statusOf(new StoreError(500, "one lookup per act"))).toBe(500);
    expect(statusOf(new StoreError(200, "fine"))).toBeUndefined();
    expect(
      statusOf(Object.assign(new Error("x"), { status: "404" })),
    ).toBeUndefined();
    expect(
      statusOf(Object.assign(new Error("x"), { status: 404.5 })),
    ).toBeUndefined();
    expect(statusOf(new Error("x"))).toBeUndefined();
  });

  it("matches nothing that isn't an error-shaped object", () => {
    for (const v of [
      undefined,
      null,
      "StoreError",
      404,
      { name: "StoreError" },
    ])
      expect(isNamed(v, "StoreError")).toBe(false);
  });
});

describe("an error thrown in a Durable Object, through its stub", () => {
  // Pins enhanced error serialization at this compatibility date rather than assuming it: a
  // refusal a Repo method throws outside tx() reaches the client with its own status, not a 500.
  it("answers a StoreError a Repo method forgot to catch with its status and message", async () => {
    const made = await SELF.fetch("http://h/acceptance/repos", {
      method: "POST",
      headers: {
        authorization: "Bearer test-admin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "crossed", writers: [], readers: [] }),
    });
    expect(made.status).toBe(201);
    const ci = Object.getOwnPropertyDescriptor(Repo.prototype, "ci");
    // The DO runs in this isolate, so its class is this one: its CI method throws, uncaught.
    Object.defineProperty(Repo.prototype, "ci", {
      configurable: true,
      writable: true,
      value: () => Promise.reject(new StoreError(422, "refused outside tx")),
    });
    try {
      const res = await SELF.fetch(
        "http://h/api/v3/repos/acceptance/crossed/actions/permissions/artifact-and-log-retention",
        { headers: { authorization: "Bearer test-admin" } },
      );
      const body: unknown = await res.json();
      expect(res.status).toBe(422);
      expect(body).toMatchObject({ message: "refused outside tx" });
    } finally {
      if (ci !== undefined) Object.defineProperty(Repo.prototype, "ci", ci);
    }
  });
});
