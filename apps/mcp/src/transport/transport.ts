// MCP's Streamable HTTP as githost speaks it (program design/mcp.md, "Routes"), copied from the
// gateway's apps/gateway/src/mcp/mcp.ts: plain JSON responses, no SSE. MCP 2026-07-28 (every request
// carries its version and the client's capabilities, with the MCP-Protocol-Version, Mcp-Method and
// Mcp-Name headers) and, for older clients, the 2025 handshake (`initialize`). This module is the
// protocol's pure part: versions, messages, headers, refusals and their responses.
import type { Env } from "../cloudflare.ts";

/** The 2026 revision, and the 2025 ones githost answers with the handshake. */
const MODERN = "2026-07-28";
const LEGACY: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SUPPORTED: readonly string[] = [MODERN, ...LEGACY];
const PV_META = "io.modelcontextprotocol/protocolVersion";
const CAPS_META = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";
/** The MCP Apps extension a client advertises when it draws views. */
const UI_EXT = "io.modelcontextprotocol/ui";
/**
 * Claude's own apps, which draw views, known by the name they give at initialize: a fallback for one
 * that doesn't advertise the extension (VizMode's lessons). Claude Code doesn't draw views.
 */
const DRAWS_VIEWS: ReadonlySet<string> = new Set(["claude-ai"]);

/** A request body: a /files commit is ≤ 1 MiB of content, base64 or JSON-escaped. */
const MAX_BODY = 4 * 1024 * 1024;

/** For an agent's own token. */
const INSTRUCTIONS = [
  "githost hosts git repositories for people and the agents working with them.",
  "A program's repository is its memory: status, plans and notes are ordinary files.",
  "Start with `record` for where a repository stands (`project` and `board` for one project), then read files, history and changes.",
  "Write with `commit_files`, which commits as you: give `expect` (the tip you read) and each edit's `base` (the blob you read), so nobody's work is overwritten.",
  "Ask a person to decide with `ask_decision`, and send them the page it returns; if they answer you in words instead, record it with `record_reported_decision`.",
  "Repositories are named `owner/name`; `repos` lists the ones you can reach.",
].join(" ");

/** For a person's own connection: it acts as them. */
const CONNECTOR_INSTRUCTIONS = [
  "githost hosts git repositories for people and the agents working with them; this connection acts as you.",
  "A program's repository is its memory: status, plans, notes and decisions are ordinary files.",
  "`program_status` says where a repository stands; `project`, `board` and `decision` show one part of it; `record` reads files, directories, history and diffs.",
  "`decide` records your choice on a decision that asks you, as a commit of yours labeled as made through this app.",
  "Repositories are named `owner/name`; `repos` lists the ones you can reach. Every answer links to its page on githost.",
].join(" ");

type RpcId = string | number;

/** One JSON-RPC request, as read: its method, id, params and the params' `_meta`. */
interface RpcRequest {
  readonly id: RpcId;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly meta: Readonly<Record<string, unknown>>;
}

/** What githost says it is (the Connectors Directory asks for a title, a description, a website and icons). */
interface ServerInfo {
  readonly name: string;
  readonly title: string;
  readonly version: string;
  readonly description: string;
  readonly websiteUrl: string;
  readonly icons: readonly {
    readonly src: string;
    readonly mimeType: string;
    readonly sizes: readonly string[];
  }[];
}

