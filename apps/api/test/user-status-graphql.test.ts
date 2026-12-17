// GitHub's user status over GraphQL (graphql-user-status.ts), against the fakes: `User.status` reads
// the account's home Tenant's GET /user-status, and the repository's copy for a caller who doesn't
// answer for it; changeUserStatus says one through PUT /user-status, or clears it. Each held within
// its plan. What the Tenant answers is its own, tested in repo (tenant-domain.test.ts).
import { describe, expect, it } from "vitest";
import type * as TenantClient from "@githost/repo/tenant";
import { PLAN_HEADER } from "../src/graphql/graphql-ops.ts";
import { GRAPHQL_SUBREQUESTS } from "../src/routes.ts";
import { fakeWorld, type Answer, type FakeWorld, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const SCOUT = 2 ** 40 + 1025;
const AT = Date.UTC(2026, 11, 17, 12);

const status = (
  text: string,
  issue: TenantClient.Status.Issue | null,
): TenantClient.Status.Val => ({
  id: 9,
  at: AT,
  agentId: SCOUT,
  session: null,
  text,
  issue,
  removed: null,
  sessionNow: null,
  agentNow: null,
});

const PIN_7 = { repoId: 501, repo: "acceptance/pin", number: 7 };

/**
 * mona/scout's home (mona's Tenant): what it's on, about acceptance/pin#7, with a truck. `answers`
 * says whether the caller answers for it; `said` whether the repository holds its copy for them.
 */
function worldOf(answers: boolean, said: boolean): FakeWorld {
  const user: TenantClient.Status.UserVal = {
    status: status("Moving the carriers for acceptance/pin#7", PIN_7),
    emoji: ":truck:",
    expiresAt: null,
    limited: true,
  };
  return fakeWorld({
    tenant: (s: Sent): Answer | undefined => {
      if (s.path.startsWith("/user-status")) {
        if (s.method === "GET")
          return {
            status: 200,
            body: { now: user, answers } satisfies TenantClient.Status.UserNow,
          };
        if (s.method === "DELETE") return { status: 204, body: null };
        const body = s.body as TenantClient.Status.UserDef;
        return {
          status: 200,
          body: {
            status: status(body.text, body.issue),
            emoji: body.emoji,
            expiresAt: body.expiresAt,
            limited: body.limited,
          } satisfies TenantClient.Status.UserVal,
        };
      }
      return undefined;
    },
    repo: (s: Sent): Answer | undefined => {
      if (s.path.startsWith("/statuses/101/9"))
        return said
          ? {
              status: 200,
              body: {
                homeId: 101,
                statusId: 9,
                agentId: SCOUT,
                at: AT,
                text: "Moving the carriers for acceptance/pin#7",
                issue: { number: 7 },
                removed: null,
              },
            }
          : { status: 404, body: { message: "Not Found" } };
      return undefined;
    },
  });
}

async function gql(
  w: FakeWorld,
  query: string,
  who: "admin" | "agent" | "person" = "admin",
) {
  const before = w.subrequests();
  const r = await call(w, "POST", "/api/graphql", {
    auth: "Bearer " + w.accounts[who].token,
    body: { query, variables: {} },
  });
  const measured = w.subrequests() - before;
  const planned = Number(r.headers.get(PLAN_HEADER) ?? "NaN");
  expect(measured).toBeLessThanOrEqual(planned);
  expect(planned).toBeLessThanOrEqual(GRAPHQL_SUBREQUESTS);
  return { body: r.body as { data?: unknown; errors?: unknown[] }, w };
}

const READ =
  '{ user(login: "mona/scout") { login status { message emoji emojiHTML expiresAt indicatesLimitedAvailability createdAt user { login } } } }';

describe("GitHub's user status over GraphQL", () => {
  it("answers an agent's newest status as its user status to whoever answers for it", async () => {
    const w = worldOf(true, false);
    const { body } = await gql(w, READ);
    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual({
      user: {
        login: "mona/scout",
        status: {
          message: "Moving the carriers for acceptance/pin#7",
          emoji: ":truck:",
          emojiHTML: "<div>:truck:</div>",
          expiresAt: null,
          indicatesLimitedAvailability: true,
          createdAt: new Date(AT).toISOString(),
          user: { login: "mona/scout" },
        },
      },
    });
    const asked = w.sent.filter((s) => s.path.startsWith("/user-status"));
    expect(asked.map((s) => s.path)).toEqual([
      "/user-status?accountId=" + String(SCOUT),
    ]);
    // It answers for it: the repository's copy isn't asked.
    expect(w.sent.some((s) => s.path.startsWith("/statuses/"))).toBe(false);
  });

  it("shows anyone else one that names an issue only where they read it", async () => {
    const reads = await gql(worldOf(false, true), READ, "person");
    expect(reads.body.data).toMatchObject({
      user: { status: { message: "Moving the carriers for acceptance/pin#7" } },
    });
    const not = await gql(worldOf(false, false), READ, "person");
    expect(not.body.errors).toBeUndefined();
    expect(not.body.data).toEqual({
      user: { login: "mona/scout", status: null },
    });
  });

  it("says a status with changeUserStatus, its issue found as the caller reads it, and clears one", async () => {
    const w = worldOf(true, true);
    const { body } = await gql(
      w,
      'mutation { changeUserStatus(input: {message: "Reviewing the gateway", emoji: ":eyes:", limitedAvailability: true, clientMutationId: "m1"}) { clientMutationId status { message emoji indicatesLimitedAvailability } } }',
      "agent",
    );
    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual({
      changeUserStatus: {
        clientMutationId: "m1",
        status: {
          message: "Reviewing the gateway",
          emoji: ":eyes:",
          indicatesLimitedAvailability: true,
        },
      },
    });
    const put = w.sent.filter(
      (s) => s.method === "PUT" && s.path === "/user-status",
    );
    expect(put.map((s) => s.body)).toEqual([
      {
        text: "Reviewing the gateway",
        issue: null,
        emoji: ":eyes:",
        expiresAt: null,
        limited: true,
      },
    ]);

    const cleared = await gql(
      w,
      "mutation { changeUserStatus(input: {}) { status { message } } }",
      "agent",
    );
    expect(cleared.body.data).toEqual({ changeUserStatus: { status: null } });
    expect(
      w.sent.filter((s) => s.method === "DELETE" && s.path === "/user-status"),
    ).toHaveLength(1);
  });

  it("refuses an organization's status, and a time already past", async () => {
    const w = worldOf(true, true);
    for (const input of [
      'message: "x", organizationId: "O_1"',
      'message: "x", expiresAt: "2001-01-01T00:00:00Z"',
    ]) {
      const { body } = await gql(
        w,
        "mutation { changeUserStatus(input: {" +
          input +
          "}) { status { message } } }",
        "agent",
      );
      expect(body.errors).toMatchObject([{ type: "UNPROCESSABLE" }]);
    }
    expect(w.sent.some((s) => s.path.startsWith("/user-status"))).toBe(false);
  });
});
