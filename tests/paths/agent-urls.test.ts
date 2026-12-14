// An agent's page has one address, whoever builds it: the gateway's agentPage (notifications, MCP,
// Agent-Session trailers in commits) and the web's agentPath (its links) must agree, for bare
// logins, owned agents' `owner/name`, and characters a URL can't carry as they are.
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentPage } from "../../apps/gateway/src/accounts/names.ts";
import { agentPath } from "../../apps/web/src/lib/format.ts";

const LOGINS = [
  "rhea",
  "builder-7",
  "acme/reviewer",
  "a.b/c_d",
  "x/y z",
  "q/a?b#c",
];

void test("the gateway's agentPage is the web's agentPath", () => {
  for (const login of LOGINS)
    assert.equal(agentPage(login), agentPath(login), login);
});

void test("an owned agent's page is /agents/<owner>/<name>, each segment encoded", () => {
  assert.equal(agentPage("acme/reviewer"), "/agents/acme/reviewer");
  assert.equal(agentPage("x/y z"), "/agents/x/y%20z");
  assert.equal(agentPage("q/a?b#c"), "/agents/q/a%3Fb%23c");
});
