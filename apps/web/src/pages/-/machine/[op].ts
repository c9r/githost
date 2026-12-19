// An agent's machine, from its page's island (lib/machine.ts says what each op answers): `GET|PUT
// /-/machine/<op>?agent=<owner/name>&…`, same origin only. A shell is a WebSocket upgrade passed through to
// the container, so the answer is rebuilt only to make its headers the page's own.
//
// Bounds, in subrequests: 2 (lib/machine.ts), plus the middleware's.
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import {
  isMachineCall,
  machineCall,
  sameOrigin,
  tunnelCall,
  wakeMachine,
} from "../../../lib/machine";

const refuse = (status: number, message: string, type?: string): Response =>
  new Response(JSON.stringify({ message, type }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

/**
 * `GET /-/machine/tunnel?agent=`: `gh codespace ssh` and `cp`'s Dev Tunnels relay (the codespace's
 * `clientRelayUri`), a WebSocket whose only credential is the `connect` tunnel token in
 * `Authorization: Tunnel …`. Not a page's call: no session, and so no same-origin check, which guards a
 * cookie this never reads. Bounds: 2, as the page's calls.
 */
async function relay(
  url: URL,
  request: Request,
  locals: App.Locals,
): Promise<Response> {
  if (
    request.method !== "GET" ||
    request.headers.get("upgrade") !== "websocket"
  )
    return refuse(426, "A codespace's tunnel is a WebSocket");
  const [scheme = "", token = ""] = (
    request.headers.get("authorization") ?? ""
  ).split(" ");
  if (scheme !== "Tunnel" || token === "") return refuse(401, "Not authorized");
  const agent = url.searchParams.get("agent") ?? "";
  if (!/^[^/\s]+\/[^/\s]+$/.test(agent))
    return refuse(400, "agent is <owner>/<name>");
  try {
    const res = await tunnelCall(locals.services, agent, token);
    const webSocket: unknown = Reflect.get(res, "webSocket");
    if (res.status === 101 && webSocket !== null && webSocket !== undefined) {
      const protocol = res.headers.get("sec-websocket-protocol");
      return new Response(null, {
        status: 101,
        webSocket,
        ...(protocol === null
          ? {}
          : { headers: { "sec-websocket-protocol": protocol } }),
      } as ResponseInit);
    }
    return refuse(res.status === 101 ? 502 : res.status, "Not available");
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return refuse(e.status, e.message);
    throw e;
  }
}

const handle: APIRoute = async ({ params, url, request, locals }) => {
  const op = params.op ?? "";
  if (op === "tunnel") return await relay(url, request, locals);
  if (!isMachineCall(op, request.method)) return refuse(404, "Not found");
  if (!sameOrigin(request, url.origin))
    return refuse(403, "Only githost's own pages open a machine");
  if (locals.me === null) return refuse(401, "Sign in first");
  const agent = url.searchParams.get("agent") ?? "";
  if (!/^[^/\s]+\/[^/\s]+$/.test(agent))
    return refuse(400, "agent is <owner>/<name>");
  try {
    const res = await machineCall(locals.services, agent, op, request);
    // workerd's Response carries the socket; lib.dom's type doesn't name it.
    const webSocket: unknown = Reflect.get(res, "webSocket");
    if (res.status === 101 && webSocket !== null && webSocket !== undefined)
      return new Response(null, { status: 101, webSocket } as ResponseInit);
    const headers = new Headers(res.headers);
    headers.set("cache-control", "no-store");
    // A file's bytes are never rendered as a page of githost's: shown as text, or downloaded.
    if (op === "file" || op === "tar") {
      headers.set("x-content-type-options", "nosniff");
      headers.set("content-security-policy", "sandbox; default-src 'none'");
      if (op === "tar" || url.searchParams.get("take") === "1") {
        const path = url.searchParams.get("path") ?? "";
        const base = path.split("/").filter(Boolean).pop() ?? "folder";
        const name = op === "tar" ? base + ".tar.gz" : base;
        headers.set(
          "content-disposition",
          "attachment; filename*=UTF-8''" + encodeURIComponent(name),
        );
      }
      if (op === "file" && request.method === "GET")
        headers.set("content-type", "application/octet-stream");
    }
    return new Response(res.body, { status: res.status, headers });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return refuse(e.status, e.message, e.type);
    throw e;
  }
};

export const GET = handle;
export const PUT = handle;

/** `POST /-/machine/wake?agent=`: its machine up for a visit, the agent left asleep. 202. */
export const POST: APIRoute = async ({ params, url, request, locals }) => {
  if (params.op !== "wake") return refuse(404, "Not found");
  if (!sameOrigin(request, url.origin))
    return refuse(403, "Only githost's own pages wake a machine");
  if (locals.me === null) return refuse(401, "Sign in first");
  const agent = url.searchParams.get("agent") ?? "";
  if (!/^[^/\s]+\/[^/\s]+$/.test(agent))
    return refuse(400, "agent is <owner>/<name>");
  try {
    await wakeMachine(locals.services, agent);
    return new Response(null, {
      status: 202,
      headers: { "cache-control": "no-store" },
    });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return refuse(e.status, e.message, e.type);
    throw e;
  }
};
