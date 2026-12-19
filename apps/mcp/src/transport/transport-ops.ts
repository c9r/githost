// `POST /mcp` (program design/mcp.md): one JSON-RPC request, authenticated once. In order:
// - refusals that need no one: the Origin and Host (403), no bearer (401, after charging the
//   address), the body's content type, size and shape, notifications (202), the protocol revision;
// - the caller (caller-ops.ts): the seal cache, or the address's shed and auth's verify;
// - the session, when the request names one: SessionDomain's read, 404 when it isn't this
//   caller's (a session never authenticates; the bearer did);
// - the method. tools/call runs the tool with its client calls signed S(mcp, purpose) on the seal,
//   and a Domain's 401 `grant-stale` re-verifies once and retries once.
//
// Subrequests: the limiter, auth (≤), the session (≤), the tool's bound, on grant-stale one
// verify and one retried call, and on an error one read of the repository it's about (routes.ts
// MCP_FIXED_CALLS).
import { reads } from "@githost/directory/read";
import { sealExpiry } from "@githost/lib/claims";
import { statusOf } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import type { Meter } from "@githost/lib/ratelimit";
import {
  authenticate,
  reverify,
  type CallerRequest,
} from "../caller/caller-ops.ts";
import {
  bearerOf,
  isConnector,
  type Caller,
  type CallerOutcome,
} from "../caller/caller.ts";
import { chargeAddress, ANON_PERIOD_S } from "@githost/lib/shed";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import { publicOrigin, wwwAuthenticate } from "../metadata/metadata.ts";
import * as SessionClient from "../session/session-client.ts";
import * as Session from "../session/session.ts";
import { noRepository, reads as readsRepo } from "../tools/collab-kit.ts";
import { ALL_TOOLS, callableBy, describe, toolsFor } from "../tools/tools.ts";
import type { ToolResult } from "../tools/tool.ts";
import {
  badArguments,
  failed,
  named,
  type Tool,
  type ToolContext,
} from "../tools/tool.ts";
import { viewAt, viewResources, VIEW_MIME, VIEW_META } from "../ui/ui.ts";
import {
  CAPS_META,
  DRAWS_VIEWS,
  LEGACY,
  SERVER_INFO_META,
  SUPPORTED,
  advertisesUi,
  instructionsFor,
  isRecord,
  json,
  logAdvertised,
  readMessage,
  refusedOrigin,
  rpcError,
  serverInfo,
  versionOf,
  type RpcId,
  type RpcRequest,
} from "./transport.ts";
import { leftOutNotice } from "@githost/rest/bodies";
import { gitIdentity } from "@githost/lib/git-identity";
import { noteCaller } from "../request-log.ts";

/** The header a 2025 client sends its session id back in. */
const SESSION_HEADER = "mcp-session-id";

/** A 401 that says where to sign in (RFC 9728). */
function unauthorized(
  env: Bindings,
  url: URL,
  id: RpcId | null,
  message: string,
): Response {
  const r = rpcError(401, id, -32001, message);
  r.headers.set("www-authenticate", wwwAuthenticate(env, url));
  return r;
}

/** A 429: shed, or auth's meter refused. */
function limited(id: RpcId | null, retryAfter: number): Response {
  const r = rpcError(429, id, -32029, "rate limited: try again later");
  r.headers.set("retry-after", String(retryAfter));
  return r;
}

/** The meter auth charges on a verify: the tool calls and listings, as the gateway's limited() did. */
function meterOf(rpc: RpcRequest): Meter | null {
  if (rpc.method === "tools/list")
    return { resource: "core", cost: 1, write: false, conditional: false };
  if (rpc.method !== "tools/call") return null;
  const name = rpc.params.name;
  // Before the caller is known, so a name both kinds of caller have (`record`) goes by either's.
  const write = ALL_TOOLS.some((t) => t.name === name && t.write);
  return {
    resource: "core",
    cost: 1,
    write,
    conditional: false,
  };
}

/** What one request carries through its method: who, and what it said. */
interface McpCall {
  readonly env: Bindings;
  readonly url: URL;
  readonly credential: string;
  readonly caller: Caller;
  readonly rpc: RpcRequest;
  readonly modern: boolean;
  readonly session: Session.Val | undefined;
  readonly req: CallerRequest;
}

