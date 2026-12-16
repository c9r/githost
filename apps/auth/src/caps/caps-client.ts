// The caps aspect's typed client (backend-client). One function per route in routes.ts, each one
// subrequest. The caller passes the credential the route accepts as `access.token`.

import * as Client from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Caps from "./caps.ts";

/** `GET /caps`: every cap, its default, and the latest changes. */
async function getCaps(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Caps.View> {
  const response = await Client.callAccount(access, ref, "GET", "/caps", null);
  return response.json<Caps.View>();
}

/** `PUT /caps`: change caps, as a site administrator signed in; answers as GET. */
async function setCaps(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Caps.Set,
): Promise<Caps.View> {
  const response = await Client.callAccount(access, ref, "PUT", "/caps", {
    json: body,
  });
  return response.json<Caps.View>();
}

export { getCaps, setCaps };
