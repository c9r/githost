// The contract's own checks, before any body exists: every fixture names a route in the table, the
// table's bounds are fixed numbers, and the inbound validators accept exactly what their fixtures say.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Inbound from "@githost/lib/inbound";
import * as Routes from "../src/routes.ts";
import { ACCOUNT_FIXTURES } from "./fixtures/account.ts";
import { AGENTS_FIXTURES } from "./fixtures/agents.ts";
import { CLAUDE_FIXTURES } from "./fixtures/claude.ts";
import { CODESPACES_FIXTURES } from "./fixtures/codespaces.ts";
import { CREDENTIAL_FIXTURES } from "./fixtures/credential.ts";
import { INBOUND_FIXTURES } from "./fixtures/inbound.ts";
import { RATELIMIT_FIXTURES } from "./fixtures/ratelimit.ts";
import { CAPS_FIXTURES } from "./fixtures/caps.ts";
import { RUNNER_FIXTURES } from "./fixtures/runner.ts";
import { SERVICE_FIXTURES } from "./fixtures/service.ts";
import { SESSION_FIXTURES } from "./fixtures/session.ts";

const ROUTE_FIXTURES = [
  ...Object.values(ACCOUNT_FIXTURES),
  ...Object.values(CREDENTIAL_FIXTURES),
  ...Object.values(CLAUDE_FIXTURES),
  ...Object.values(CODESPACES_FIXTURES),
  ...Object.values(RATELIMIT_FIXTURES),
  ...Object.values(CAPS_FIXTURES),
  ...Object.values(SERVICE_FIXTURES),
  ...Object.values(AGENTS_FIXTURES),
  ...Object.values(RUNNER_FIXTURES),
  ...Object.values(SESSION_FIXTURES),
];

/** The service scope's paths: the typed routes and the public ones share the Worker's path space. */
const WORKER_ROUTES = [...Routes.SERVICE_ROUTES, ...Routes.PUBLIC_ROUTES];

void describe("the route table", () => {
  void it("names each method and path once, in the object and in the Worker", () => {
    for (const table of [Routes.ACCOUNT_ROUTES, WORKER_ROUTES]) {
      const keys = table.map((r) => r.method + " " + r.path);
      assert.equal(new Set(keys).size, keys.length);
    }
  });

  void it("counts the home Tenant's delivery in every route that narrows an agent", () => {
    for (const n of Routes.NARROWING) {
      const route = Routes.ACCOUNT_ROUTES.find(
        (r) => r.method === n.method && r.path === n.path,
      );
      assert.ok(route !== undefined, n.method + " " + n.path);
      assert.ok(route.subrequests >= 1, n.method + " " + n.path);
    }
  });

  void it("bounds every route and consumer by a small fixed number", () => {
    for (const r of Routes.PUBLIC_ROUTES)
      assert.ok(Number.isInteger(r.subrequests) && r.subrequests >= 0, r.path);
    for (const r of [...Routes.ACCOUNT_ROUTES, ...Routes.SERVICE_ROUTES]) {
      assert.ok(Number.isInteger(r.subrequests) && r.subrequests >= 0, r.path);
      assert.ok(r.accepts.length > 0, r.path);
    }
    assert.ok(Routes.maxSubrequests() <= 16);
  });
});

void describe("the fixtures", () => {
  void it("each call a route the table has, with a path its pattern matches", () => {
    for (const f of ROUTE_FIXTURES) {
      const table =
        f.account === null ? Routes.SERVICE_ROUTES : Routes.ACCOUNT_ROUTES;
      const route = table.find(
        (r) => r.method === f.method && r.path === f.route,
      );
      assert.ok(route !== undefined, f.name + ": " + f.method + " " + f.route);
      const pattern = new RegExp(
        "^" + f.route.replace(/:[a-zA-Z]+/g, "[^/]+") + "$",
      );
      assert.match(f.path.split("?")[0] ?? "", pattern, f.name);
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