/** A successful answer: 2026's carries its resultType and the server's info. */
function ok(
  call: McpCall,
  result: Readonly<Record<string, unknown>>,
): Response {
  return json(200, {
    jsonrpc: "2.0",
    id: call.rpc.id,
    result: call.modern
      ? {
          resultType: "complete",
          ...result,
          _meta: {
            [SERVER_INFO_META]: serverInfo(publicOrigin(call.env, call.url)),
          },
        }
      : result,
  });
}

function methodNotFound(call: McpCall): Response {
  return rpcError(
    call.modern ? 404 : 200,
    call.rpc.id,
    -32601,
    "method not found: " + call.rpc.method,
  );
}

/** mcp's service claim for its own session, on the caller's seal. */
async function sessionAccess(
  call: Pick<McpCall, "env" | "caller" | "req">,
): Promise<Session.DomainAccess> {
  return {
    SessionDomain: call.env.SessionDomain,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "mcp",
        purpose: "session",
        acting: { kind: "on", seal: call.caller.seal },
        rid: call.req.rid,
      },
      call.req.now,
    ),
  };
}

/** Whether this request's client draws views: its 2026 `_meta` says so, or its 2025 session did. */
function drawsViews(call: McpCall): boolean {
  return (
    advertisesUi(call.rpc.meta[CAPS_META]) ||
    (call.session?.drawsViews ?? false)
  );
}

/**
 * The caller's instructions. An agent's end with its git identity (lib's gitIdentity, as GET /api/me
 * gives it), from the seal at no call.
 */
function said(call: McpCall, views: boolean): string {
  const { principal } = call.caller;
  return instructionsFor(
    isConnector(principal),
    views,
    gitIdentity(principal.login, principal.id, call.env.PUBLIC_ORIGIN),
  );
}

/**
 * @route POST /mcp initialize
 */
async function initialize(call: McpCall): Promise<Response> {
  const connector = isConnector(call.caller.principal);
  const client = isRecord(call.rpc.params.clientInfo)
    ? call.rpc.params.clientInfo
    : {};
  const clientName = typeof client.name === "string" ? client.name : "";
  const views =
    advertisesUi(call.rpc.params.capabilities) || DRAWS_VIEWS.has(clientName);
  const askedRaw = call.rpc.params.protocolVersion;
  const asked = typeof askedRaw === "string" ? askedRaw : "";
  const answer = ok(call, {
    protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0],
    capabilities: connector
      ? { tools: { listChanged: false }, resources: {} }
      : { tools: { listChanged: false } },
    serverInfo: serverInfo(publicOrigin(call.env, call.url)),
    instructions: said(call, views),
  });
  // A person's connection only (an agent's token never gets one, as today): what its client
  // advertised, kept in a session whose random id it sends back on every request.
  if (!connector) return answer;
  const sessionId = Session.newSessionId();
  // One call: the session's construction.
  await SessionClient.open(
    await sessionAccess(call),
    { sessionId },
    {
      clientName: clientName.slice(0, Session.MAX_CLIENT_NAME),
      drawsViews: views,
    },
  );
  answer.headers.set(SESSION_HEADER, sessionId);
  return answer;
}

/**
 * The refusal a Domain's client threw: lib's HttpError, which repo's and auth's clients both build
 * from the answer (fromHttpErrorResponse), with a status in 400–599. Anything else is a bug.
 */
function refusalOf(error: unknown): HttpError | undefined {
  return error instanceof HttpError && statusOf(error) !== undefined
    ? error
    : undefined;
}

/** A Domain's 401 that says the seal's grant version is older than the agent's grant. */
function isGrantStale(error: unknown): boolean {
  const refusal = refusalOf(error);
  return refusal?.status === 401 && refusal.type === "grant-stale";
}

/**
 * A Domain's 401 that says the seal ran out on the way: a tool that waited (a cold engine, a
 * grant-pending wait) carried a cached seal past its exp. Refused at the Domain's door, before
 * anything is written, so the call can be made again on a fresh one.
 */
function isExpired(error: unknown): boolean {
  const refusal = refusalOf(error);
  return refusal?.status === 401 && refusal.type === "claims-expired";
}

