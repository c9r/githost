// Scoped agents, phase 2: every Account DO is reached through env.ts, and the sites that reach one
// from a name alone are counted. Until the flip, accountStub(key) and accountStubByLogin(login) name
// the same DO. The flip changes only env.ts, so a call that goes around it would keep addressing by
// login and miss the account's storage. A by-login site the count doesn't know about is one the
// flip would leave behind.
import { describe, expect, it } from "vitest";

const sources = import.meta.glob<string>("../src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

/**
 * The sites that still start from a name, by file: a URL's login, a grant's or a queue message's.
 * Piece 2 gives the URL sites their ids from reads they already make (or one more D1 read, recorded
 * in tests/api/budget.ts), piece 3 the queue messages', and piece 4's tokens carry the id that
 * authentication starts from. Lower a count when a site goes; never raise one without a reason here.
 */
const BY_LOGIN: Record<string, number> = {
  "accounts/account.ts": 2, // an agent's creator by login (agentMade); an org's orphaned members
  "accounts/create.ts": 3,
  "accounts/grants.ts": 1,
  "accounts/orgs.ts": 4,
  "accounts/retire.ts": 2,
  "api.ts": 10, // /api/principals/:name, the administrator's
  "api/agents.ts": 10,
  "api/orgs.ts": 2,
  "api/plan.ts": 3,
  "api/tokens.ts": 2,
  "api/v3-accounts.ts": 2,
  "api/v3-invitations.ts": 15,
  "api/v3-repos.ts": 1,
  "api/v3.ts": 1,
  "auth/authorize.ts": 3, // the token's tail is the login until piece 4
  "billing/billing-service.ts": 3,
  "ci/runner.ts": 1,
  "events/messages.ts": 1,
  "forks/routes.ts": 1,
  "git.ts": 2,
  "oauth/oauth.ts": 1,
  "plans/plans-ci.ts": 2,
  "pulls/protection.ts": 1,
  "repo.ts": 5,
  "runners/budget-routes.ts": 3, // /users/:agent/budget's agent, and an org owner's view (V9)
  "runners/reach-routes.ts": 1, // /users/:agent/reach's agent
  "runners/runner-api.ts": 3,
  "runners/runner-queue.ts": 1,
  "runners/sessions-routes.ts": 9,
  "runners/wake-consumer.ts": 4, // + the agent's own account for its role in the wake's repo (c50a0f034)
  "signin/flow.ts": 1,
  "tenant.ts": 4, // + a team mention's org, for its member events' seq
};

const code = (text: string) =>
  text
    .split("\n")
    .map((line, i) => [line, i] as const)
    .filter(([line]) => !line.trimStart().startsWith("//"));

describe("account keys", () => {
  it("reads every gateway source", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100);
  });

  it("no source reaches an Account DO except through env.ts", () => {
    const direct = /\bACCOUNT\.(get|idFromName|idFromString|newUniqueId)\(/;
    const hits = Object.entries(sources).flatMap(([path, text]) =>
      path === "../src/env.ts"
        ? []
        : code(text)
            .filter(([line]) => direct.test(line))
            .map(([line, i]) => `${path}:${i + 1}: ${line.trim()}`),
    );
    expect(hits).toEqual([]);
  });

  it("the sites that start from a name are the ones counted", () => {
    const counts: Record<string, number> = {};
    for (const [path, text] of Object.entries(sources)) {
      if (path === "../src/env.ts") continue;
      const n = code(text).filter(([line]) =>
        /\baccountStubByLogin\(/.test(line),
      ).length;
      if (n > 0) counts[path.replace("../src/", "")] = n;
    }
    expect(counts).toEqual(BY_LOGIN);
  });
});
