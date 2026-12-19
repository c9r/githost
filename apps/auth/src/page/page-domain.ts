// The page aspect's route (backend-routing), at an agent's own object.
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import * as PageOps from "./page-ops.ts";

/** GET /page?sessions=&ledger=&tokens=1. */
async function getPage(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    await PageOps.read(
      access,
      PageOps.parseQuery(url.searchParams),
      Date.now(),
    ),
  );
}

export { getPage };
