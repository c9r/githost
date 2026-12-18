// The listing aspect's ops (MECHANISMS.md §1, "Reading agents as a team"). GET /agents/listing:
// a page of the owner's agents' rows in tree order (or a subtree), or newest change first (or only
// those ready for their owner), for whoever reads the Tenant's people (an org's members too, as
// /feed/agents). Each row's status is answered only to a reader of that agent's statuses (the agent,
// its chain, the Tenant's owners); for anyone else it's withheld and says so. No calls.
import { HttpError } from "@githost/lib/http-error";
import * as StatusOps from "../status/status-ops.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import * as Listing from "./listing.ts";
import * as ListingSql from "./listing-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** GET /agents/listing's question from its query, or a 422 for one no index serves. */
function queryOf(params: URLSearchParams): Listing.Query {
  const sort = params.get("sort");
  if (sort !== "tree" && sort !== "changed")
    throw invalid("sort: tree or changed");
  const belowText = params.get("below");
  const below =
    belowText === null
      ? null
      : /^[0-9]+$/.test(belowText)
        ? Number(belowText)
        : belowText;
  const readyText = params.get("ready");
  if (readyText !== null && readyText !== "1")
    throw invalid("ready: 1");
  const ready = readyText === "1";
  if (below !== null && sort !== "tree")
    throw invalid("below: in tree order only");
  if (ready && sort !== "changed") throw invalid("ready: in changed order only");
  const limitText = params.get("limit");
  const limit = limitText === null ? 30 : Number(limitText);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > Listing.MAX_PAGE)
    throw invalid("limit: 1 to " + String(Listing.MAX_PAGE));
  return { sort, below, ready, after: params.get("after"), limit };
}

/** Whether the caller reads `agentId`'s statuses: a refusal is false, never the page's failure. */
function readsStatus(access: Tenant.ContextAccess, agentId: number): boolean {
  try {
    StatusOps.requireAgent(access, agentId);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return false;
    throw error;
  }
}

/** GET /agents/listing: a page of rows, one index range of at most `limit` + 1. */
function list(access: Tenant.ContextAccess, q: Listing.Query): Listing.Page {
  TenantAuth.requireInside(access);
  const { sql } = access.context;
  const root =
    q.below === null
      ? null
      : typeof q.below === "number"
        ? ListingSql.select(sql, q.below)
        : ListingSql.selectByLogin(sql, q.below);
  if (root === undefined) return { agents: [], next: null };
  const rows = ListingSql.page(sql, {
    sort: q.sort,
    below: root === null ? null : root.path,
    ready: q.ready,
    after: q.after,
    limit: q.limit,
  });
  const shown = rows.slice(0, q.limit);
  const last = shown.at(-1);
  return {
    agents: shown.map((row) => {
      const reads = readsStatus(access, row.accountId);
      return {
        ...row,
        status: reads ? row.status : null,
        statusWithheld: !reads,
      };
    }),
    next:
      rows.length > q.limit && last !== undefined
        ? q.sort === "tree"
          ? last.path
          : String(last.changedAt) + "." + String(last.accountId)
        : null,
  };
}

export { list, queryOf };
