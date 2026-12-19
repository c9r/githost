// The Dev Tunnels management API, as much of it as gh's codespace commands call (program#394): gh reads
// a codespace's `connection.tunnelProperties` (codespaces.ts), then asks the service there for its
// tunnel, and for `ssh`, `cp` and `ports forward` makes sure of its ports:
//   GET    /tunnels/{id}                 the tunnel: its relay endpoint, where gh opens its WebSocket
//   GET    /tunnels/{id}/ports           {value: []}
//   GET    /tunnels/{id}/ports/{n}       404: no port is kept here
//   PUT    /tunnels/{id}/ports/{n}       the port, echoed (POST /tunnels/{id}/ports too)
//   DELETE /tunnels/{id}/ports/{n}       done
// A tunnel is a codespace, named as it is (`<owner>-<name>-<id base36>`). The credential is
// `Authorization: Tunnel <token>`, the codespace's `ports` token, and nothing else: the agent's Account
// verifies it (tunnel-token.ts) and asks the machine rule again for the person it names, on a claim only
// api can sign. It's never a principal: nothing here reads or does anything as that person.
//
// githost keeps no ports. gh's port forwarding runs inside the relay's SSH session to githostd's door,
// which forwards what the client asks; the management calls are only gh making sure the port is
// listed, so they answer as though it were (a create echoes it, a read finds none, a delete is done).
import { codespaceTunnel } from "@githost/auth/session-client";
import type { AccountAccess } from "@githost/auth/client";
import type { Reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { agentIdOf, codespaceName, tunnelClusterOf } from "./codespaces.ts";
import { namesOf, notFound } from "./names.ts";

/** Each call's subrequests at most: the agent's Account (1), its name (1). */
export const BOUNDS = { tunnelCall: 2 } as const;

/** What a tunnel call needs: the agent's Account on api's `tunnel` claim, the directory, the origin. */
export interface TunnelDeps {
  readonly auth: AccountAccess;
  readonly directory: Reads;
  readonly origin: string;
}

/** The path gh's relay socket opens on: plat-codespaces' relay, by the agent's name. */
const RELAY_PATH = "/-/machine/tunnel";

/** Longest port body read: a port's settings are a few fields. */
const MAX_PORT_BODY = 16 * 1024;

/** One answer: its status and JSON body. */
export interface TunnelAnswer {
  readonly status: number;
  readonly body: unknown;
}

const unauthorized = (): HttpError =>
  new HttpError({
    status: 401,
    type: "unauthorized",
    message:
      "A tunnel's calls take its codespace's token: Authorization: Tunnel <token>",
  });

const notAllowed = (): HttpError =>
  new HttpError({ status: 405, type: "method", message: "Method Not Allowed" });

/** The token of `Authorization: Tunnel <token>`; undefined for any other. */
export function tunnelTokenOf(
  authorization: string | null,
): string | undefined {
  const m = /^Tunnel\s+(\S+)$/i.exec(authorization ?? "");
  return m?.[1];
}

/** A port number, 1–65535, or undefined. */
function portOf(raw: string): number | undefined {
  if (!/^\d{1,5}$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : undefined;
}

/**
 * One call under `/tunnels/`: `segments` the path after it, `body` a PUT's or POST's JSON (undefined
 * otherwise). 401 without a Tunnel token; 404 for a tunnel that isn't a codespace, a token that isn't
 * this codespace's `ports` token, or a person who may no longer open its machine (the Account's
 * answer, alike for each). Calls: the Account (1), the agent's name for its relay (1, only for the
 * tunnel itself).
 */
export async function tunnelCall(
  deps: TunnelDeps,
  method: string,
  segments: readonly string[],
  authorization: string | null,
  body: unknown,
): Promise<TunnelAnswer> {
  const [id = "", sub, port, ...more] = segments;
  if (more.length > 0 || (sub !== undefined && sub !== "ports"))
    throw notFound();
  const portNumber = port === undefined ? undefined : portOf(port);
  if (port !== undefined && portNumber === undefined) throw notFound();
  const allowed =
    sub === undefined
      ? method === "GET"
      : port === undefined
        ? method === "GET" || method === "POST"
        : method === "GET" || method === "PUT" || method === "DELETE";
  if (!allowed) throw notAllowed();
  const token = tunnelTokenOf(authorization);
  if (token === undefined) throw unauthorized();
  const name = id.toLowerCase();
  const agentId = agentIdOf(name);
  if (agentId === undefined) throw notFound();
  await codespaceTunnel(deps.auth, { accountId: agentId }, token);
  const { clusterId, domain } = tunnelClusterOf(deps.origin);
  const own = { tunnelId: name, clusterId };
  if (sub === undefined) {
    const agent = (await namesOf(deps, [], [agentId])).accounts.get(agentId);
    const [owner = "", agentName = ""] = (agent?.login ?? "").split("/");
    // The words before its id are this agent's, or it's no tunnel of this name.
    if (
      agent === undefined ||
      codespaceName({ id: agentId, owner, name: agentName }) !== name
    )
      throw notFound();
    const relay = new URL(RELAY_PATH, deps.origin);
    relay.protocol = relay.protocol === "http:" ? "ws:" : "wss:";
    relay.searchParams.set("agent", agent.login);
    return {
      status: 200,
      body: {
        ...own,
        domain,
        name,
        endpoints: [
          {
            hostId: String(agentId),
            connectionMode: "TunnelRelay",
            clientRelayUri: relay.href,
          },
        ],
        ports: [],
      },
    };
  }
  if (portNumber === undefined)
    return method === "GET"
      ? { status: 200, body: { value: [] } }
      : { status: 200, body: portBody(body, undefined, own) };
  if (method === "GET")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such port",
    });
  if (method === "DELETE") return { status: 200, body: {} };
  return { status: 200, body: portBody(body, portNumber, own) };
}

/** A port as gh sent it, its number and tunnel set: what a create answers. */
function portBody(
  body: unknown,
  portNumber: number | undefined,
  own: { readonly tunnelId: string; readonly clusterId: string },
): Record<string, unknown> {
  const sent: Record<string, unknown> =
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? { ...(body as Record<string, unknown>) }
      : {};
  const asked = sent["portNumber"];
  const n =
    portNumber ??
    (typeof asked === "number" && Number.isInteger(asked)
      ? portOf(String(asked))
      : undefined);
  if (n === undefined)
    throw new HttpError({
      status: 400,
      type: "validation",
      message: "portNumber: 1 to 65535",
    });
  return { ...sent, portNumber: n, ...own };
}

export { MAX_PORT_BODY };
