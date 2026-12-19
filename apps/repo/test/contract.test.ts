// The contract's own checks, before any body exists: every fixture names a route its Domain's table
// has, with a path its pattern matches and a caller the route accepts; the tables' bounds are fixed
// numbers, and no invocation passes the production subrequest limit.

import { describe, expect, it } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import type { Accepts, Route } from "@githost/lib/route-table";
import { matchRoute } from "../src/route-guard.ts";
import * as Routes from "../src/routes.ts";
import type { Caller, Fixture } from "./fixtures/fixture.ts";
import { CI_FIXTURES } from "./fixtures/ci.ts";
import { CI_RUN_FIXTURES } from "./fixtures/ci-runs.ts";
import { PROTECTION_FIXTURES } from "./fixtures/protection.ts";
import { RELEASES_FIXTURES } from "./fixtures/releases.ts";
import { COMMITS_FIXTURES } from "./fixtures/commits.ts";
import { WATCHES_FIXTURES } from "./fixtures/watches.ts";
import { FORKS_FIXTURES, FORKS_SERVICE_FIXTURES } from "./fixtures/forks.ts";
import { OVERLAPS_FIXTURES } from "./fixtures/overlaps.ts";
import { COLLAB_FIXTURES } from "./fixtures/collab.ts";
import { INBOX_FIXTURES } from "./fixtures/inbox.ts";
import { READS_FIXTURES } from "./fixtures/reads.ts";
import { REPO_FIXTURES } from "./fixtures/repo.ts";
import { RUNNER_QUEUE_FIXTURES } from "./fixtures/runner-queue.ts";
import { TENANT_FIXTURES } from "./fixtures/tenant.ts";

/** Every Domain's fixtures, by the class they call. */
const OBJECT_FIXTURES: Readonly<
  Record<string, readonly Fixture<unknown, unknown>[]>
> = {
  RepoDomain: [
    ...Object.values(REPO_FIXTURES),
    ...Object.values(COLLAB_FIXTURES),
    ...Object.values(CI_FIXTURES),
    ...Object.values(CI_RUN_FIXTURES),
    ...Object.values(PROTECTION_FIXTURES),
    ...Object.values(COMMITS_FIXTURES),
    ...Object.values(RELEASES_FIXTURES),
    ...Object.values(WATCHES_FIXTURES),
    ...Object.values(OVERLAPS_FIXTURES),
    ...Object.values(FORKS_FIXTURES),
  ],
  TenantDomain: Object.values(TENANT_FIXTURES),
  InboxDomain: Object.values(INBOX_FIXTURES),
  RunnerQueueDomain: Object.values(RUNNER_QUEUE_FIXTURES),
};

/** The service scope's fixtures (no object). */
const SERVICE_FIXTURES: readonly Fixture<unknown, unknown>[] = [
  ...Object.values(READS_FIXTURES),
  ...Object.values(FORKS_SERVICE_FIXTURES),
];

function pattern(route: string): RegExp {
  return new RegExp(
    "^" +
      route
        .replace(/:[a-zA-Z]+\(\\d\+\)/g, "\\d+")
        .replace(/:[a-zA-Z]+/g, "[^/]+") +
      "(\\?.*)?$",
  );
}

function accepts(a: Accepts, c: Caller): boolean {
  if (a.kind === "anonymous") return c.kind === "anonymous";
  if (a.kind === "principal") return c.kind === "seal";
  if (a.kind === "runner") return c.kind === "runner";
  if (a.kind === "service")
    return (
      c.kind === "service" && a.iss.includes(c.iss) && a.purpose === c.purpose
    );
  return false;
}

describe("the route tables", () => {
  for (const [cls, table] of Object.entries(Routes.OBJECT_ROUTES)) {
    it(cls + " names each method and path once", () => {
      const keys = table.map((r) => r.method + " " + r.path);
      expect(new Set(keys).size).toBe(keys.length);
    });

    it(
      cls +
        " bounds every route by a small fixed number, and says who it accepts",
      () => {
        for (const r of table) {
          expect(
            Number.isInteger(r.subrequests) && r.subrequests >= 0,
            r.path,
          ).toBe(true);
          expect(r.accepts.length, r.path).toBeGreaterThan(0);
        }
      },
    );
  }

  it("the service scope names each method and path once, each bounded", () => {
    const keys = Routes.SERVICE_ROUTES.map((r) => r.method + " " + r.path);
    expect(new Set(keys).size).toBe(keys.length);
    for (const r of Routes.SERVICE_ROUTES) {
      expect(
        Number.isInteger(r.subrequests) && r.subrequests >= 0,
        r.path,
      ).toBe(true);
      expect(r.accepts.length, r.path).toBeGreaterThan(0);
    }
  });

  it("keeps every invocation within the production subrequest limit", () => {
    expect(Routes.maxSubrequests()).toBeLessThanOrEqual(
      Routes.SUBREQUEST_CEILING,
    );
  });
});

function checkFixture(
  f: Fixture<unknown, unknown>,
  table: readonly Route[],
  cls: string | null,
): void {
  expect(f.object?.class ?? null).toBe(cls);
  const route = table.find((r) => r.method === f.method && r.path === f.route);
  expect(route, f.method + " " + f.route).toBeDefined();
  expect(f.path).toMatch(pattern(f.route));
  // The Domain's own matcher picks this row for this path: no literal falls into a parameter.
  if (cls !== null)
    expect(
      matchRoute(table, f.method, f.path.split("?")[0] ?? "").route.path,
      f.method + " " + f.path,
    ).toBe(f.route);
  expect(
    route?.accepts.some((a) => accepts(a, f.caller)),
    "the route accepts this caller",
  ).toBe(true);
  for (const field of f.match) {
    expect(f.answer, field).toHaveProperty(field);
  }
}

describe("the fixtures", () => {
  for (const [cls, fixtures] of Object.entries(OBJECT_FIXTURES)) {
    const table: readonly Route[] = Routes.OBJECT_ROUTES[cls] ?? [];
    for (const f of fixtures) {
      it(cls + ": " + f.name, () => checkFixture(f, table, cls));
    }
  }
  for (const f of SERVICE_FIXTURES) {
    it("service scope: " + f.name, () =>
      checkFixture(f, Routes.SERVICE_ROUTES, null),
    );
  }
});

describe("digit-only parameters", () => {
  const table: readonly Route[] = Routes.OBJECT_ROUTES["RepoDomain"] ?? [];
  const status = (method: string, path: string): number => {
    try {
      matchRoute(table, method, path);
      return 200;
    } catch (e) {
      return e instanceof HttpError ? e.status : 500;
    }
  };

  it("keep a literal out of :number whatever the method", () => {
    expect(status("PATCH", "/issues/versions")).toBe(405);
    expect(status("GET", "/issues/reactions")).toBe(404);
    expect(status("GET", "/issues/comments")).toBe(200);
    expect(status("GET", "/issues/abc")).toBe(404);
    expect(matchRoute(table, "PATCH", "/issues/12").params).toEqual({
      number: "12",
    });
  });
});
