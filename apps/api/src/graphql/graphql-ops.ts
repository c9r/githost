// POST /api/graphql: the GraphQL gh sends, in GitHub's schema names and shapes (main's
// apps/gateway/src/api/graphql, on the system's Domains). In order, with no call before step 4:
// 1. parse and validate against the static schema (graphql-schema.ts);
// 2. plan (graphql-plan.ts): pagination, nodes, depth, the repositories asked, and the worst-case
//    calls, from the query and its variables alone;
// 3. refuse an over-budget plan, or a request without a credential, in GitHub's shape;
// 4. authenticate once and charge the plan's points to the graphql bucket (callerOf, CALLER_CALLS),
//    then open the repositories asked (graphql-data.ts: one directory batch, one GET / each);
// 5. execute: resolvers (graphql-resolvers.ts) reach data only through GraphqlData, each read one
//    Domain call on the caller's seal, so every Domain decides access as REST's do.
// Subrequests: at most the plan's, and the plan's at most MAX_PLAN (routes.ts GRAPHQL_ROUTE).
import { jobRefused } from "@githost/rest/names";
import {
  GraphQLError,
  Kind,
  OverlappingFieldsCanBeMergedRule,
  execute,
  getOperationAST,
  parse,
  specifiedRules,
  validate,
  type DocumentNode,
} from "graphql";
import type { Meter } from "@githost/lib/ratelimit";
import { createRepo } from "@githost/repo/repo-service-client";
import type { RepoCreate } from "@githost/rest/repos";
import { bearerOf } from "../caller/caller.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import {
  callerOf,
  depsFor,
  originOf,
  refuseNarrowCreate,
  type RestCall,
  type RestCaller,
} from "../rest/rest-ops.ts";
import { GqlFail, GraphqlData } from "./graphql-data.ts";
import { planOf } from "./graphql-plan.ts";
import { ProjectData } from "./graphql-projects.ts";
import { rootValue, type GraphqlContext } from "./graphql-resolvers.ts";
import { schema } from "./graphql-schema.ts";

const DOCS = "https://docs.github.com/graphql";
/** A request body's ceiling, as main's. */
const MAX_QUERY_BYTES = 64 * 1024;
/** graphql-js's parser stops past this many tokens, before any work grows with the text. */
const MAX_TOKENS = 20_000;
/** The worst-case calls, beside the subrequests tests measure (measured ≤ planned). */
const PLAN_HEADER = "x-githost-graphql-plan";

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

/** A GraphQL error as GitHub writes it: `type` first, then path, locations and message. */
function ghErrorJson(e: GraphQLError): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const set = e.extensions["type"];
  const type =
    typeof set === "string"
      ? set
      : e.originalError instanceof GqlFail
        ? e.originalError.type
        : undefined;
  if (type !== undefined) out["type"] = type;
  if (e.path !== undefined) out["path"] = e.path;
  if (e.locations !== undefined) out["locations"] = e.locations;
  out["message"] = e.message;
  return out;
}

/**
 * graphql-js's rules, less OverlappingFieldsCanBeMerged: GitHub accepts gh's
 * `...on Issue{state} ...on PullRequest{state}` (IssueState! vs PullRequestState!), which that
 * rule refuses. Fields on mutually exclusive types can't collide in one object anyway.
 */
const RULES = specifiedRules.filter(
  (r) => r !== OverlappingFieldsCanBeMergedRule,
);

/** Errors before execution: no call was made (the plan header says what it would have cost, or 0). */
const errorsOnly = (errs: readonly GraphQLError[], planned = 0): Response =>
  json({ errors: errs.map(ghErrorJson) }, 200, {
    [PLAN_HEADER]: String(planned),
  });

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The request's body, at most MAX_QUERY_BYTES, read without holding more. */
async function bodyText(request: Request): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_QUERY_BYTES) return undefined;
  const text = await request.text();
  return new TextEncoder().encode(text).length > MAX_QUERY_BYTES
    ? undefined
    : text;
}

/**
 * repo's create on the caller's seal, as REST's POST /user/repos makes it: the S(create) claim is
 * minted when a createRepository runs (no call: it is signed here).
 */
function creatorOf(
  call: RestCall,
  seal: string,
  principal: RestCaller["principal"],
  rid: string,
  now: number,
): RepoCreate {
  return async (create) => {
    // A CI job's token reaches its own repository alone.
    if (principal === undefined) throw jobRefused();
    refuseNarrowCreate(principal);
    const token = await serviceClaim(
      call.env.SERVICE_KEYS,
      { callee: "repo", purpose: "create", acting: { kind: "on", seal }, rid },
      now,
    );
    return await createRepo(
      { RepoService: call.env.RepoService, token },
      create,
    );
  };
}

