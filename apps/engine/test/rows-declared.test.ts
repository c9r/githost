// Every Durable Object route and queued message type here declares its rows, or is on the list of those that
// don't yet (rows-undeclared.json), which only shrinks (lib's rows-declared.ts).
import { undeclaredProblems } from "@githost/lib/rows-declared";
import { deepStrictEqual } from "node:assert/strict";
import { it } from "node:test";
import { DOMAIN_ROUTES, JOB_ROUTES } from "../src/routes.ts";
import listed from "./rows-undeclared.json" with { type: "json" };

void it("each route declares its rows, or is listed", () => {
  const classes = {
    EngineDomain: { routes: DOMAIN_ROUTES },
    JobDomain: { routes: JOB_ROUTES },
  };
  deepStrictEqual(undeclaredProblems(classes, listed), []);
});
