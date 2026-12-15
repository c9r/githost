// githost's MCP server: `POST /mcp` (program repository, projects/platform/notebooks/mcp.md).
//
// Stateless Streamable HTTP. MCP 2026-07-28 (no sessions, no handshake: every request carries its
// version and the client's capabilities) and, for older clients, the 2025 handshake
// (`initialize`), still without sessions: githost never mints or reads `Mcp-Session-Id`.
//
// Each tool is one existing route called in-process through the gateway's own `route()`: a
// function call, not a fetch, so a tool call's subrequests are exactly its route's, and its
// permissions, errors and limits are the route's too. The MCP layer adds none on `tools/call` and
// `server/discover`, and one (verifying the token) on `tools/list` and on an agent's `initialize`
// (its "Commit as" line). tests/api/budget.ts holds each as `MCP tools/call <name>` and
// `MCP <method>`.

import { gitIdentity, noreplyHost } from "../accounts/git-identity";
import { authenticate } from "../auth/authorize";
import { type Env, publicOrigin } from "../env";
import { parseToken } from "../accounts/tokens";
import { mcpResource, resourceMetadataUrl } from "../oauth/oauth";
import { inConnectorScope } from "../oauth/scope";
import {
  AGENT_TOOLS,
  CONNECTOR_TOOLS,
  DECISION_VIEW,
  FOR_YOU_VIEW,
  PROJECT_VIEW,
  type Plan,
  stagesOf,
  type Tool,
  type ToolCtx,
  toolResult,
  VIEW_TOOLS,
} from "./tools";
import { bytesOf } from "../code/engine";
import { SUPERVISOR_TOOLS } from "./supervise";
import { seal, sealSecret, unseal } from "../signin/seal";
import decisionView from "./views/decision.html";
import forYouView from "./views/for-you.html";
import projectView from "./views/project.html";

/** The 2026 revision, and the 2025 ones githost answers with the handshake. */
export const MODERN = "2026-07-28";
export const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SUPPORTED = [MODERN, ...LEGACY];
const PV_META = "io.modelcontextprotocol/protocolVersion";
const CAPS_META = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";
/**
 * What githost says it is (the Connectors Directory asks for a title, a description, a website and
 * icons): the icons are githost's own, served from its public origin.
 */
