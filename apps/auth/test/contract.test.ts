// The contract's own checks, before any body exists: every fixture names a route in the table, the
// table's bounds are fixed numbers, and the inbound validators accept exactly what their fixtures say.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Inbound from "../src/inbound/inbound.ts";
import * as Routes from "../src/routes.ts";
import { ACCOUNT_FIXTURES } from "./fixtures/account.ts";
import { CREDENTIAL_FIXTURES } from "./fixtures/credential.ts";
import { INBOUND_FIXTURES } from "./fixtures/inbound.ts";
import { RATELIMIT_FIXTURES } from "./fixtures/ratelimit.ts";

const ROUTE_FIXTURES = [
  ...ACCOUNT_FIXTURES,
  ...CREDENTIAL_FIXTURES,
  ...RATELIMIT_FIXTURES,
];

void describe("the route table", () => {
  void it("names each method and path once", () => {
    const keys = Routes.ACCOUNT_ROUTES.map((r) => r.method + " " + r.path);
    assert.equal(new Set(keys).size, keys.length);
  });

  void it("bounds every route and consumer by a small fixed number", () => {
    for (const r of Routes.ACCOUNT_ROUTES) {
      assert.ok(Number.isInteger(r.subrequests) && r.subrequests >= 0, r.path);
      assert.ok(r.accepts.length > 0, r.path);
    }
    assert.ok(Routes.maxSubrequests() <= 16);
  });
});

void describe("the fixtures", () => {
  void it("each call a route the table has, with a path its pattern matches", () => {
    for (const f of ROUTE_FIXTURES) {
      const route = Routes.ACCOUNT_ROUTES.find(
        (r) => r.method === f.method && r.path === f.route,
      );
      assert.ok(route !== undefined, f.name + ": " + f.method + " " + f.route);
      const pattern = new RegExp(
        "^" + f.route.replace(/:[a-zA-Z]+/g, "[^/]+") + "$",
      );
      assert.match(f.path, pattern, f.name);
    }
  });

  void it("have unique names", () => {
    const names = ROUTE_FIXTURES.map((f) => f.name);
    assert.equal(new Set(names).size, names.length);
  });
});

void describe("the inbound queues", () => {
  for (const f of INBOUND_FIXTURES)
    void it(f.name, () => {
      const accepted =
        f.queue === Inbound.WAKE_QUEUE
          ? Inbound.isWakeQueueMessage(f.message)
          : Inbound.isSessionMovedMessage(f.message);
      assert.equal(accepted, f.accepted);
    });
});
