// The caps aspect's routes (routes.ts: GET /caps, PUT /caps): the caps on what this account makes,
// read by itself, a site administrator or auth's own service; changed by a site administrator
// signed in (caps-ops.ts setCaps).

import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as CapsOps from "./caps-ops.ts";

/** GET /caps: every cap, its default, and the latest changes. */
async function getCaps(access: Account.ContextAccess): Promise<Response> {
  await CapsOps.requireReader(access);
  return AccountOps.json(CapsOps.view(access.context));
}

/** PUT /caps `{caps, reason?}`: answers as GET. */
async function putCaps(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const set = CapsOps.parseSet(await AccountOps.readJson(request));
  return AccountOps.json(await CapsOps.setCaps(access, set));
}

export { getCaps, putCaps };
