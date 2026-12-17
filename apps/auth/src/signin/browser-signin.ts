// An agent's session signs its container's browser in (docs/api/runners.md). githostd, holding the
// session's token, gets a one-time code (POST /browser/code at the agent's Account, through api) and
// sends the browser to GET /signin/session?code=… That page changes nothing: it answers a form that
// submits itself (a Continue button without script) to POST /signin/session, which is Origin-checked
// as every sign-in post is, trades the code at the agent's Account for a browser session, sets the
// page cookie and goes on to the code's `next`. The code is the only thing that crosses the browser,
// never the token; both answers keep it out of a Referer and out of any cache, and load nothing from
// elsewhere. A used, expired or stopped code goes to /signin, which says so.
import { HttpError } from "@githost/lib/http-error";
import * as Credential from "../credential/credential.ts";
import type * as Service from "../service/service.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import { signService } from "../sign.ts";
import * as SignInFlow from "./signin-flow.ts";
import { randomToken } from "./seal.ts";

/** Where a refused code is said to be. */
const REFUSED = "/signin?error=" + ("agent_code" satisfies Service.SignInError);

/** A code's text is shorter than this; anything longer is junk. */
const MAX_CODE = 200;

/**
 * The headers both answers carry: never cached, never framed, and the code never in a Referer that
 * leaves this site. The form page is `same-origin`, not `no-referrer`: under `no-referrer` a browser
 * posts the page's own form with `Origin: null` (Chrome and WebKit, measured), which the Origin check
 * refuses, so no agent could sign in. Under `same-origin` the post carries this site's Origin, and
 * the page's address (with the code) goes only to this site, which is spending the code anyway.
 */
function guarded(
  headers: Headers,
  referrer: "same-origin" | "no-referrer",
): Headers {
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", referrer);
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/** The code a request names, when it has a code's shape; undefined otherwise. */
function codeOf(text: string | null): string | undefined {
  if (text === null || text === "" || text.length > MAX_CODE) return undefined;
  return Credential.parse(text)?.kind === "b" ? text : undefined;
}

/**
 * GET /signin/session?code=: the form that signs this browser in, submitted by its own script (its
 * nonce the only script the page may run) or by its Continue button. Nothing is read or changed
 * here: a code that isn't one goes to /signin's error at once.
 */
function page(request: Request): Response {
  const code = codeOf(new URL(request.url).searchParams.get("code"));
  if (code === undefined) return SignInFlow.redirect(REFUSED);
  const nonce = randomToken();
  const body =
    "<!doctype html>\n" +
    '<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    "<title>Signing in · githost</title></head>" +
    '<body><form method="post" action="/signin/session">' +
    '<input type="hidden" name="code" value="' +
    escapeHtml(code) +
    '"><p>Signing this browser in as an agent.</p>' +
    '<button type="submit">Continue</button></form>' +
    '<script nonce="' +
    nonce +
    '">document.forms[0].submit();</script></body></html>\n';
  return new Response(body, {
    status: 200,
    headers: guarded(
      new Headers({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'nonce-" +
          nonce +
          "'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      }),
      "same-origin",
    ),
  });
}

/**
 * POST /signin/session {code}: from this site's own page only (Origin, as every sign-in post); the
 * code traded at its agent's Account (1) for a browser session, whose cookie is set, and the browser
 * on to the code's `next`. A refused code, or a post from elsewhere, goes to /signin's error and
 * sets nothing.
 */
async function signIn(
  access: SignInFlow.FlowAccess,
  request: Request,
): Promise<Response> {
  const origin = SignInFlow.originOf(access.env);
  if (!SignInFlow.sameOrigin(request, origin))
    return SignInFlow.redirect(
      "/signin?error=" + ("cross_site" satisfies Service.SignInError),
    );
  const code = codeOf((await SignInFlow.form(request)).get("code"));
  const parsed = code === undefined ? undefined : Credential.parse(code);
  if (code === undefined || parsed === undefined)
    return SignInFlow.redirect(REFUSED);
  const token = await signService({
    keys: access.env.SERVICE_KEYS,
    purpose: "sign-in",
    aud: ["auth"],
    acting: { for: parsed.accountId },
    rid: access.rid,
  });
  let opened: Credential.BrowserOpened;
  try {
    opened = await CredentialClient.openBrowser(
      { AccountDomain: access.env.AccountDomain, token },
      { accountId: parsed.accountId },
      { code },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return SignInFlow.redirect(REFUSED);
    throw error;
  }
  const cookie = SignInFlow.setCookie(
    SignInFlow.SESSION_COOKIE,
    opened.token,
    origin,
    (opened.expiresAt - access.now) / 1000,
    "/",
  );
  const answer = SignInFlow.redirect(SignInFlow.safeNext(opened.next), [
    cookie,
  ]);
  guarded(answer.headers, "no-referrer");
  return answer;
}

export { page, signIn };
