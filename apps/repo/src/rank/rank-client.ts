// The ranked search tree's typed client, for a node's children over ctx.exports. One function per
// route in rank-routes.ts.
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as Rank from "./rank.ts";

/** `POST /rank/search` (repo `rank`): a child node's combined answer for its stores. */
async function searchRank(
  access: Rank.Access,
  body: Rank.SearchBody,
): Promise<Rank.Answer> {
  const response = await fetchDomain(
    access.RepoService,
    "https://repo.local/rank/search",
    {
      method: "POST",
      headers: {
        ...formatAuthorization(access.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response.json<Rank.Answer>();
}

export { searchRank as search };