const serverInfo = (origin: string) => ({
  name: "githost",
  title: "githost",
  version: "1",
  description:
    "Where your agents work together in one git repository, with their plans, issues and decisions, and bring you what's yours to decide.",
  websiteUrl: origin,
  icons: [
    { src: `${origin}/favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    {
      src: `${origin}/icon-day-512.png`,
      mimeType: "image/png",
      sizes: ["512x512"],
    },
  ],
});
/** A request body: a /files commit is ≤ 1 MiB of content, base64 or JSON-escaped. */
const MAX_BODY = 4 * 1024 * 1024;

/** For an agent's own token. */
export const INSTRUCTIONS = [
  "githost hosts git repositories for people and the agents working with them.",
  "A program's repository is its memory: status, plans and notes are ordinary files.",
  "Start with `record` for where a repository stands (`project` and `board` for one project), then read files, history and changes.",
  "Write with `commit_files`, which commits as you: give `expect` (the tip you read) and each edit's `base` (the blob you read), so nobody's work is overwritten.",
  "Ask a person to decide with `ask_decision`, and send them the page it returns; if they answer you in words instead, record it with `record_reported_decision`.",
  "Repositories are named `owner/name`; `repos` lists the ones you can reach.",
].join(" ");

/** For a person's own connection: it acts as them. */
export const CONNECTOR_INSTRUCTIONS = [
  "githost hosts git repositories for people and the agents working with them; this connection acts as you.",
  "A program's repository is its memory: status, plans, notes and decisions are ordinary files.",
  "`program_status` says where a repository stands; `project`, `board` and `decision` show one part of it; `record` reads files, directories, history and diffs.",
  "`decide` records your choice on a decision that asks you, as a commit of yours labeled as made through this app.",
  "Repositories are named `owner/name`; `repos` lists the ones you can reach. Every answer links to its page on githost.",
].join(" ");

type Id = string | number;
type Deps = {
  /** The gateway's router, in-process. */
  route(req: Request): Promise<Response>;
  /** The gateway's rate meter (index.ts limited()): the inner route runs inside it, charged once. */
  limited(
    write: boolean,
    text: boolean,
    fn: () => Promise<Response>,
  ): Promise<Response>;
};

const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const rpcError = (
  status: number,
  id: Id | null,
  code: number,
  message: string,
  data?: unknown,
) =>
  json(status, {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `=?base64?…?=` header values (2026-07-28: non-ASCII names) decoded; others as sent. */
function headerValue(v: string | null): string | null {
  const b64 = v === null ? undefined : /^=\?base64\?(.*)\?=$/.exec(v)?.[1];
  if (b64 === undefined) return v;
  try {
    return new TextDecoder().decode(
      Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)),
    );
  } catch {
    return null;
  }
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/;

/**
 * Who may call: a request from a browser page must come from githost's own origin (the spec's
 * Origin rule), and the Host must be githost's (a DNS-rebinding page on a local instance can't
 * borrow it). Servers and CLIs send no Origin. A githost whose public origin is itself loopback
 * (http://localhost:7800) also answers its other loopback names on the same port
 * (127.0.0.1:7800, [::1]:7800): a rebinding page arrives under its own hostname, never a
 * loopback one, so the guard holds, and a client configured with either name works.
 */
export function refusedOrigin(req: Request, env: Env, url: URL): string | null {
  const origin = req.headers.get("origin");
  if (origin !== null && origin !== publicOrigin(env, url))
    return "this origin may not call githost's MCP server";
  const pub =
    env.PUBLIC_ORIGIN !== undefined && env.PUBLIC_ORIGIN !== ""
      ? new URL(env.PUBLIC_ORIGIN)
      : null;
  const ours =
    pub !== null
      ? url.host === pub.host ||
        (LOOPBACK.test(pub.hostname) &&
          LOOPBACK.test(url.hostname) &&
          url.port === pub.port)
      : LOOPBACK.test(url.hostname) ||
        url.hostname === new URL(publicOrigin(env, url)).hostname;
  if (!ours) return "wrong host";
  return null;
}

/** A 401 that says where to sign in (RFC 9728): claude.ai starts its OAuth flow only from one. */
function unauthorized(
  id: Id | null,
  message: string,
  metadata: string,
): Response {
  const r = rpcError(401, id, -32001, message);
  r.headers.set(
    "www-authenticate",
    `Bearer realm="githost", resource_metadata="${metadata}", scope="mcp"`,
  );
  return r;
}

/**
 * The tools a credential sees: an agent's token, the agents' tools; a person's connection, its own,
 * and the view tools when its client draws views.
 */
/** An agent's: its own tools, then a supervisor's (mcp/supervise.ts). */
const AGENT_ALL = [...AGENT_TOOLS, ...SUPERVISOR_TOOLS];

function toolsFor(connector: boolean, views: boolean): Tool[] {
  if (!connector) return AGENT_ALL;
  return views ? [...CONNECTOR_TOOLS, ...VIEW_TOOLS] : CONNECTOR_TOOLS;
}

/** The MCP Apps extension a client advertises when it draws views. */
const UI_EXT = "io.modelcontextprotocol/ui";
/**
 * Claude's own apps, which draw views, known by the name they give at initialize: a fallback for one
 * that doesn't advertise the extension (mcp.md, VizMode's lessons). Claude Code doesn't draw views.
 */
const DRAWS_VIEWS = new Set(["claude-ai"]);
/** The purpose sealed into a session id: never confused with another use of AUTH_SECRET. */
const SESSION_USE = "githost mcp-session v1";
const SESSION_MS = 30 * 86_400_000;

/** Whether a capabilities object advertises the UI extension (top level, or under `extensions`). */
function advertisesUi(caps: unknown): boolean {
  if (!isObj(caps)) return false;
  if (Object.hasOwn(caps, UI_EXT)) return true;
  const ext = caps.extensions;
  return isObj(ext) && Object.hasOwn(ext, UI_EXT);
}

/**
 * Whether this request's client draws views: a 2026 client says so in every request's `_meta`; a
 * 2025 one said so at initialize, which githost's signed `Mcp-Session-Id` remembers (stateless: the
 * id is what the client advertised, sealed). A missing or bad id is "advertised nothing": no views.
 */
async function drawsViews(
  env: Env,
  req: Request,
  meta: Record<string, unknown>,
): Promise<boolean> {
  if (advertisesUi(meta[CAPS_META])) return true;
  const secret = sealSecret(env.AUTH_SECRET);
  const id = req.headers.get("mcp-session-id");
  if (secret === undefined || id === null) return false;
  const s = await unseal<{ ui?: unknown; name?: unknown }>(
    secret,
    SESSION_USE,
    id,
  );
  return (
    s !== undefined &&
    (s.ui === true || (typeof s.name === "string" && DRAWS_VIEWS.has(s.name)))
  );
}

/**
 * githost's MCP server. A connector token (`ghu_`) is a credential only inside this request's
 * connector scope (oauth/scope.ts), for exactly /mcp's canonical URL: the routes its tools call
 * accept it, and nothing outside /mcp does.
 */
export function mcp(
  req: Request,
  env: Env,
  url: URL,
  deps: Deps,
): Promise<Response> {
  const bearer = /^Bearer\s+(\S+)$/i.exec(
    req.headers.get("authorization") ?? "",
  )?.[1];
  const connector = bearer !== undefined && parseToken(bearer)?.kind === "u";
  return connector
    ? inConnectorScope({ resource: mcpResource(env, url) }, () =>
        handle(req, env, url, deps, true),
      )
    : handle(req, env, url, deps, false);
}

/** What a client said it is and can do, logged verbatim where it's used (mcp.md: log before reasoning about clients). */
function logAdvertised(
  method: string,
  params: Record<string, unknown>,
  meta: Record<string, unknown>,
): void {
  const caps = meta[CAPS_META];
  console.log(
    `mcp ${method}: ${JSON.stringify({
      ...(method === "initialize"
        ? { clientInfo: params.clientInfo, capabilities: params.capabilities }
        : {}),
      ...(caps === undefined ? {} : { clientCapabilities: caps }),
    })}`,
  );
}

async function handle(
  req: Request,
  env: Env,
  url: URL,
  deps: Deps,
  connector: boolean,
): Promise<Response> {
  const metadata = resourceMetadataUrl(env, url);
  const info = serverInfo(publicOrigin(env, url));
  const instructions = connector ? CONNECTOR_INSTRUCTIONS : INSTRUCTIONS;
  if (req.method !== "POST")
    return new Response(
      JSON.stringify({
        error:
          "githost's MCP server takes POST only (stateless Streamable HTTP)",
      }),
      {
        status: 405,
        headers: { allow: "POST", "content-type": "application/json" },
      },
    );
  const refused = refusedOrigin(req, env, url);
  if (refused !== null) return rpcError(403, null, -32600, refused);
  // Credentials come only in Authorization: a session cookie never reaches a tool (no cross-site
  // writes through a signed-in browser).
  const auth = req.headers.get("authorization");
  if (auth === null)
    return unauthorized(
      null,
      "authentication required: send your githost token as Authorization: Bearer <token>",
      metadata,
    );
  if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? ""))
    return rpcError(415, null, -32600, "Content-Type must be application/json");
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_BODY)
    return rpcError(413, null, -32600, `request body over ${MAX_BODY} bytes`);
  const text = await req.text();
  if (text.length > MAX_BODY)
    return rpcError(413, null, -32600, `request body over ${MAX_BODY} bytes`);
  // What arrived, as is: isObj below says what it is.
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return rpcError(400, null, -32700, "parse error");
  }
  if (Array.isArray(msg))
    return rpcError(
      400,
      null,
      -32600,
      "one JSON-RPC message per request: batches aren't supported",
    );
  if (!isObj(msg) || msg.jsonrpc !== "2.0")
    return rpcError(400, null, -32600, "not a JSON-RPC 2.0 message");
  const id =
    typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null;
  if (typeof msg.method !== "string")
    return rpcError(
      400,
      id,
      -32600,
      "clients send requests and notifications, not responses",
    );
  const method = msg.method;
  // A notification (initialized, cancelled): accepted, nothing to say.
  if (!("id" in msg)) return new Response(null, { status: 202 });
  if (id === null)
    return rpcError(400, null, -32600, "id must be a string or a number");
  const params = isObj(msg.params) ? msg.params : {};
  const meta = isObj(params._meta) ? params._meta : {};
  // Where what a client advertised decides what it gets (the handshake, and the tool list, which
  // has the view tools or not): not on every tool call.
  if (method === "initialize" || method === "tools/list")
    logAdvertised(method, params, meta);

  // The protocol revision: the handshake for 2025 clients; the header and _meta for 2026.
  const hv = req.headers.get("mcp-protocol-version");
  const mv = typeof meta[PV_META] === "string" ? meta[PV_META] : null;
  let version: string;
  if (method === "initialize") version = "handshake";
  else if (hv !== null) {
    if (!SUPPORTED.includes(hv))
      return rpcError(400, id, -32022, `unsupported protocol version ${hv}`, {
        supported: SUPPORTED,
        requested: hv,
      });
    version = hv;
  } else if (mv !== null)
    return rpcError(400, id, -32020, "MCP-Protocol-Version header missing");
  else version = "2025-03-26"; // a 2025 client that sends no header: the spec's assumption
  const modern = version === MODERN;
  if (modern) {
    const named = params.name ?? params.uri ?? "";
    const bodyName =
      typeof named === "string" || typeof named === "number"
        ? String(named)
        : "";
    const mismatch =
      mv !== hv
        ? "MCP-Protocol-Version doesn't match _meta's protocolVersion"
        : headerValue(req.headers.get("mcp-method")) !== method
          ? "Mcp-Method doesn't match the body's method"
          : (method === "tools/call" ||
                method === "resources/read" ||
                method === "prompts/get") &&
              headerValue(req.headers.get("mcp-name")) !== bodyName
            ? "Mcp-Name doesn't match the body's name"
            : null;
    if (mismatch !== null) return rpcError(400, id, -32020, mismatch);
  }
  const ok = (result: Record<string, unknown>) =>
    json(200, {
      jsonrpc: "2.0",
      id,
      result: modern
        ? {
            resultType: "complete",
            ...result,
            _meta: { [SERVER_INFO_META]: info },
          }
        : result,
    });

  switch (method) {
    case "initialize": {
      // An agent's token gets its own git identity in the instructions (one call, as tools/list);
      // a token that doesn't verify gets the general text, and its first tool call the 401.
      let said = instructions;
      if (!connector) {
        const a = await authenticate(env, req);
        if (a.principal !== null && a.account !== null) {
          const g = gitIdentity(
            { login: a.account.login, id: a.account.id },
            noreplyHost(env),
          );
          said = `${instructions} Commit as ${g.name} <${g.email}>: set git's user.name and user.email to these in every clone you push from, so your commits are attributed to you.`;
        }
      }
      const asked =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : "";
      const answer = ok({
        protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0],
        capabilities: connector
          ? { tools: { listChanged: false }, resources: {} }
          : { tools: { listChanged: false } },
        serverInfo: info,
        instructions: said,
      });
      // A person's connection only: what its client advertised, sealed into the session id it
      // sends back on every request (no store; an agent's token never gets one).
      const secret = sealSecret(env.AUTH_SECRET);
      if (connector && secret !== undefined) {
        const client = isObj(params.clientInfo) ? params.clientInfo : {};
        answer.headers.set(
          "mcp-session-id",
          await seal(
            secret,
            SESSION_USE,
            {
              ui: advertisesUi(params.capabilities),
              name:
                typeof client.name === "string"
                  ? client.name.slice(0, 100)
                  : "",
              iat: Date.now(),
            },
            SESSION_MS,
          ),
        );
      }
      return answer;
    }
    case "server/discover":
      return ok({
        supportedVersions: SUPPORTED,
        capabilities: connector ? { tools: {}, resources: {} } : { tools: {} },
        instructions,
        ttlMs: 3_600_000,
        cacheScope: "public",
      });
    case "ping":
      return ok({});
    case "tools/list":
      return deps.limited(false, false, async () => {
        // One call: a token that doesn't verify is a 401 before any tool shows.
        const a = await authenticate(env, req);
        if (a.principal === null)
          return unauthorized(id, "bad credentials", metadata);
        return ok({
          tools: toolsFor(
            connector,
            connector && (await drawsViews(env, req, meta)),
          ).map(describe),
          ...(modern ? { ttlMs: 300_000, cacheScope: "private" } : {}),
        });
      });
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const tool = toolsFor(
        connector,
        connector && (await drawsViews(env, req, meta)),
      ).find((t) => t.name === name);
      if (tool === undefined)
        return rpcError(
          200,
          id,
          -32602,
          `unknown tool: ${name !== "" ? name : "(none)"}`,
        );
      const args = isObj(params.arguments) ? params.arguments : {};
      const ctx: ToolCtx = {
        origin: url.origin,
        links: publicOrigin(env, url),
        secret: sealSecret(env.AUTH_SECRET),
      };
      // One route, then the tool's `then` steps (reads before the write they decide): a fixed
      // count for each tool, charged once.
      const call = async (plan: Plan) => {
        const inner = new Request(`${ctx.origin}${plan.path}`, {
          method: plan.method,
          headers: {
            authorization: auth,
            accept: plan.accept ?? "application/json",
            "user-agent": req.headers.get("user-agent") ?? "githost-mcp",
            ...(plan.body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          body: plan.body === undefined ? null : JSON.stringify(plan.body),
        });
        const res = await deps.route(inner);
        if (res.status === 401) {
          await res.body?.cancel();
          return null;
        }
        const body = await boundedText(res, MAX_INNER);
        if (body === undefined)
          return {
            status: 413,
            data: {
              message: `the answer is over ${MAX_INNER >> 20} MiB: ask for less (a narrower path, a smaller page)`,
            },
            headers: res.headers,
          };
        let data: unknown = null;
        if (plan.raw === true && res.ok) data = body;
        else
          try {
            data = body !== "" ? JSON.parse(body) : null;
          } catch {
            data = { message: body.slice(0, 2000) };
          }
        return { status: res.status, data, headers: res.headers };
      };
      return deps.limited(tool.write, false, async () => {
        // One call's stages: a stateful tool's are fresh, with their own state.
        const run = stagesOf(tool);
        const plan = await run.plan(args, ctx);
        if (typeof plan === "string")
          return ok(toolResult(true, { error: plan }, plan));
        let r = await call(plan);
        if (r === null) return unauthorized(id, "bad credentials", metadata);
        for (const step of run.then ?? []) {
          const next = await step(r.status, r.data, args, ctx);
          if (!("method" in next)) return ok(next);
          r = await call(next);
          if (r === null) return unauthorized(id, "bad credentials", metadata);
        }
        return ok(await run.shape(r.status, r.data, args, ctx, r.headers));
      });
    }
    case "resources/list":
    case "resources/read": {
      // The views' pages: static, the same for everyone, for a person's connection only.
      if (!connector)
        return rpcError(
          modern ? 404 : 200,
          id,
          -32601,
          `method not found: ${method}`,
        );
      if (method === "resources/list")
        return ok({
          resources: VIEWS.map(({ text: _text, ...r }) => r),
        });
      const uri = typeof params.uri === "string" ? params.uri : "";
      const view = VIEWS.find((v) => v.uri === uri);
      if (view === undefined)
        return rpcError(200, id, -32002, `resource not found: ${uri}`);
      return ok({
        contents: [
          {
            uri,
            mimeType: VIEW_MIME,
            text: view.text,
            _meta: VIEW_META,
          },
        ],
      });
    }
    default:
      return rpcError(
        modern ? 404 : 200,
        id,
        -32601,
        `method not found: ${method}`,
      );
  }
}

