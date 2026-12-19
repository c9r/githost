// Every route the Repo Domain's table declares reaches a router: its first path segment is an
// aspect's (ASPECT_ROUTES) or one the Domain answers itself. A route declared, tested at its ops and
// never dispatched answers 404 in production: POST /mentions/heard did, so no agent's hearing a
// mention was ever kept (program#379).
import { describe, expect, it } from "vitest";
import { ASPECT_ROUTES } from "../src/repo/repo-domain.ts";
import { OBJECT_ROUTES } from "../src/routes.ts";

/** The segments RepoDomain.route answers before it looks for an aspect (repo-domain.ts). */
const OWN = new Set([
  "",
  "version",
  "restore",
  "purge",
  "pitr",
  "roles",
  "facts",
  "agent-work",
  "hand-back",
  "transfer",
  "events",
  "log",
  "refs",
]);

describe("the Repo Domain's dispatch", () => {
  it("reaches a router for every route its table declares", () => {
    const unreached = (OBJECT_ROUTES["RepoDomain"] ?? [])
      .map((r) => r.path.split("/")[1] ?? "")
      .filter((s) => !OWN.has(s) && !Object.hasOwn(ASPECT_ROUTES, s));
    expect([...new Set(unreached)]).toEqual([]);
  });
});
