// Every Durable Object route and queued message type here declares its rows, or is on the list of those that
// don't yet (rows-undeclared.json), which only shrinks (lib's rows-declared.ts).
import { type RowsClass, undeclaredProblems } from "@githost/lib/rows-declared";
import { expect, it } from "vitest";
import * as InboxActor from "../src/inbox/inbox-actor.ts";
import * as RepoMessages from "../src/repo/repo-messages.ts";
import { OBJECT_ROUTES } from "../src/routes.ts";
import * as RunnerQueueDomain from "../src/runner-queue/runner-queue-domain.ts";
import * as TenantMessages from "../src/tenant/tenant-messages.ts";
import listed from "./rows-undeclared.json" with { type: "json" };

/** The classes with a queue. */
const POLICIES: Readonly<Record<string, RowsClass["policies"]>> = {
  RepoDomain: RepoMessages.policies,
  TenantDomain: TenantMessages.policies,
  InboxDomain: InboxActor.policies,
  RunnerQueueDomain: RunnerQueueDomain.POLICIES,
};

it("each route and message type declares its rows, or is listed", () => {
  const classes = Object.fromEntries(
    Object.entries(OBJECT_ROUTES).map(([cls, routes]) => [
      cls,
      { routes, policies: POLICIES[cls] },
    ]),
  );
  expect(undeclaredProblems(classes, listed)).toEqual([]);
});
