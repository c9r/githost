// The request's log line: who made it (never a credential), what it asked and how it was answered.
// One per request, so an hour's requests can be summed by caller or by owner (auth's shared bucket
// for an owner's agents is sized from them). The path goes without its query.
import type { Principal } from "@githost/lib/claims";

/** Who made a request, once the transport knew, and the JSON-RPC method it called. */
interface Noted {
  readonly principal: Principal | undefined;
  readonly rpc: string | undefined;
}

const noted = new WeakMap<Request, Noted>();

/** Note who made `request` and what it called, for its line. */
function noteCaller(
  request: Request,
  principal: Principal | undefined,
  rpc: string | undefined,
): void {
  noted.set(request, { principal, rpc });
}

/** `request`'s log line, answered `status`. */
function requestLine(
  request: Request,
  status: number,
): Record<string, string | number | null> {
  const n = noted.get(request);
  const p = n?.principal;
  return {
    front: "mcp",
    method: request.method,
    path: new URL(request.url).pathname,
    status,
    rpc: n?.rpc ?? null,
    caller: p?.kind ?? "unauthenticated",
    id: p?.id ?? null,
    login: p?.login ?? null,
    owner: p?.owner ?? null,
  };
}

export { noteCaller, requestLine };
