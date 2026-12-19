// The page aspect's typed client (backend-client): one function, one subrequest.
import type * as Account from "../account/account.ts";
import * as Client from "../client.ts";
import { query } from "../client.ts";
import type * as Page from "./page.ts";

/** `GET /page`: what an agent's page reads of its Account, each part answered or refused by itself. */
async function getPage(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: Page.Query,
): Promise<Page.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/page" +
      query({
        sessions: q.sessions,
        ledger: q.ledger,
        tokens: q.tokens ? 1 : null,
      }),
    null,
  );
  return response.json<Page.View>();
}

export { getPage };
