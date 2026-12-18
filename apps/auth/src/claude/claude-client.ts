// The claude aspect's typed client (backend-client): one function per route in routes.ts, each one
// subrequest.
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Claude from "./claude.ts";

/** `GET /claude`: whether agents run in containers here and, with `agentId`, whether that one could now. */
async function here(
  access: Client.AccountAccess,
  ref: Account.Ref,
  agentId: number | null = null,
): Promise<Claude.Here> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    agentId === null ? "/claude" : "/claude?agent=" + String(agentId),
    null,
  );
  return response.json<Claude.Here>();
}

/** `POST /claude/spend`: may the agent the engine's claim (`access.token`) names call Claude. */
async function spend(
  access: Client.AccountAccess,
  ref: Account.Ref,
  call: Claude.Call | null = null,
): Promise<Claude.Spend> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/claude/spend",
    call === null ? null : { json: call },
  );
  return response.json<Claude.Spend>();
}

/** `POST /claude-login/standing`: may the container's agent hold its person's login now. */
async function loginStanding(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Claude.LoginStanding> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/claude-login/standing",
    null,
  );
  return response.json<Claude.LoginStanding>();
}

export { here, loginStanding, spend };