/**
 * A seal with less than this left is re-verified before a Domain call (once per tool call): the
 * cache hands out seals until 10 s before their exp, and a write may wait longer than that.
 */
const FRESH_MS = 30_000;

/** A Domain's 503 that says the agent's newer grant hasn't reached its home yet: wait, don't re-verify. */
function grantPendingOf(error: unknown): HttpError | undefined {
  const refusal = refusalOf(error);
  return refusal?.status === 503 && refusal.type === "grant-pending"
    ? refusal
    : undefined;
}

/**
 * The longest mcp waits on one `grant-pending` before its one retry, in seconds. The Domain asks for
 * GRANT_PENDING_RETRY_S (2 s); a larger Retry-After is capped so a tool call never hangs on it.
 */
const MAX_PENDING_WAIT_S = 5;

/** A re-verify that found no caller. */
type NotCaller = Exclude<CallerOutcome, { readonly kind: "caller" }>;

/** Thrown when a credential that verified in this request is refused on its re-verify. */
class Reverified extends Error {
  readonly outcome: NotCaller;
  constructor(outcome: NotCaller) {
    super("re-verify " + outcome.kind);
    this.name = "Reverified";
    this.outcome = outcome;
  }
}

/**
 * The tool's context: its one way to call a Domain, signing S(mcp, purpose) on the seal. A
 * `grant-stale` or `claims-expired` refusal re-verifies once and retries the call once, and a seal
 * with less than FRESH_MS left is re-verified before the call; either way a tool call re-verifies
 * at most once (1 subrequest), whatever its Domains' latency. A second refusal is thrown. A `grant-pending` refusal waits out its Retry-After
 * (capped at MAX_PENDING_WAIT_S) and retries once with the same seal, never re-verifying: the
 * seal is current, its home is behind (platform-lead, 2026-12-14). A second one is thrown.
 */
function toolContext(call: McpCall, tool: Tool): ToolContext {
  let seal = call.caller.seal;
  let current = call.caller;
  let reverified = false;
  let waited = false;
  const retryPending = async <T>(
    error: unknown,
    again: () => Promise<T>,
  ): Promise<T> => {
    const pending = grantPendingOf(error);
    if (pending === undefined || waited) throw error;
    waited = true;
    const seconds = Math.min(
      pending.retryAfter ?? MAX_PENDING_WAIT_S,
      MAX_PENDING_WAIT_S,
    );
    // The only await on a timer in mcp: nothing else of this request runs meanwhile, and the
    // isolate serves other requests while it waits (a timer holds no CPU).
    await new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000));
    return await again();
  };
  const renew = async (): Promise<void> => {
    reverified = true;
    const again = await reverify(call.env, call.credential, current, {
      ...call.req,
      now: Date.now(),
    });
    if (again.kind !== "caller") throw new Reverified(again);
    current = again.caller;
    seal = again.caller.seal;
  };
  const attempt = async <T>(
    callee: Parameters<ToolContext["call"]>[0],
    fn: (token: string) => Promise<T>,
    purpose: string,
  ): Promise<T> =>
    await fn(
      await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee,
          purpose,
          acting: { kind: "on", seal },
          rid: call.req.rid,
        },
        Date.now(),
      ),
    );
  return {
    bindings: call.env,
    principal: call.caller.principal,
    links: publicOrigin(call.env, call.url),
    session:
      call.session === undefined
        ? undefined
        : { id: call.session.sessionId, clientName: call.session.clientName },
    directory: reads(call.env.directory),
    about: {},
    async call(callee, fn, asked) {
      const purpose = asked ?? tool.purpose;
      if (
        purpose !== tool.purpose &&
        !(tool.otherPurposes ?? []).includes(purpose)
      )
        throw new Error(tool.name + " doesn't call with purpose " + purpose);
      if (
        !reverified &&
        (sealExpiry(seal) ?? Number.MAX_SAFE_INTEGER) - Date.now() < FRESH_MS
      )
        await renew();
      try {
        return await attempt(callee, fn, purpose);
      } catch (error) {
        if (grantPendingOf(error) !== undefined)
          return await retryPending(error, () => attempt(callee, fn, purpose));
        if (!(isGrantStale(error) || isExpired(error)) || reverified)
          throw error;
        await renew();
        try {
          return await attempt(callee, fn, purpose);
        } catch (retried) {
          return await retryPending(retried, () =>
            attempt(callee, fn, purpose),
          );
        }
      }
    },
  };
}

