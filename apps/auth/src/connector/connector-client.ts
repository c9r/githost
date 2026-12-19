// The connector aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import * as Client from "../client.ts";
import { segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Connector from "./connector.ts";

/** `POST /connector/codes`: a one-use code for a client the person approved. */
async function createConnectorCode(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Connector.CodeBody,
): Promise<Connector.Code> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/connector/codes",
    { json: body },
  );
  return response.json<Connector.Code>();
}

/** `POST /connector/token`: a code or refresh token (`access.token`) to an access token. */
async function exchangeConnectorToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Connector.TokenBody,
): Promise<Connector.Tokens> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/connector/token",
    { json: body },
  );
  return response.json<Connector.Tokens>();
}

/** `POST /connector/revoke`: a client gives back its access or refresh token (`access.token`). */
async function revokeConnectorToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Connector.RevokeBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/connector/revoke", {
    json: body,
  });
}

/** `GET /connector/grants`: the clients the person has authorized. */
async function listConnectorGrants(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Connector.Grants> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/connector/grants",
    null,
  );
  return response.json<Connector.Grants>();
}

/** `DELETE /connector/grants/:id`: revoke a grant and its tokens. */
async function revokeConnectorGrant(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/connector/grants/" + segment(id),
    null,
  );
}

export {
  createConnectorCode,
  exchangeConnectorToken,
  listConnectorGrants,
  revokeConnectorGrant,
  revokeConnectorToken,
};
