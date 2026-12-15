// The Account Domain and the service scope against their contract fixtures, in workerd: each fixture whose route is ported
// runs in a fresh world (replay.ts) and answers its status, with the fields it names exactly as the
// fixture has them. A route joins PORTED with its aspect's body; a fixture that waits on another
// aspect says why in WAITING.
import { describe, expect, it } from "vitest";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { CREDENTIAL_FIXTURES } from "../fixtures/credential.ts";
import { RATELIMIT_FIXTURES } from "../fixtures/ratelimit.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { runInDurableObject } from "cloudflare:test";
import { makeWorld, matched, send, stubOf, type AnyFixture } from "./replay.ts";

/** The routes with bodies: the Account's, and the service scope's. */
const PORTED = new Set([
  "POST /",
  "GET /",
  "PATCH /",
  "GET /site-admin",
  "GET /whoami",
  "POST /rate/late",
  "GET /rate",
  "PUT /rate",
  "POST /verify",
  "POST /sessions",
  "POST /sessions/oidc",
  "DELETE /sessions/current",
  "GET /tokens",
  "POST /tokens",
  "DELETE /tokens/:tokenId",
  "POST /tokens/:tokenId/rotate",
  "POST /service/credentials/verify",
  "POST /agents",
  "GET /agents",
  "GET /agents/:name",
  "GET /tree",
  "GET /grant",
  "PUT /grant",
]);

/** A fixture waiting on another aspect's port, by name, with why. */
const WAITING: Readonly<Record<string, string>> = {
  "an agent asks who it is: its account, session and budget":
    "an agent's session and budget come with their aspects",
};

/** What a fixture's world has beyond the usual, by name. */
const SETUP: Readonly<Record<string, () => Promise<void>>> = {
  "an agent whose grant has expired is refused at verify, never sealed without one":
    async () => {
      await runInDurableObject(stubOf("agent"), (_instance, state) => {
        AgentsSql.upsertGrant(state.storage.sql, ACCOUNTS.agent, {
          version: 0,
          grant: {
            scopes: { contents: "read" },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: 1,
          },
        });
      });
    },
};

const FIXTURES: readonly AnyFixture[] = [
  ...Object.values(ACCOUNT_FIXTURES),
  ...Object.values(CREDENTIAL_FIXTURES),
  ...Object.values(RATELIMIT_FIXTURES),
  ...Object.values(AGENTS_FIXTURES),
];

describe("the Account Domain's fixtures", () => {
  for (const f of FIXTURES.filter(
    (f) =>
      PORTED.has(f.method + " " + f.route) && WAITING[f.name] === undefined,
  ))
    it(f.name, async () => {
      await makeWorld(f);
      await SETUP[f.name]?.();
      const { status, body } = await send(f);
      expect({ status, body: matched(body, f.match) }).toEqual({
        status: f.status,
        body: matched(f.answer, f.match),
      });
    });
});
