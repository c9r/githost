// Every route the mcp Worker serves, with what it accepts and its subrequest bound (lib's
// route-table; system-design.md, "Each route declares what it accepts"). Two tables:
// - **MCP_ROUTES**, the public ones on mcp's host. They take a raw bearer (or nothing): mcp is the
//   front that turns it into a seal at auth.
// - **SESSION_ROUTES**, inside a SessionDomain object. mcp's own Domain, so they accept mcp's own
//   service claims only, `on` the seal of the request they serve.
// config's `limits.subrequests` for mcp is the most of these (resources.ts).
import {
  anonymous,
  maxSubrequests,
  raw,
  service,
  type Route,
} from "@githost/lib/route-table";

/**
 * The most subrequests one tool may make (system-design.md: each tool declares a fixed bound). 7:
 * whoami for an agent on a fine-grained token: its Account, what those around it said and which of it
 * the agent reads, the names, the token's repositories, and a goal issue's repository and issue.
 * (send: the gateway's five recipients and the directory batch that resolves them, 6.)
 */
const MAX_TOOL_BOUND = 7;

/** What every session route accepts: mcp's service claims for the session, on the caller's seal. */
const SESSION_ACCEPT = { iss: ["mcp"], purpose: "session" } as const;

/**
 * `POST /mcp`'s fixed calls besides the tool's own: the limiter (one, the anonymous or the
 * credential's), auth's POST /rate/charge on a cached seal, its verify on a miss or when that charge says the
 * agent's grant changed since, the session read, on a Domain's `grant-stale` one re-verify and the one
 * retried call, and on a `grant-pending` the one call retried after its wait.
 */
const MCP_FIXED_CALLS = 1 + 2 + 1 + 2 + 1;

const MCP_ROUTES: readonly Route[] = [
  {
    aspect: "transport",
    method: "POST",
    path: "/mcp",
    accepts: [raw, anonymous],
    subrequests: MCP_FIXED_CALLS + MAX_TOOL_BOUND,
    summary:
      "JSON-RPC (initialize, server/discover, ping, tools/list, tools/call, resources/list, resources/read): the limiter, auth's charge on a cached seal (≤), its verify (≤), the session (≤), the tool's bound, one re-verify and retry on grant-stale, and one retry after waiting on grant-pending.",
  },
  {
    aspect: "transport",
    method: "GET",
    path: "/mcp",
    accepts: [raw, anonymous],
    subrequests: 0,
    summary: "405, Allow: POST: no SSE stream.",
  },
  {
    aspect: "transport",
    method: "DELETE",
    path: "/mcp",
    accepts: [raw, anonymous],
    subrequests: 0,
    summary:
      "405, Allow: POST: a session isn't deleted by its client; it expires.",
  },
  {
    aspect: "metadata",
    method: "GET",
    path: "/.well-known/oauth-protected-resource",
    accepts: [anonymous],
    subrequests: 0,
    summary:
      "The protected resource's metadata (RFC 9728), naming auth's authorization server.",
  },
  {
    aspect: "metadata",
    method: "GET",
    path: "/.well-known/oauth-protected-resource/mcp",
    accepts: [anonymous],
    subrequests: 0,
    summary: "The same, at the path /mcp's 401 names.",
  },
];

const SESSION_ROUTES: readonly Route[] = [
  {
    aspect: "session",
    method: "POST",
    path: "/",
    accepts: [service(SESSION_ACCEPT.iss, SESSION_ACCEPT.purpose)],
    subrequests: 0,
    summary:
      "Open the session at initialize: the seal's subject and kind, the client's name and whether it draws views. 201, or 409 once open.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/seen",
    accepts: [service(SESSION_ACCEPT.iss, SESSION_ACCEPT.purpose)],
    subrequests: 0,
    summary:
      "A request's read of its session, marking it used. 404 when it isn't open, or the seal's subject didn't open it.",
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/bindings/:bindingId",
    accepts: [service(SESSION_ACCEPT.iss, SESSION_ACCEPT.purpose)],
    subrequests: 0,
    summary: "Bind what a view may act on, until its expiry.",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/bindings/:bindingId",
    accepts: [service(SESSION_ACCEPT.iss, SESSION_ACCEPT.purpose)],
    subrequests: 0,
    summary: "A view's binding, while it's good.",
  },
];

/** mcp's `limits.subrequests`: its worst route. */
function mcpMaxSubrequests(): number {
  return maxSubrequests([...MCP_ROUTES, ...SESSION_ROUTES], []);
}

export {
  MAX_TOOL_BOUND,
  MCP_FIXED_CALLS,
  MCP_ROUTES,
  SESSION_ACCEPT,
  SESSION_ROUTES,
  mcpMaxSubrequests,
};