/** githost's icons are its own, served from its public origin. */
function serverInfo(origin: string): ServerInfo {
  return {
    name: "githost",
    title: "githost",
    version: "1",
    description:
      "Git hosting for people and the agents working with them: a program's repository, its status, projects and decisions.",
    websiteUrl: origin,
    icons: [
      {
        src: origin + "/favicon.svg",
        mimeType: "image/svg+xml",
        sizes: ["any"],
      },
      {
        src: origin + "/icon-day-512.png",
        mimeType: "image/png",
        sizes: ["512x512"],
      },
    ],
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function json(
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function rpcError(
  status: number,
  id: RpcId | null,
  code: number,
  message: string,
  data?: unknown,
): Response {
  return json(status, {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });
}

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

/** An origin as configured, or undefined when it's unset or unreadable. */
function originOf(configured: string): URL | undefined {
  if (configured.trim() === "") return undefined;
  try {
    return new URL(configured);
  } catch {
    return undefined;
  }
}

/**
 * Who may call: a request from a browser page must come from githost's own origin (the apex) or
 * mcp's (the spec's Origin rule), and the Host must be mcp's (a DNS-rebinding page on a local
 * instance can't borrow it). Servers and CLIs send no Origin. Without MCP_ORIGIN, as the gateway
 * had it: a loopback host, or the public origin's.
 */
function refusedOrigin(
  request: Request,
  env: Pick<Env, "PUBLIC_ORIGIN" | "MCP_ORIGIN">,
  url: URL,
): string | null {
  const own = originOf(env.MCP_ORIGIN);
  const site = originOf(env.PUBLIC_ORIGIN);
  const origin = request.headers.get("origin");
  const configured = [own?.origin, site?.origin].filter(
    (o): o is string => o !== undefined,
  );
  const allowed = configured.length > 0 ? configured : [url.origin];
  if (origin !== null && !allowed.includes(origin))
    return "this origin may not call githost's MCP server";
  if (
    own !== undefined
      ? url.host !== own.host
      : !LOOPBACK.test(url.hostname) &&
        site !== undefined &&
        url.hostname !== site.hostname
  )
    return "wrong host";
  return null;
}

/** Whether a capabilities object advertises the UI extension (top level, or under `extensions`). */
function advertisesUi(caps: unknown): boolean {
  if (!isRecord(caps)) return false;
  if (Object.hasOwn(caps, UI_EXT)) return true;
  const ext = caps.extensions;
  return isRecord(ext) && Object.hasOwn(ext, UI_EXT);
}

/**
 * The request's one JSON-RPC message, or the response refusing it: a content type other than JSON
 * (415), a body over MAX_BODY (413), unparseable JSON (400 -32700), a batch, not JSON-RPC 2.0, a
 * response, or an id that isn't a string or number (400 -32600). A notification is accepted with
 * nothing to say (202).
 */
async function readMessage(request: Request): Promise<RpcRequest | Response> {
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? ""))
    return rpcError(415, null, -32600, "Content-Type must be application/json");
  const tooBig = "request body over " + String(MAX_BODY) + " bytes";
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY)
    return rpcError(413, null, -32600, tooBig);
  // The body, whole: a client's one message, at most MAX_BODY as checked below.
  const text = await request.text();
  if (text.length > MAX_BODY) return rpcError(413, null, -32600, tooBig);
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
  if (!isRecord(msg) || msg.jsonrpc !== "2.0")
    return rpcError(400, null, -32600, "not a JSON-RPC 2.0 message");
  const rawId = msg.id;
  const id =
    typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
  const method = msg.method;
  if (typeof method !== "string")
    return rpcError(
      400,
      id,
      -32600,
      "clients send requests and notifications, not responses",
    );
  // A notification (initialized, cancelled): accepted, nothing to say.
  if (!("id" in msg)) return new Response(null, { status: 202 });
  if (id === null)
    return rpcError(400, null, -32600, "id must be a string or a number");
  const params = isRecord(msg.params) ? msg.params : {};
  const meta = isRecord(params._meta) ? params._meta : {};
  return { id, method, params, meta };
}

/**
 * The protocol revision this request speaks, or the response refusing it: the handshake for
 * `initialize`; the header (and, for 2026, `_meta`, Mcp-Method and Mcp-Name agreeing with the body)
 * otherwise; a 2025 client that sends no header is 2025-03-26, as the spec assumes.
 */
function versionOf(
  request: Request,
  rpc: RpcRequest,
): { readonly version: string; readonly modern: boolean } | Response {
  if (rpc.method === "initialize")
    return { version: "handshake", modern: false };
  const hv = request.headers.get("mcp-protocol-version");
  const mvRaw = rpc.meta[PV_META];
  const mv = typeof mvRaw === "string" ? mvRaw : null;
  if (hv === null) {
    if (mv !== null)
      return rpcError(
        400,
        rpc.id,
        -32020,
        "MCP-Protocol-Version header missing",
      );
    return { version: "2025-03-26", modern: false };
  }
  if (!SUPPORTED.includes(hv))
    return rpcError(400, rpc.id, -32022, "unsupported protocol version " + hv, {
      supported: SUPPORTED,
      requested: hv,
    });
  if (hv !== MODERN) return { version: hv, modern: false };
  const named = rpc.params.name ?? rpc.params.uri ?? "";
  const bodyName =
    typeof named === "string" || typeof named === "number" ? String(named) : "";
  const mismatch =
    mv !== hv
      ? "MCP-Protocol-Version doesn't match _meta's protocolVersion"
      : headerValue(request.headers.get("mcp-method")) !== rpc.method
        ? "Mcp-Method doesn't match the body's method"
        : (rpc.method === "tools/call" ||
              rpc.method === "resources/read" ||
              rpc.method === "prompts/get") &&
            headerValue(request.headers.get("mcp-name")) !== bodyName
          ? "Mcp-Name doesn't match the body's name"
          : null;
  if (mismatch !== null) return rpcError(400, rpc.id, -32020, mismatch);
  return { version: hv, modern: true };
}

/** What a client said it is and can do, logged verbatim (log before reasoning about clients). */
function logAdvertised(rpc: RpcRequest): void {
  const caps = rpc.meta[CAPS_META];
  console.log(
    "mcp " +
      rpc.method +
      ": " +
      JSON.stringify({
        ...(rpc.method === "initialize"
          ? {
              clientInfo: rpc.params.clientInfo,
              capabilities: rpc.params.capabilities,
            }
          : {}),
        ...(caps === undefined ? {} : { clientCapabilities: caps }),
      }),
  );
}

export type { RpcId, RpcRequest, ServerInfo };
export {
  CAPS_META,
  CONNECTOR_INSTRUCTIONS,
  DRAWS_VIEWS,
  INSTRUCTIONS,
  LEGACY,
  MAX_BODY,
  MODERN,
  PV_META,
  SERVER_INFO_META,
  SUPPORTED,
  advertisesUi,
  headerValue,
  isRecord,
  json,
  logAdvertised,
  readMessage,
  refusedOrigin,
  rpcError,
  serverInfo,
  versionOf,
};
