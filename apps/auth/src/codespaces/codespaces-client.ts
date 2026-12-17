// The codespaces aspect's typed client (backend-client): one function per route, each one subrequest.
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Codespaces from "./codespaces.ts";

/** `POST /codespaces/claim`: may the caller read or change this account's secrets, and the claim to. */
async function claim(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Codespaces.ClaimBody,
): Promise<Codespaces.ClaimAnswer> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/codespaces/claim",
    { json: body },
  );
  return response.json<Codespaces.ClaimAnswer>();
}

export { claim };
