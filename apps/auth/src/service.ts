// auth's service scope (backend-service): the routes that enter no Account of their own, from
// routes.ts SERVICE_ROUTES. The edge is the Account Domain's: match the row, read the caller
// (claims opened with lib, addressed to auth), check it against the row's `accepts`, dispatch by
// route, and answer errors as lib's HttpError bodies. A route whose body isn't ported answers 501.
import { importIssuerKeys } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import type { Env } from "./cloudflare.ts";
import * as CredentialService from "./credential/credential-service.ts";
import { matchRoute, readCaller, requireAccepted } from "./route-guard.ts";
import { SERVICE_ROUTES } from "./routes.ts";

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { route } = matchRoute(SERVICE_ROUTES, request.method, url.pathname);
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  requireAccepted(route, await readCaller(request, route, keys));
  switch (route.method + " " + route.path) {
    case "POST /service/credentials/verify":
      return await CredentialService.postServiceVerify(env, request);
    default:
      throw new HttpError({
        status: 501,
        type: "not-ported",
        message: route.method + " " + route.path + " isn't ported yet",
      });
  }
}

/** The service scope's fetch: errors become responses, and an unread body is drained. */
async function fetchService(request: Request, env: Env): Promise<Response> {
  try {
    return await route(request, env);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status === 500)
      console.error(error);
    return toHttpErrorResponse(error);
  } finally {
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
  }
}

export { fetchService };
