// Every Durable Object route and queued message type here declares its rows, or is on the list of those that
// don't yet (rows-undeclared.json), which only shrinks (lib's rows-declared.ts).
import { undeclaredProblems } from "@githost/lib/rows-declared";
import { expect, it } from "vitest";
import * as AccountActor from "../../src/account/account-actor.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import listed from "../rows-undeclared.json";

it("each route and message type declares its rows, or is listed", () => {
  const classes = {
    AccountDomain: { routes: ACCOUNT_ROUTES, policies: AccountActor.policies },
  };
  expect(undeclaredProblems(classes, listed)).toEqual([]);
});
