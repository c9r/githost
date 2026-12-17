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

/** `PUT /claude-login/seed`: a person sets the claude.ai sign-in Remote Control runs on. Never answered back. */
async function setLogin(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly login: unknown },
): Promise<Claude.LoginSet> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/claude-login/seed",
    { json: body },
  );
  return response.json<Claude.LoginSet>();
}

/** `DELETE /claude-login/seed`: forget it; the start holding its lease ends. */
async function forgetLogin(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "DELETE", "/claude-login/seed", null);
}

/** `GET /claude-login`: whether the sign-in is kept here, who set it, and which agent holds its lease. Never the pair. */
async function loginHolding(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Claude.LoginHolding> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/claude-login",
    null,
  );
  return response.json<Claude.LoginHolding>();
}

/** `POST /claude-login`: the owner's sign-in, sealed, for the container the engine's claim names. */
async function askLogin(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Claude.LoginAsk,
): Promise<Claude.LoginGiven> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/claude-login",
    {
      json: body,
    },
  );
  return response.json<Claude.LoginGiven>();
}

/** `PUT /claude-login`: a refreshed pair, sealed, from the holder. */
async function putLogin(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Claude.LoginPut,
): Promise<Claude.LoginHeld> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/claude-login",
    {
      json: body,
    },
  );
  return response.json<Claude.LoginHeld>();
}

/** `POST /claude-login/lease`: the holder, still there. */
async function renewLogin(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Claude.LoginRenew,
): Promise<Claude.LoginHeld> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/claude-login/lease",
    { json: body },
  );
  return response.json<Claude.LoginHeld>();
}

/** `DELETE /claude-login/lease`: let it go. */
async function releaseLogin(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly boot: string },
): Promise<void> {
  await Client.callAccount(access, ref, "DELETE", "/claude-login/lease", {
    json: body,
  });
}

export {
  askLogin,
  forgetLogin,
  getKey,
  loginHolding,
  putKey,
  putLogin,
  releaseLogin,
  removeKey,
  renewLogin,
  setLogin,
  spend,
};
