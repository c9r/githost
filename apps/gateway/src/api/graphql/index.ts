// POST /api/graphql: the GraphQL subset gh sends (docs/api/graphql.md, "GraphQL"), in GitHub's schema
// names and shapes. In order, and nothing reaches a Durable Object before step 4:
// 1. parse and validate against the static schema (schema.ts);
// 2. plan (plan.ts): pagination bounds, nodes, depth, the repositories touched, and the worst-case
//    route calls, all from the query and its variables;
// 3. refuse an over-budget plan with GitHub's error shape;
// 4. authorize once: authorizeAll() over the planned repositories (1 + repos + owners calls in
//    parallel), or authenticate() when none (1 call);
// 5. execute: resolvers reach data only through Dispatcher, the /api/v3 route handlers in process,
//    on the repositories authorized in step 4.
import {
  execute,
  type GraphQLError,
  parse,
  validate,
  Kind,
  type DocumentNode,
  getOperationAST,
  specifiedRules,
  OverlappingFieldsCanBeMergedRule,
} from "graphql";
import { type Env, publicOrigin } from "../../env";
import {
  type Authenticated,
  authenticate,
  authorizeAll,
} from "../../auth/authorize";
import type { Meter } from "../../accounts/ratelimit";
import { metered, RateLimited, rateHeaders } from "../../auth/meter";
import { Dispatcher, type RepoScope } from "./dispatch";
import { crossSite } from "../v3";
import { planOf } from "./plan";
import { schema } from "./schema";
import { type GqlCtx, rootValue } from "./resolvers";

const DOCS = "https://docs.github.com/graphql";
const MAX_QUERY_BYTES = 64 * 1024;

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

/** A GraphQL error as GitHub writes it: `type` at the top level, then path, locations, message. */
export function ghErrorJson(e: GraphQLError): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const type =
    e.extensions.type ??
    (e.originalError as { type?: string } | undefined)?.type;
  // Every type set here (plan.ts's extensions, GqlFail's) is a non-empty string.
  if (type !== undefined) out.type = type;
  if (e.path !== undefined) out.path = e.path;
  if (e.locations !== undefined) out.locations = e.locations;
  out.message = e.message;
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
const errorsOnly = (errs: readonly GraphQLError[], planned = 0) =>
  json({ errors: errs.map(ghErrorJson) }, 200, {
    "x-githost-graphql-plan": String(planned),
  });

/**
 * POST /api/graphql under the rate-limit meter: points (the plan's cost) charged to the
 * "graphql" bucket when the credential is verified, X-RateLimit-* on the answer (docs/API.md
 * "Rate limits"). Answers refused before authentication (parse, validation, plan) carry none.
 */
export async function graphqlHttp(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const meter = {
    resource: "graphql" as const,
    cost: 1,
    write: false,
    conditional: false,
  };
  return metered(meter, async (m) => {
    let res: Response;
    try {
      res = await graphqlRun(req, env, url, meter);
    } catch (e) {
      if (!(e instanceof RateLimited)) throw e;
      res = json(
        { message: e.message, documentation_url: e.documentationUrl },
        e.status,
      );
    }
    const h = rateHeaders(m);
    if (Object.keys(h).length === 0) return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(h)) out.headers.set(k, v);
    return out;
  });
}

async function graphqlRun(
  req: Request,
  env: Env,
  url: URL,
  meter: Meter,
): Promise<Response> {
  if (req.method !== "POST")
    return json({ message: "Not Found", documentation_url: DOCS }, 404);
  const text = await req.text();
  if (text.length > MAX_QUERY_BYTES)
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
  const body: {
    query?: unknown;
    variables?: unknown;
    operationName?: unknown;
  } = typeof parsed === "object" && parsed !== null ? parsed : {};
  if (typeof body.query !== "string")
    return json({
      errors: [
        {
          message: "A query attribute must be specified and must be a string.",
        },
      ],
    });
  const variables =
    typeof body.variables === "object" &&
    body.variables !== null &&
    !Array.isArray(body.variables)
      ? (body.variables as Record<string, unknown>)
      : {};
  const operationName =
    typeof body.operationName === "string" && body.operationName !== ""
      ? body.operationName
      : undefined;

  // 1. Parse and validate.
  let doc: DocumentNode;
  try {
    doc = parse(body.query, { maxTokens: 20_000 });
  } catch (e) {
    return errorsOnly([e as GraphQLError]);
  }
  const invalid = validate(schema, doc, RULES);
  if (invalid.length > 0) return errorsOnly(invalid);
  // graphql-js answers null for no such operation.
  const op = getOperationAST(doc, operationName) ?? undefined;
  if (op === undefined)
    return errorsOnly([
      {
        message:
          operationName !== undefined
            ? `No operation named "${operationName}"`
            : "An operation name is required",
      } as GraphQLError,
    ]);

  // 2–3. The plan, from the query alone.
  const plan = planOf(schema, doc, op, variables);
  if (plan.errors.length > 0) return errorsOnly(plan.errors, plan.subrequests);

  // 4. Authorize once (GitHub's GraphQL always needs a credential), charging the plan's points;
  // mutations count toward the secondary limit.
  meter.cost = plan.cost;
  meter.write = op.operation === "mutation";
  const scopes = new Map<string, RepoScope>();
  let auth: Authenticated;
  if (plan.repos.length > 0) {
    const all = await authorizeAll(env, req, plan.repos);
    for (const [i, rn] of plan.repos.entries()) {
      const a = all[i];
      if (a === undefined)
        throw new Error("authorizeAll answers once per repository");
      scopes.set(rn.full.toLowerCase(), { rn, auth: a });
    }
    const [first] = all;
    if (first === undefined)
      throw new Error("authorizeAll answers once per repository");
    auth = first;
  } else auth = await authenticate(env, req);
  if (auth.badCredentials)
    return json({ message: "Bad credentials", documentation_url: DOCS }, 401);
  // A mutation on a session cookie is checked as v3's writes are: GraphQL's own, not only SameSite.
  if (auth.viaCookie && meter.write && crossSite(req, url))
    return json({ message: "cross-site request refused" }, 403);
  if (auth.subject.type === "Anonymous" && !auth.subject.siteAdmin)
    return json(
      {
        message: "This endpoint requires you to be authenticated.",
        documentation_url: `${DOCS}/guides/forming-calls-with-graphql#authenticating-with-graphql`,
      },
      401,
    );

  // 5. Execute.
  const origin = publicOrigin(env, url);
  const ctx: GqlCtx = {
    env,
    origin,
    auth,
    scopes,
    dispatch: new Dispatcher(env, req, origin),
    plan,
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
  if (result.data !== undefined) out.data = result.data;
  if (result.errors !== undefined && result.errors.length > 0)
    out.errors = result.errors.map(ghErrorJson);
  // The plan's worst case, beside the gateway's measured x-githost-subrequests (tests/api/graphql.ts holds measured ≤ planned).
  return json(out, 200, { "x-githost-graphql-plan": String(plan.subrequests) });
}
