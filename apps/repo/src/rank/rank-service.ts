// The ranked search tree (program notebooks/search-ranking.md, "Reads"), in repo's service scope.
// A node answers for a range of fact stores: up to FANOUT of them, one D1 batch each; past that, it
// splits the range among at most FANOUT children over this Worker's own entrypoint. Each node sums
// its answers' statistics and trims their candidates to K by local rank, so every invocation's
// subrequests, rows (FANOUT × K) and memory stay fixed whatever the number of stores; only depth,
// ⌈log₈ STORES⌉, grows. The root's ranking (@githost/directory/rank `rank`) is its caller's.

import { reads } from "@githost/directory/d1";
import {
  MAX_RESULTS,
  EMPTY,
  combine,
  leafSearch,
  termsOf,
  type RankAnswer,
  type RankNarrow,
  type RankQuery,
} from "@githost/directory/rank";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import type { DomainStub } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import { nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as RankClient from "./rank-client.ts";
import type { FactStores } from "../fact-stores.ts";
import { FANOUT, type SearchBody } from "./rank.ts";

/** The longest search a tree takes, as the merged reads' (reads-service.ts MAX_QUERY). */
const MAX_QUERY = 256;
/** The longest owner login a narrowing takes (directory-narrow.ts MAX_OWNER). */
const MAX_OWNER = 100;

/** What a node calls beyond env: this Worker's own entrypoint, for its children, and the stores. */
interface RankPorts {
  readonly self: DomainStub;
  readonly stores: FactStores;
}

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * The answer of stores [from, to) to `query`: each store's batch, or past FANOUT stores, the range
 * split among at most FANOUT children. A store or child that fails is left out and the answer
 * marked incomplete, so one store's trouble doesn't fail every search.
 */
async function searchStores(
  env: Env,
  ports: RankPorts,
  body: SearchBody,
): Promise<RankAnswer> {
  const { query, from, to } = body;
  // No terms, no matches: nothing to ask a store or a child.
  if (termsOf(query.q).length === 0) return EMPTY;
  const answers: Promise<RankAnswer>[] = [];
  if (to - from <= FANOUT)
    for (let i = from; i < to; i++)
      answers.push(
        (async () => leafSearch(reads(ports.stores.store(i)), query))(),
      );
  else {
    const per = Math.ceil((to - from) / FANOUT);
    for (let start = from; start < to; start += per) {
      const end = Math.min(start + per, to);
      answers.push(
        mintRepoSeal(env.SERVICE_KEYS, {
          sub: { kind: "service", purpose: "rank", anonymous: true },
          rid: crypto.randomUUID(),
        }).then((token) =>
          RankClient.search(
            { RepoService: ports.self, token },
            { query, from: start, to: end },
          ),
        ),
      );
    }
  }
  const settled = await Promise.allSettled(answers);
  const got: RankAnswer[] = [];
  let failed = false;
  for (const s of settled)
    if (s.status === "fulfilled") got.push(s.value);
    else {
      failed = true;
      console.error(
        "rank: stores [" + String(from) + ", " + String(to) + ")",
        s.reason,
      );
    }
  const answer = combine(query, got);
  return failed ? { ...answer, incomplete: true } : answer;
}

/** The whole tree's answer to `query`, from the root: every store. 400 contract for a query that isn't one. */
async function searchFacts(
  env: Env,
  ports: RankPorts,
  query: RankQuery,
): Promise<RankAnswer> {
  return searchStores(
    env,
    ports,
    searchBodyOf({ query, from: 0, to: ports.stores.count }, ports.stores),
  );
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);

function narrowOf(v: unknown): RankNarrow {
  if (!isObject(v)) return contract("narrow must be an object");
  const where = v["in"];
  if (!(where === undefined || where === "name" || where === "description"))
    contract("narrow.in must be name or description");
  const owner = v["owner"];
  if (!(
    owner === undefined ||
    (typeof owner === "string" && owner !== "" && owner.length <= MAX_OWNER)
  ))
    contract("narrow.owner must be a login");
  const pushed = v["pushed"];
  let range: RankNarrow["pushed"];
  if (pushed !== undefined) {
    if (!isObject(pushed)) return contract("narrow.pushed must be a range");
    const min = pushed["min"];
    const max = pushed["max"];
    if (!((min === null || isInt(min)) && (max === null || isInt(max))))
      return contract("narrow.pushed's sides must be integers or null");
    range = { min, max };
  }
  return {
    ...(where === "name" || where === "description" ? { in: where } : {}),
    ...(typeof owner === "string" ? { owner } : {}),
    ...(range === undefined ? {} : { pushed: range }),
  };
}

/** A `/rank/search` body; 400 contract for one that isn't. */
function searchBodyOf(v: unknown, stores: FactStores): SearchBody {
  if (!isObject(v) || !isObject(v["query"]))
    return contract("A search body has a query");
  const q = v["query"];
  const text = q["q"];
  if (typeof text !== "string" || text.length > MAX_QUERY)
    return contract("q must be at most " + String(MAX_QUERY) + " characters");
  try {
    termsOf(text);
  } catch (error) {
    if (error instanceof RangeError) return contract(error.message);
    throw error;
  }
  const k = q["k"];
  if (!isInt(k) || k < 1 || k > MAX_RESULTS)
    return contract("k must be 1 to " + String(MAX_RESULTS));
  const sort = q["sort"];
  if (sort !== "best" && sort !== "updated")
    return contract("sort must be best or updated");
  const from = v["from"];
  const to = v["to"];
  if (!isInt(from) || !isInt(to) || from < 0 || to > stores.count || from >= to)
    return contract("from and to must name stores, from < to");
  return {
    query: { q: text, narrow: narrowOf(q["narrow"]), k, sort },
    from,
    to,
  };
}

/** `/rank/*` in repo's service scope. */
async function routeRankService(
  routing: Routing<Env>,
  ports: RankPorts,
): Promise<Response> {
  const { env, request } = routing;
  const [segment] = nextPathSegment(routing.path);
  if (segment !== "search" || request.method !== "POST") return notFound();
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  requireService(await getAuthClaims(request, { keys, self: "repo" }), {
    iss: ["repo"],
    purpose: "rank",
  });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return contract("The body must be JSON");
  }
  return json(await searchStores(env, ports, searchBodyOf(body, ports.stores)));
}

export { routeRankService, searchFacts };
export type { RankPorts as Ports };
