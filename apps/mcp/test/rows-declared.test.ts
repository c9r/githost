// Every Durable Object route and queued message type here declares its rows, or is on the list of those that
// don't yet (rows-undeclared.json), which only shrinks (lib's rows-declared.ts).
import { undeclaredProblems } from "@githost/lib/rows-declared";
import { expect, it } from "vitest";
import { SESSION_ROUTES } from "../src/routes.ts";
import listed from "./rows-undeclared.json";

it("each route declares its rows, or is listed", () => {
  const classes = { SessionDomain: { routes: SESSION_ROUTES } };
  expect(undeclaredProblems(classes, listed)).toEqual([]);
});
