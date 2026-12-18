// The claude aspect's typed client (backend-client): one function per route in routes.ts, each one
// subrequest.
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Claude from "./claude.ts";

/** `PUT /claude-key`: give the account's agents a key, or replace the one there. */
async function putKey(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Claude.KeyBody,
): Promise<Claude.KeyAnswer> {
  const response = await Client.callAccount(access, ref, "PUT", "/claude-key", {
    json: body,
  });
  return response.json<Claude.KeyAnswer>();
}

/** `GET /claude-key`: whether there is one, who gave it and when. Never the key. */
async function getKey(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Claude.KeyAnswer> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/claude-key",
    null,
  );
  return response.json<Claude.KeyAnswer>();
}

/** `DELETE /claude-key`: forget it. */
async function removeKey(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "DELETE", "/claude-key", null);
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

export { getKey, loginStanding, putKey, removeKey, spend };