/**
 * @route POST /api/graphql
 *
 * The plan's points charged to the caller's graphql bucket, X-RateLimit-* on the answer (rate-http's
 * withRateHeaders). Answers refused before authentication (parse, validation, plan, no credential)
 * make no call and carry none.
 */
async function postGraphql(call: RestCall): Promise<Response> {
  const { request } = call;
  if (request.method !== "POST")
    return json({ message: "Not Found", documentation_url: DOCS }, 404);
  const text = await bodyText(request);
  if (text === undefined)
    return json(
      { message: "Query is too large", documentation_url: DOCS },
      413,
    );
  // Any JSON at all: `null` and `3` parse too, and answer as a body with no query.
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return json(
      { message: "Problems parsing JSON", documentation_url: DOCS },
      400,
    );
  }
  const body = isRecord(parsed) ? parsed : {};
  const query = body["query"];
  if (typeof query !== "string")
    return json({
      errors: [
        {
          message: "A query attribute must be specified and must be a string.",
        },
      ],
    });
  const vars = body["variables"];
  const variables = isRecord(vars) ? vars : {};
  const named = body["operationName"];
  const operationName =
    typeof named === "string" && named !== "" ? named : undefined;

  // 1. Parse and validate.
  let doc: DocumentNode;
  try {
    doc = parse(query, { maxTokens: MAX_TOKENS });
  } catch (e) {
    if (e instanceof GraphQLError) return errorsOnly([e]);
    throw e;
  }
  const invalid = validate(schema, doc, RULES);
  if (invalid.length > 0) return errorsOnly(invalid);
  const op = getOperationAST(doc, operationName) ?? undefined;
  if (op === undefined)
    return errorsOnly([
      new GraphQLError(
        operationName !== undefined
          ? `No operation named "${operationName}"`
          : "An operation name is required",
      ),
    ]);

  // 2–3. The plan, from the query alone; GitHub's GraphQL always needs a credential.
  const plan = planOf(schema, doc, op, variables);
  if (plan.errors.length > 0) return errorsOnly(plan.errors, plan.subrequests);
  if (bearerOf(request.headers.get("authorization")) === undefined)
    return json(
      {
        message: "This endpoint requires you to be authenticated.",
        documentation_url: `${DOCS}/guides/forming-calls-with-graphql#authenticating-with-graphql`,
      },
      401,
    );

  // 4. Authenticate once, charging the plan's points (a mutation counts toward the secondary limit),
  // then open the repositories asked.
  const meter: Meter = {
    resource: "graphql",
    cost: plan.cost,
    write: op.operation === "mutation",
    conditional: false,
  };
  const caller = await callerOf(call, meter);
  const { seal, principal, job } = caller;
  if (seal === undefined || (principal === undefined && job === undefined))
    throw new Error("graphql: a credential authenticated without a seal");
  const deps = await depsFor(call, caller);
  const data = new GraphqlData(deps);
  const scopes = await data.open(plan.repos, plan.logins);

  // 5. Execute the one operation.
  const ctx: GraphqlContext = {
    origin: originOf(call.env, call.url),
    viewer: principal ?? null,
    scopes,
    data,
    plan,
    createRepo: creatorOf(call, seal, principal, caller.rid, caller.now),
    // A CI job's token reaches its own repository alone: its Projects reads are a stranger's.
    projects: new ProjectData(
      {
        ProjectDomain: call.env.ProjectDomain,
        token: job === undefined ? seal : undefined,
      },
      deps,
      principal?.id,
    ),
  };
  const single: DocumentNode = {
    ...doc,
    definitions: doc.definitions.filter(
      (d) => d.kind !== Kind.OPERATION_DEFINITION || d === op,
    ),
  };
  const result = await execute({
    schema,
    document: single,
    rootValue,
    contextValue: ctx,
    variableValues: variables,
  });
  const out: Record<string, unknown> = {};
  if (result.data !== undefined) out["data"] = result.data;
  if (result.errors !== undefined && result.errors.length > 0)
    out["errors"] = result.errors.map(ghErrorJson);
  return json(out, 200, { [PLAN_HEADER]: String(plan.subrequests) });
}

export { MAX_QUERY_BYTES, PLAN_HEADER, ghErrorJson, postGraphql };
