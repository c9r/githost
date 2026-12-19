// auth's public routes (routes.ts PUBLIC_ROUTES): the credential endpoints on the apex, reached by
// Cloudflare route. Each sheds first, as its row says, before any object is called: "address" by
// the client's address (AnonLimiter), "credential" by the presented session's hash
// (CredentialLimiter), or by address when none is presented. A shed request goes back to the
// sign-in page with `busy`. A route whose body isn't ported answers 501.
import { addressKey } from "@githost/lib/client-ip";
import { HttpError } from "@githost/lib/http-error";
import { errorResponse } from "./error-response.ts";
import type { RateLimit } from "@cloudflare/workers-types";
import type { Env } from "./cloudflare.ts";
import { matchRoute } from "./route-guard.ts";
import { PUBLIC_ROUTES, type Public } from "./routes.ts";
import { sha256b64url } from "./signin/seal.ts";
import * as BillingService from "./billing/billing-service.ts";
import * as DevicePublic from "./device/device-public.ts";
import * as OAuthPublic from "./oauth/oauth-public.ts";
import * as BrowserSignIn from "./signin/browser-signin.ts";
import * as SignInFlow from "./signin/signin-flow.ts";

/** Under the limit? A limiter that fails lets the request through: shedding is no gate. */
async function allowed(limiter: RateLimit, key: string): Promise<boolean> {
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return true;
  }
}

/** The session cookie's value, whichever name it goes by, for the credential limit. */
function presented(request: Request): string | undefined {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    const name = part.slice(0, at).trim();
    if (
      at > 0 &&
      (name === SignInFlow.SESSION_COOKIE ||
        name === "__Host-" + SignInFlow.SESSION_COOKIE)
    )
      return part.slice(at + 1).trim();
  }
  return undefined;
}

async function shed(
  route: Public,
  request: Request,
  env: Env,
): Promise<boolean> {
  const address = addressKey(request.headers.get("CF-Connecting-IP"));
  const credential =
    route.shed === "credential" ? presented(request) : undefined;
  return credential === undefined
    ? !(await allowed(env.AnonLimiter, address))
    : !(await allowed(
        env.CredentialLimiter,
        "session:" + (await sha256b64url(credential)),
      ));
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { route, params } = matchRoute(
    PUBLIC_ROUTES,
    request.method,
    url.pathname,
  );
  if (await shed(route, request, env))
    // Stripe retries a refused delivery, and gh's device flow is a machine's: both are told to wait.
    return route.path === "/billing/webhook" || route.path.startsWith("/login/")
      ? new Response(null, { status: 429, headers: { "Retry-After": "60" } })
      : SignInFlow.redirect("/signin?error=busy");
  const access: SignInFlow.FlowAccess = {
    env,
    rid: request.headers.get("X-Request-Id") ?? crypto.randomUUID(),
    now: Date.now(),
  };
  const provider = (): ReturnType<typeof SignInFlow.providerOf> =>
    SignInFlow.providerOf(env, params["provider"] ?? "");
  switch (route.method + " " + route.path) {
    case "POST /signin/:provider":
      return await SignInFlow.start(access, request, provider());
    case "GET /signin/:provider/callback":
      return await SignInFlow.callback(access, request, provider());
    case "GET /signin/session":
      return BrowserSignIn.page(request);
    case "POST /signin/session":
      return await BrowserSignIn.signIn(access, request);
    case "GET /signin/link":
      return await SignInFlow.followLink(access, request);
    case "POST /signin/join":
      return await SignInFlow.join(access, request);
    case "POST /signin/claim":
      return await SignInFlow.claim(access, request);
    case "POST /signin/out":
      return await SignInFlow.signOut(access, request);
    case "GET /oauth/authorize":
      return await OAuthPublic.authorize(access, request);
    case "POST /oauth/token":
      return await OAuthPublic.token(access, request);
    case "POST /oauth/revoke":
      return await OAuthPublic.revoke(access, request);
    case "GET /.well-known/oauth-authorization-server":
      return OAuthPublic.metadata(env);
    case "POST /login/device/code":
      return await DevicePublic.code(access, request);
    case "POST /login/oauth/access_token":
      return await DevicePublic.token(access, request);
    case "POST /billing/webhook":
      return await BillingService.webhook(env, request, access.rid);
    default:
      throw new HttpError({
        status: 501,
        type: "not-ported",
        message: route.method + " " + route.path + " isn't ported yet",
      });
  }
}

/** The public routes' fetch: errors become responses, and an unread body is drained. */
async function fetchPublic(request: Request, env: Env): Promise<Response> {
  try {
    return await route(request, env);
  } catch (error) {
    return errorResponse(error);
  } finally {
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
  }
}

export { fetchPublic };