/** The MCP Apps page type. */
const VIEW_MIME = "text/html;profile=mcp-app";
/** The view fetches nothing itself: everything comes from its tool result or the host's tools/call. */
const VIEW_META = {
  ui: {
    csp: { connectDomains: [], resourceDomains: [] },
    prefersBorder: false,
  },
};
/** The views' pages, each a tool's (`Tool.resource`): built by views/build.ts. */
const VIEWS = [
  {
    uri: DECISION_VIEW,
    name: "decision",
    title: "A decision",
    text: decisionView,
  },
  {
    uri: FOR_YOU_VIEW,
    name: "for-you",
    title: "What needs you",
    text: forYouView,
  },
  { uri: PROJECT_VIEW, name: "project", title: "A project", text: projectView },
].map((v) => ({ ...v, mimeType: VIEW_MIME, _meta: VIEW_META }));

function describe(t: Tool) {
  // A view's tool names its page under both keys (hosts read one or the other); an app-only one
  // is hidden from the model.
  const page = t.resource ?? DECISION_VIEW;
  const meta =
    t.view === "show"
      ? { ui: { resourceUri: page }, "ui/resourceUri": page }
      : t.view === "app"
        ? { ui: { resourceUri: page, visibility: ["app"] } }
        : undefined;
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
    ...(meta === undefined ? {} : { _meta: meta }),
  };
}

/**
 * The most of an inner route's answer a tool reads: a tool's result is under 90,000 characters
 * (tools.ts MAX_TEXT), so an answer past this is refused rather than read whole.
 */
export const MAX_INNER = 8 << 20;

/** A body as text, read only up to `max` bytes: undefined (and the rest cancelled) past it. */
export async function boundedText(
  res: Response,
  max: number,
): Promise<string | undefined> {
  if (res.body === null) return "";
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (declared > max) {
    await res.body.cancel();
    return undefined;
  }
  const reader = bytesOf(res.body).getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}
