// The Dev Tunnels management API gh's codespace commands call (program#394; @githost/rest/tunnels says
// what it answers): `/tunnels/{id}` and its ports, on the instance's own origin, where a codespace's
// `connection.tunnelProperties.serviceUri` points. Its only credential is `Authorization: Tunnel <token>`,
// which the agent's Account checks on api's S(api, tunnel) claim, acting for nobody: api reads no seal
// here, so a tunnel token never becomes anyone's principal.
import * as Tunnels from "@githost/rest/tunnels";
import { reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import { bodyTooLarge, boundedText } from "./rest-http.ts";

/** A port's body, as JSON; undefined for a call that sends none. */
async function portBody(request: Request): Promise<unknown> {
  if (request.method !== "PUT" && request.method !== "POST") return undefined;
  const text = await boundedText(request, Tunnels.MAX_PORT_BODY);
  if (text === undefined) throw bodyTooLarge(Tunnels.MAX_PORT_BODY);
  if (text === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError({
      status: 400,
      type: "validation",
      message: "A port's body is JSON",
    });
  }
}

/** @route /tunnels/:tunnel_id{,/ports{,/:port}} */
async function routeTunnels(
  env: Bindings,
  request: Request,
  url: URL,
  segments: readonly string[],
  rid: string,
): Promise<Response> {
  const body = await portBody(request);
  const answer = await Tunnels.tunnelCall(
    {
      auth: {
        AccountDomain: env.AccountDomain,
        token: await serviceClaim(
          env.SERVICE_KEYS,
          {
            callee: "auth",
            purpose: "tunnel",
            acting: { kind: "anonymous" },
            rid,
          },
          Date.now(),
        ),
      },
      directory: reads(env.directory),
      origin: url.origin,
    },
    request.method,
    segments,
    request.headers.get("authorization"),
    body,
  );
  return Response.json(answer.body, {
    status: answer.status,
    headers: { "cache-control": "no-store" },
  });
}

export { routeTunnels };