/** A write's answer, with whom its texts name and don't tell (bodies.ts leftOutNotice). */
function sayingLeftOut(
  result: ToolResult,
  args: Readonly<Record<string, unknown>>,
): ToolResult {
  const { repo, markdown, body, comments } = args;
  if (result.isError === true || typeof repo !== "string") return result;
  const lines: readonly unknown[] = Array.isArray(comments) ? comments : [];
  const texts = [
    markdown,
    body,
    ...lines.map((c): unknown =>
      isRecord(c) ? (c["body"] ?? c["markdown"]) : undefined,
    ),
  ].flatMap((t) => (typeof t === "string" ? [t] : []));
  const said = leftOutNotice(texts, repo);
  return said === undefined
    ? result
    : { ...result, content: [...result.content, { type: "text", text: said }] };
}

/**
 * The answer instead of a tool's error when the caller can't read the repository the call is about
 * (`ctx.about`), or when the Repo can't say now: an error's words may rest on what the directory
 * knows of it. Undefined to let the error stand. At most one subrequest.
 */
async function unreadable(ctx: ToolContext): Promise<ToolResult | undefined> {
  const { repo } = ctx.about;
  if (repo === undefined) return undefined;
  try {
    return (await readsRepo(ctx, repo.id))
      ? undefined
      : noRepository(repo.full);
  } catch {
    // Not "no repository": someone who reads it would believe it gone.
    return failed(
      503,
      "unavailable",
      "couldn't check that repository just now: try again",
      repo.full,
    );
  }
}

/**
 * @route POST /mcp tools/call
 */
async function callTool(call: McpCall): Promise<Response> {
  const nameRaw = call.rpc.params.name;
  const name = typeof nameRaw === "string" ? nameRaw : "";
  const connector = isConnector(call.caller.principal);
  const tool = callableBy(connector, connector && drawsViews(call)).find(
    (t) => t.name === name,
  );
  if (tool === undefined)
    return rpcError(
      200,
      call.rpc.id,
      -32602,
      "unknown tool: " + (name !== "" ? name : "(none)"),
    );
  const args = named(
    tool.inputSchema,
    isRecord(call.rpc.params.arguments) ? call.rpc.params.arguments : {},
    tool.older,
  );
  if (typeof args === "string") return ok(call, { ...badArguments(args) });
  const ctx = toolContext(call, tool);
  try {
    const result = await tool.handler(args, ctx);
    if (result.isError === true) {
      const instead = await unreadable(ctx);
      if (instead !== undefined) return ok(call, { ...instead });
    }
    return ok(call, {
      ...(tool.tells === true ? sayingLeftOut(result, args) : result),
    });
  } catch (error) {
    if (error instanceof Reverified)
      return error.outcome.kind === "refused"
        ? unauthorized(call.env, call.url, call.rpc.id, error.outcome.message)
        : limited(call.rpc.id, ANON_PERIOD_S);
    const pending = grantPendingOf(error);
    if (pending !== undefined)
      return rpcError(
        200,
        call.rpc.id,
        -32003,
        "a change to your access is still reaching its home: call the tool again in a few seconds",
        { type: "grant-pending", retryAfter: pending.retryAfter ?? null },
      );
    if (isGrantStale(error))
      return rpcError(
        200,
        call.rpc.id,
        -32003,
        "your access changed while this call ran: call the tool again",
        { type: "grant-stale" },
      );
    // A Domain's refusal (an unavailable one included) is the tool's answer, for the model to act on.
    const refusal = refusalOf(error);
    const instead = await unreadable(ctx);
    if (instead !== undefined) return ok(call, { ...instead });
    if (refusal !== undefined)
      return ok(call, {
        ...failed(refusal.status, refusal.type, refusal.message, tool.name),
      });
    throw error;
  }
}

/**
 * @route POST /mcp resources/list, resources/read
 */
