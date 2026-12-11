// POST /api/graphql: the GraphQL subset gh sends (docs/API.md, "GraphQL"), in GitHub's schema
// names and shapes. In order, and nothing reaches a Durable Object before step 4:
// 1. parse and validate against the static schema (schema.ts);
// 2. plan (plan.ts): pagination bounds, nodes, depth, the repositories touched, and the worst-case
//    route calls, all from the query and its variables;
// 3. refuse an over-budget plan with GitHub's error shape;
// 4. authorize once: authorizeAll() over the planned repositories (1 + repos + owners calls in
//    parallel), or authenticate() when none (1 call);
// 5. execute: resolvers reach data only through Dispatcher, the /api/v3 route handlers in process,
//    on the repositories authorized in step 4.
import { execute, type GraphQLError, type OperationDefinitionNode, parse, validate, Kind, type DocumentNode, getOperationAST, specifiedRules, OverlappingFieldsCanBeMergedRule } from "graphql";
import { type Env, publicOrigin } from "../../env";
import { authenticate, authorizeAll } from "../../auth/authorize";
import { Dispatcher, type RepoScope } from "./dispatch";
import { planOf } from "./plan";
import { schema } from "./schema";
import { type GqlCtx, rootValue } from "./resolvers";

const DOCS = "https://docs.github.com/graphql";
const MAX_QUERY_BYTES = 64 * 1024;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });

/** A GraphQL error as GitHub writes it: `type` at the top level, then path, locations, message. */
export function ghErrorJson(e: GraphQLError): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const type = e.extensions?.type ?? (e.originalError as { type?: string } | undefined)?.type;
  if (type) out.type = type;
  if (e.path) out.path = e.path;
  if (e.locations) out.locations = e.locations;
  out.message = e.message;
  return out;
}

/**
 * graphql-js's rules, less OverlappingFieldsCanBeMerged: GitHub accepts gh's
 * `...on Issue{state} ...on PullRequest{state}` (IssueState! vs PullRequestState!), which that
 * rule refuses. Fields on mutually exclusive types can't collide in one object anyway.
 */
const RULES = specifiedRules.filter((r) => r !== OverlappingFieldsCanBeMergedRule);

/** Errors before execution: no call was made (the plan header says what it would have cost, or 0). */
const errorsOnly = (errs: readonly GraphQLError[], planned = 0) => json({ errors: errs.map(ghErrorJson) }, 200, { "x-githost-graphql-plan": String(planned) });

export async function graphqlHttp(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "POST") return json({ message: "Not Found", documentation_url: DOCS }, 404);
  const text = await req.text();
  if (text.length > MAX_QUERY_BYTES) return json({ message: "Query is too large", documentation_url: DOCS }, 413);
  let body: { query?: unknown; variables?: unknown; operationName?: unknown };
  try {
    body = JSON.parse(text);
  } catch {
    return json({ message: "Problems parsing JSON", documentation_url: DOCS }, 400);
  }
  if (typeof body?.query !== "string") return json({ errors: [{ message: "A query attribute must be specified and must be a string." }] });
  const variables = body.variables && typeof body.variables === "object" && !Array.isArray(body.variables) ? (body.variables as Record<string, unknown>) : {};
  const operationName = typeof body.operationName === "string" && body.operationName ? body.operationName : undefined;

  // 1. Parse and validate.
  let doc: DocumentNode;
  try {
    doc = parse(body.query, { maxTokens: 20_000 });
  } catch (e) {
    return errorsOnly([e as GraphQLError]);
  }
  const invalid = validate(schema, doc, RULES);
  if (invalid.length) return errorsOnly(invalid);
  const op = getOperationAST(doc, operationName) as OperationDefinitionNode | null;
  if (!op) return errorsOnly([{ message: operationName ? `No operation named "${operationName}"` : "An operation name is required" } as GraphQLError]);

  // 2–3. The plan, from the query alone.
  const plan = planOf(schema, doc, op, variables);
  if (plan.errors.length) return errorsOnly(plan.errors, plan.subrequests);

  // 4. Authorize once (GitHub's GraphQL always needs a credential).
  const scopes = new Map<string, RepoScope>();
  let auth;
  if (plan.repos.length) {
    const all = await authorizeAll(env, req, plan.repos);
    plan.repos.forEach((rn, i) => scopes.set(rn.full.toLowerCase(), { rn, auth: all[i] }));
    auth = all[0];
  } else auth = await authenticate(env, req);
  if (auth.badCredentials) return json({ message: "Bad credentials", documentation_url: DOCS }, 401);
  if (auth.subject.type === "Anonymous" && !auth.subject.siteAdmin)
    return json({ message: "This endpoint requires you to be authenticated.", documentation_url: `${DOCS}/guides/forming-calls-with-graphql#authenticating-with-graphql` }, 401);

  // 5. Execute.
  const origin = publicOrigin(env, url);
  const ctx: GqlCtx = { env, origin, auth, scopes, dispatch: new Dispatcher(env, req, origin), plan };
  const single: DocumentNode = { ...doc, definitions: doc.definitions.filter((d) => d.kind !== Kind.OPERATION_DEFINITION || d === op) };
  const result = await execute({ schema, document: single, rootValue, contextValue: ctx, variableValues: variables });
  const out: Record<string, unknown> = {};
  if (result.data !== undefined) out.data = result.data;
  if (result.errors?.length) out.errors = result.errors.map(ghErrorJson);
  // The plan's worst case, beside the gateway's measured x-githost-subrequests (tests/api/graphql.mjs holds measured ≤ planned).
  return json(out, 200, { "x-githost-graphql-plan": String(plan.subrequests) });
}
