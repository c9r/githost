// The codespaces aspect's typed client (backend-client): one function per route, each one subrequest.
import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as CodespacesOps from "./codespaces-ops.ts";

/** `POST /codespaces/claim`: may the caller read or change this account's secrets, and the claim to. */
async function claim(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: CodespacesOps.ClaimBody,
): Promise<CodespacesOps.ClaimAnswer> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/codespaces/claim",
    { json: body },
  );
  return response.json<CodespacesOps.ClaimAnswer>();
}

export { claim };