function resources(call: McpCall): Response {
  // The views' pages: static, the same for everyone, for a person's connection that draws views.
  if (!isConnector(call.caller.principal) || !drawsViews(call))
    return methodNotFound(call);
  if (call.rpc.method === "resources/list")
    return ok(call, { resources: viewResources() });
  const uriRaw = call.rpc.params.uri;
  const uri = typeof uriRaw === "string" ? uriRaw : "";
  const view = viewAt(uri);
  if (view === undefined)
    return rpcError(200, call.rpc.id, -32002, "resource not found: " + uri);
  return ok(call, {
    contents: [{ uri, mimeType: VIEW_MIME, text: view.text, _meta: VIEW_META }],
  });
}

/** The method, for a request whose caller and session are known. */
async function dispatch(call: McpCall): Promise<Response> {
  const connector = isConnector(call.caller.principal);
  switch (call.rpc.method) {
    case "initialize":
      return await initialize(call);
    case "server/discover":
      return ok(call, {
        supportedVersions: SUPPORTED,
        capabilities: connector ? { tools: {}, resources: {} } : { tools: {} },
        instructions: said(call, drawsViews(call)),
        ttlMs: 3_600_000,
        // They name the caller, and differ for an agent and a person's connection.
        cacheScope: "private",
      });
    case "ping":
      return ok(call, {});
    case "tools/list":
      return ok(call, {
        tools: toolsFor(connector, connector && drawsViews(call)).map(describe),
        ...(call.modern ? { ttlMs: 300_000, cacheScope: "private" } : {}),
      });
    case "tools/call":
      return await callTool(call);
    case "resources/list":
    case "resources/read":
      return resources(call);
    default:
      return methodNotFound(call);
  }
}

/** The session the request names, read for this caller; a Response when it names none of theirs. */
async function sessionOf(
  call: Omit<McpCall, "session">,
  request: Request,
): Promise<Session.Val | undefined | Response> {
  const id = request.headers.get(SESSION_HEADER);
  if (id === null || call.rpc.method === "initialize") return undefined;
  const gone = rpcError(
    404,
    call.rpc.id,
    -32001,
    "session not found: initialize again",
  );
  if (!Session.isSessionId(id)) return gone;
  try {
    // One call: the session's read, which also marks it used.
    return await SessionClient.seen(await sessionAccess(call), {
      sessionId: id,
    });
  } catch (error) {
    if (statusOf(error) === 404) return gone;
    throw error;
  }
}

/**
 * @route POST /mcp
 */
async function postMcp(
  env: Bindings,
  request: Request,
  url: URL,
): Promise<Response> {
  const refused = refusedOrigin(request, env, url);
  if (refused !== null) return rpcError(403, null, -32600, refused);
  const ip = request.headers.get("cf-connecting-ip");
  // Credentials come only in Authorization: a session cookie never reaches a tool (no cross-site
  // writes through a signed-in browser).
  const credential = bearerOf(request.headers.get("authorization"));
  if (credential === undefined) {
    // No credential is one that hasn't verified: the address is charged (the limiter, one call).
    if (!(await chargeAddress(env.AnonLimiter, ip)))
      return limited(null, ANON_PERIOD_S);
    return unauthorized(
      env,
      url,
      null,
      "authentication required: send your githost token as Authorization: Bearer <token>",
    );
  }
  // The body: the request's own stream, read once.
  const rpc = await readMessage(request);
  if (rpc instanceof Response) return rpc;
  logAdvertised(rpc);
  const version = versionOf(request, rpc);
  if (version instanceof Response) return version;
  const req: CallerRequest = {
    ip,
    rid: request.headers.get("cf-ray") ?? crypto.randomUUID(),
    meter: meterOf(rpc),
    now: Date.now(),
  };
  // The limiter and, on a miss, auth: who is asking, once.
  const who = await authenticate(env, credential, req);
  if (who.kind === "refused")
    return unauthorized(env, url, rpc.id, who.message);
  if (who.kind === "limited") return limited(rpc.id, who.retryAfter);
  noteCaller(request, who.caller.principal, rpc.method);
  const base = {
    env,
    url,
    credential,
    caller: who.caller,
    rpc,
    modern: version.modern,
    req,
  };
  // The session, when the request names one: SessionDomain, one call.
  const session = await sessionOf(base, request);
  if (session instanceof Response) return session;
  return await dispatch({ ...base, session });
}

export { postMcp };
