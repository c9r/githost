// The browser side of signing in with a provider (docs/selfhost/signin.md):
//
//   POST /signin/<provider>            start: a signed flow cookie (state, nonce, PKCE verifier,
//                                      intent), then a redirect to the provider
//   GET  /signin/<provider>/callback   the provider's answer: check state against the cookie,
//                                      exchange the code, verify who it is, then sign in, link,
//                                      or ask a new person for a username
//   POST /signin/join                  a new person's chosen username: make the account, sign in
//   GET  /signin/link?code=…           an administrator's one-time sign-in link for an existing
//                                      person: the code into a cookie, on to /signin/link
//
// Intents: "signin"; "link" (a signed-in person adds an identity); "claim" (the first
// administrator, with the setup command's one-time code); "account" (an existing person, with a
// sign-in link: the identity is linked to their account, whatever the join policy). Only "link"
// ever runs for someone signed in: any other start or answer for a signed-in browser goes to
// /signin, which says who they are. Every page these redirect to is the web UI's. Subrequests per
// request are fixed: start ≤ 3 (the rate limiter; discovery when not cached; a session check when
// there's a session cookie), link GET 2 (the rate limiter, the Registry), callback ≤ 7 (token,
// discovery, JWKS or GitHub's user and emails; a session check when there's a session cookie; the
// Registry; the Account DO), join ≤ 5 (a session check when there's a session cookie; the rate limiter, then the Registry, Account
// create and session, or the web UI's "too many" page).

import { validLogin } from "../accounts/names";
import { SESSION_MS } from "../accounts/tokens";
import { authenticate } from "../auth/authorize";
import {
  cookie,
  HOST_SESSION_COOKIE,
  SESSION_COOKIE,
} from "../auth/credentials";
import {
  type Env,
  configuredOrigin,
  publicOrigin,
  registry,
  timingSafeEqual,
  accountStub,
  accountStubByLogin,
} from "../env";
import {
  type External,
  authorizeUrl,
  githubCallback,
  oidcCallback,
  SignInError,
} from "./oidc";
import {
  callbackUrl,
  type Provider,
  provider,
  type ProviderId,
} from "./providers";
import { safeNext } from "./next";
import { registryWrite, signinUnchanged } from "../registry-client";
import type { SignInResolved } from "../registry";
import { randomToken, seal, sha256b64url, unseal } from "./seal";

const FLOW_COOKIE = "githost_signin";
const JOIN_COOKIE = "githost_join";
/** The claim link's code, moved out of the URL (GET /signin/claim?code=…) until the claim starts. */
const CLAIM_COOKIE = "githost_claim";
const CLAIM_MS = 30 * 60 * 1000;
/** A sign-in link's code, moved out of the URL the same way (GET /signin/link?code=…). */
const LINK_COOKIE = "githost_link";
/** A sign-in at the provider must finish within this. */
const FLOW_MS = 10 * 60_000;
/** Choosing a username must finish within this. */
const JOIN_MS = 15 * 60_000;

type Intent = "signin" | "link" | "claim" | "account";
interface Flow extends Record<string, unknown> {
  p: ProviderId;
  s: string;
  n: string;
  v: string;
  i: Intent;
  /** link: the signed-in login the identity is for. */
  l?: string | undefined;
  /** claim: the hash of the claim code it started with (checked again against the current one). */
  c?: string | undefined;
  /** account: the hash of the sign-in link's code. */
  k?: string | undefined;
  x: string;
}
interface Pending extends Record<string, unknown> {
  ext: External;
  /** The claim code's hash, for the first administrator; null otherwise (this cookie's JSON wire). */
  claim: string | null;
  x: string;
}

/** Shortest ADMIN_CLAIM accepted (setup makes 43 base64url characters): shorter ones don't claim. */
const MIN_CLAIM = 32;

/** Is `hash` the hash of the claim code configured now? (Rotating or removing it stops a claim in progress.) */
async function claimCurrent(
  env: Env,
  hash: string | undefined,
): Promise<boolean> {
  const c = env.ADMIN_CLAIM ?? "";
  return (
    hash !== undefined &&
    hash !== "" &&
    c.length >= MIN_CLAIM &&
    timingSafeEqual(hash, await sha256b64url(c))
  );
}

const PATH = /^\/signin\/(github|google|oidc)(\/callback)?$/;

/** Is this a request the sign-in flow handles (else it's the web UI's)? */
export function isSignInFlow(
  method: string,
  path: string,
  query?: URLSearchParams,
): boolean {
  const m = PATH.exec(path);
  if (m !== null)
    return m[2] !== undefined ? method === "GET" : method === "POST";
  if (method === "GET" && (path === "/signin/claim" || path === "/signin/link"))
    return query?.has("code") === true;
  return method === "POST" && path === "/signin/join";
}

/**
 * GET /signin/claim?code=…, the link the setup command prints: the code goes into a short-lived
 * HttpOnly cookie and the browser on to a clean /signin/claim, so it stays out of history, logs
 * and any Referer the page could send. Nothing is checked here (the start does that).
 */
function claimLink(url: URL, origin: string): Response {
  const code = (url.searchParams.get("code") ?? "").slice(0, 200);
  return redirect("/signin/claim", [
    code !== ""
      ? setCookie(
          CLAIM_COOKIE,
          encodeURIComponent(code),
          origin,
          CLAIM_MS / 1000,
        )
      : clearCookie(CLAIM_COOKIE, origin),
  ]);
}

/**
 * GET /signin/link?code=…, an administrator's one-time sign-in link (POST /api/admin/signin/links):
 * like the claim link, the code goes into a short-lived HttpOnly cookie and the browser on to a
 * clean /signin/link, which names the account it signs in to (or says the link is no good).
 */
async function signInLink(
  req: Request,
  env: Env,
  url: URL,
  origin: string,
): Promise<Response> {
  if (!(await allowed(env, `signin:${clientIp(req)}`)))
    return redirect(errorPage("account", "busy"));
  const code = (url.searchParams.get("code") ?? "").slice(0, 200);
  const l =
    code !== ""
      ? await registry(env).signinPeekLink({ hash: await sha256b64url(code) })
      : undefined;
  if (l === undefined)
    return redirect(errorPage("account", "link"), [
      clearCookie(LINK_COOKIE, origin),
    ]);
  return redirect(`/signin/link?for=${encodeURIComponent(l.login)}`, [
    setCookie(
      LINK_COOKIE,
      encodeURIComponent(code),
      origin,
      Math.min(CLAIM_MS, l.expiresAt - Date.now()) / 1000,
    ),
  ]);
}

export { safeNext };

const secure = (origin: string) =>
  origin.startsWith("https:") ? "; Secure" : "";

function redirect(to: string, cookies: string[] = []): Response {
  const h = new Headers({
    location: to,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(null, { status: 303, headers: h });
}

// Over https every cookie here carries the __Host- prefix (Secure, Path=/, no Domain: no other host
// can set or shadow it); plain http (local development) keeps the plain name and Path=/signin.
const https = (origin: string) => origin.startsWith("https:");
const cookieName = (name: string, origin: string) =>
  !https(origin)
    ? name
    : name === SESSION_COOKIE
      ? HOST_SESSION_COOKIE
      : `__Host-${name}`;
const cookiePath = (origin: string, path: string) =>
  https(origin) ? "/" : path;
const setCookie = (
  name: string,
  value: string,
  origin: string,
  maxAgeS: number,
  path = "/signin",
) =>
  `${cookieName(name, origin)}=${value}; HttpOnly; SameSite=Lax; Path=${cookiePath(origin, path)}; Max-Age=${maxAgeS}${secure(origin)}`;
const clearCookie = (name: string, origin: string, path = "/signin") =>
  `${cookieName(name, origin)}=; HttpOnly; SameSite=Lax; Path=${cookiePath(origin, path)}; Max-Age=0${secure(origin)}`;
const readCookie = (
  req: Request,
  name: string,
  origin: string,
): string | undefined => cookie(req, cookieName(name, origin)) ?? undefined;
function codeFromCookie(req: Request, name: string, origin: string): string {
  try {
    return decodeURIComponent(readCookie(req, name, origin) ?? "");
  } catch {
    return "";
  }
}

/** Where each intent's errors are shown. */
const errorPage = (i: Intent, code: string, extra = "") =>
  (i === "link"
    ? "/settings/sign-in"
    : i === "claim"
      ? "/signin/claim"
      : i === "account"
        ? "/signin/link"
        : "/signin") + `?error=${encodeURIComponent(code)}${extra}`;

/** POSTs come from our own pages only (a page on another site can't start a flow as you). */
/**
 * Who this browser is signed in as, by its session cookie; null without one (no call made then:
 * the common case, a signed-out start or callback, costs nothing).
 */
async function signedInAs(env: Env, req: Request): Promise<string | null> {
  if (
    (cookie(req, HOST_SESSION_COOKIE) ?? cookie(req, SESSION_COOKIE)) === null
  )
    return null;
  const a = await authenticate(env, req);
  return a.viaCookie && a.account !== null ? a.account.login : null;
}

/** A session for the person a sign-in resolved to, by the login the Registry answered. */
function sessionFor(env: Env, login: string, admin: boolean) {
  return accountStubByLogin(env, login).openSession({ admin });
}

function sameOrigin(req: Request, origin: string, url: URL): boolean {
  // An empty header counts as none, as it always has.
  const o = req.headers.get("origin") ?? "";
  if (o !== "") return o === origin || o === url.origin;
  const site = req.headers.get("sec-fetch-site") ?? "";
  if (site !== "") return site !== "cross-site";
  // Neither header (old browsers): the Referer must be ours.
  const ref = req.headers.get("referer") ?? "";
  try {
    return (
      ref !== "" &&
      (new URL(ref).origin === origin || new URL(ref).origin === url.origin)
    );
  } catch {
    return false;
  }
}

async function form(req: Request): Promise<URLSearchParams> {
  const t = req.headers.get("content-type") ?? "";
  if (!t.startsWith("application/x-www-form-urlencoded"))
    return new URLSearchParams();
  const body = await req.text();
  return new URLSearchParams(body.length > 10_000 ? "" : body);
}

export async function signInFlow(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const origin = publicOrigin(env, url);
  const secret = env.AUTH_SECRET ?? "";
  if (url.pathname === "/signin/join")
    return join(req, env, url, origin, secret);
  if (url.pathname === "/signin/claim") return claimLink(url, origin);
  if (url.pathname === "/signin/link") return signInLink(req, env, url, origin);
  const m = PATH.exec(url.pathname)!;
  const id = m[1] as ProviderId;
  const p = secret !== "" ? provider(env, id) : undefined;
  if (m[2] === undefined) return start(req, env, url, origin, secret, p, id);
  return callback(req, env, url, origin, secret, p, id);
}

async function start(
  req: Request,
  env: Env,
  url: URL,
  origin: string,
  secret: string,
  p: Provider | undefined,
  id: ProviderId,
): Promise<Response> {
  const f = await form(req);
  const asked = f.get("intent");
  const intent: Intent =
    asked === "link" || asked === "claim" || asked === "account"
      ? asked
      : "signin";
  const next = safeNext(f.get("next"));
  if (!sameOrigin(req, origin, url))
    return redirect(errorPage(intent, "cross_site"));
  // The provider sends the browser back to PUBLIC_ORIGIN, so a flow started at any other address
  // (127.0.0.1 for localhost, say) would lose its cookie there and fail as "state". Say so up front,
  // at the instance's own address. (The browser's Origin, not the request's URL: a proxy may rewrite
  // that.)
  const from = req.headers.get("origin") ?? "";
  if (
    from !== "" &&
    from !== "null" &&
    from !== origin &&
    configuredOrigin(env) !== undefined
  )
    return redirect(origin + errorPage(intent, "host"));
  if (p === undefined) return redirect(errorPage(intent, "disabled"));
  let login: string | undefined;
  if (intent === "link") {
    const a = await authenticate(env, req);
    if (!a.viaCookie || a.account === null || a.account.type !== "User")
      return redirect(
        `/signin?next=${encodeURIComponent("/settings/sign-in")}`,
      );
    login = a.account.login;
  } else if ((await signedInAs(env, req)) !== null) {
    // Signed in already: there's no sign-in to do (the owner, 2026-12-14). Connecting another
    // provider is Settings → Sign-in methods (intent link) and nothing else; /signin says who
    // they are and offers it.
    return redirect("/signin");
  }
  // Every instance may have strangers on it: starts are limited per address, like any anonymous
  // caller (the AnonLimiter binding, accounts/ratelimit.ts), so nobody can churn flows or guess claims.
  if (!(await allowed(env, `signin:${clientIp(req)}`)))
    return redirect(errorPage(intent, "busy"));
  let claimHash: string | undefined;
  if (intent === "claim") {
    // The code comes from the claim cookie (the link's GET moved it there), or from the form.
    const formCode = f.get("code") ?? "";
    claimHash = await sha256b64url(
      formCode !== "" ? formCode : codeFromCookie(req, CLAIM_COOKIE, origin),
    );
    if (!(await claimCurrent(env, claimHash)))
      return redirect(errorPage("claim", "code"));
  }
  // The sign-in link's code, from its cookie: checked (and used up) when the provider answers.
  let linkHash: string | undefined;
  if (intent === "account") {
    const code = codeFromCookie(req, LINK_COOKIE, origin);
    if (code === "") return redirect(errorPage("account", "link"));
    linkHash = await sha256b64url(code);
  }
  const flow: Flow = {
    p: id,
    s: randomToken(),
    n: randomToken(),
    v: randomToken(),
    i: intent,
    x: next,
    ...(login !== undefined && login !== "" ? { l: login } : {}),
    ...(claimHash !== undefined ? { c: claimHash } : {}),
    ...(linkHash !== undefined ? { k: linkHash } : {}),
  };
  let to: string;
  try {
    to = await authorizeUrl(p, {
      redirectUri: callbackUrl(origin, id),
      state: flow.s,
      nonce: flow.n,
      challenge: await sha256b64url(flow.v),
    });
  } catch (e) {
    console.warn(`signin ${id}: ${(e as Error).message}`);
    return redirect(errorPage(intent, "provider"));
  }
  return redirect(to, [
    setCookie(
      FLOW_COOKIE,
      await seal(secret, "flow", flow, FLOW_MS),
      origin,
      FLOW_MS / 1000,
    ),
  ]);
}

async function callback(
  req: Request,
  env: Env,
  url: URL,
  origin: string,
  secret: string,
  p: Provider | undefined,
  id: ProviderId,
): Promise<Response> {
  const q = url.searchParams;
  // The flow cookie is single-use: cleared whatever happens next.
  const done = clearCookie(FLOW_COOKIE, origin);
  const flow =
    secret !== ""
      ? await unseal<Flow>(secret, "flow", readCookie(req, FLOW_COOKIE, origin))
      : undefined;
  const state = q.get("state") ?? "";
  if (
    flow === undefined ||
    flow.p !== id ||
    state === "" ||
    !timingSafeEqual(state, flow.s)
  )
    return redirect(errorPage("signin", "state"), [done]);
  const intent = flow.i;
  if (p === undefined) return redirect(errorPage(intent, "disabled"), [done]);
  const error = q.get("error") ?? "";
  if (error !== "")
    return redirect(
      errorPage(intent, error === "access_denied" ? "denied" : "provider"),
      [done],
    );
  const code = q.get("code") ?? "";
  if (code === "" || code.length > 2000)
    return redirect(errorPage(intent, "code"), [done]);

  let ext: External;
  try {
    const o = { code, redirectUri: callbackUrl(origin, id), verifier: flow.v };
    ext =
      p.kind === "github"
        ? await githubCallback(p, o)
        : await oidcCallback(p, { ...o, nonce: flow.n });
  } catch (e) {
    const c = e instanceof SignInError ? e.code : "provider";
    console.warn(`signin ${id}: ${(e as Error).message}`);
    return redirect(errorPage(intent, c), [done]);
  }

  if (intent === "link") {
    const a = await authenticate(env, req);
    if (!a.viaCookie || a.account === null || a.account.login !== flow.l)
      return redirect(errorPage("link", "session"), [done]);
    const me = a.account.login;
    const r = await registryWrite(env, (g) => g.signinLink(me, ext));
    return redirect(
      r === "other"
        ? errorPage("link", "linked_other")
        : r === "full"
          ? errorPage("link", "linked_full")
          : `/settings/sign-in?linked=${id}`,
      [done],
    );
  }

  // Only a link from Settings connects an identity to someone signed in. Any other flow that comes
  // back to a signed-in browser (started in another tab before signing in, say) changes nothing:
  // no second sign-in, no link, and a sign-in link stays unused.
  if ((await signedInAs(env, req)) !== null) return redirect("/signin", [done]);

  if (intent === "account") {
    const r = await registryWrite(env, (g) =>
      g.signinUseLink({ hash: flow.k ?? "" }, ext),
    );
    if ("error" in r) return redirect(errorPage("account", r.error), [done]);
    const s = await sessionFor(env, r.login, r.claimed);
    if (s === null) return redirect(errorPage("account", "account"), [done]);
    return redirect(r.linked ? `/settings/sign-in?linked=${id}` : flow.x, [
      done,
      sessionCookie(s.session, origin),
      clearCookie(LINK_COOKIE, origin),
    ]);
  }

  const claim = intent === "claim";
  // A returning sign-in with nothing to record reads D1 alone: the Registry is written only when
  // something changes (a new identity, a claim, a day-old stamp, a new email).
  const known = claim ? undefined : await signinUnchanged(env.accounts, ext);
  // The claim code was checked at the start; again here, in case it was rotated or removed since.
  if (claim && !(await claimCurrent(env, flow.c)))
    return redirect(errorPage("claim", "code"), [done]);
  const r: SignInResolved =
    known !== undefined
      ? { login: known, claimed: false }
      : await registryWrite(env, (g) => g.signinResolve(ext, { claim }));
  if (r.login !== null) {
    if (claim && !r.claimed)
      return redirect(errorPage("claim", "claimed"), [done]);
    const s = await sessionFor(env, r.login, r.claimed);
    if (s === null) return redirect(errorPage(intent, "account"), [done]);
    return redirect(
      r.claimed ? "/settings/instance/sign-in?claimed=1" : flow.x,
      [
        done,
        sessionCookie(s.session, origin),
        ...(claim ? [clearCookie(CLAIM_COOKIE, origin)] : []),
      ],
    );
  }
  if (claim && !r.claimable)
    return redirect(errorPage("claim", "claimed"), [done]);
  if (!r.admit.ok)
    return redirect(refusedUrl(r.admit.reason, ext), [
      done,
      ...staleSession(req, origin),
    ]);
  // A new person: choose a username, then join (POST /signin/join).
  // Only what joining needs, bounded so the cookie stays well under browsers' 4 KB.
  const pending: Pending = {
    ext: {
      ...ext,
      name: ext.name.slice(0, 100),
      suggest: ext.suggest.slice(0, 39),
      emails: ext.emails.slice(0, 5),
    },
    claim: claim ? flow.c! : null,
    x: flow.x,
  };
  const suggest = suggestLogin(ext.suggest);
  return redirect(usernameUrl(ext, suggest, claim), [
    done,
    // The pending cookie carries the claim's hash from here; the code itself is no longer needed.
    ...(claim ? [clearCookie(CLAIM_COOKIE, origin)] : []),
    setCookie(
      JOIN_COOKIE,
      await seal(secret, "join", pending, JOIN_MS),
      origin,
      JOIN_MS / 1000,
    ),
  ]);
}

async function join(
  req: Request,
  env: Env,
  url: URL,
  origin: string,
  secret: string,
): Promise<Response> {
  const pending =
    secret !== ""
      ? await unseal<Pending>(
          secret,
          "join",
          readCookie(req, JOIN_COOKIE, origin),
        )
      : undefined;
  if (pending === undefined) return redirect(errorPage("signin", "expired"));
  // The cookie's null (or an empty hash, which no claim makes) is no claim.
  const claimHash =
    pending.claim !== null && pending.claim !== "" ? pending.claim : undefined;
  if (!sameOrigin(req, origin, url))
    return redirect(errorPage("signin", "cross_site"));
  // Signed in since (in another tab): no second account, no second sign-in.
  if ((await signedInAs(env, req)) !== null) return redirect("/signin");
  const f = await form(req);
  const login = (f.get("login") ?? "").trim();
  const back = (error: string) =>
    usernameUrl(pending.ext, login, claimHash !== undefined, error);
  // Sign-ups are limited per address too (every attempt counts, valid or not). Each account also
  // needs an identity not yet linked, so this caps how fast one address can try. 429, with the username page saying to try again later;
  // the pending cookie stays, so resubmitting the form later works.
  if (!(await allowed(env, `signup:${clientIp(req)}`)))
    return busyJoin(env, origin, back("busy"));
  if (!validLogin(login)) return redirect(back("invalid"));
  if (claimHash !== undefined && !(await claimCurrent(env, claimHash)))
    return redirect(errorPage("claim", "code"), [
      clearCookie(JOIN_COOKIE, origin),
    ]);
  const r = await registryWrite(env, (g) =>
    g.signinJoin(login, pending.ext, { claim: claimHash !== undefined }),
  );
  if ("error" in r) {
    if (r.error === "taken") return redirect(back("taken"));
    const done = clearCookie(JOIN_COOKIE, origin);
    if (r.error === "claimed")
      return redirect(errorPage("claim", "claimed"), [done]);
    if (r.error === "linked")
      return redirect(errorPage("signin", "linked"), [done]);
    return redirect(refusedUrl(r.error, pending.ext), [
      done,
      ...staleSession(req, origin),
    ]);
  }
  const mine = accountStub(env, { id: r.id, login });
  await mine.create({
    id: r.id,
    login,
    type: "User",
    name: pending.ext.name.slice(0, 200),
    siteAdmin: r.admin,
  });
  const s = await mine.openSession();
  const done = clearCookie(JOIN_COOKIE, origin);
  if (s === null) return redirect(errorPage("signin", "account"), [done]);
  return redirect(
    r.admin ? "/settings/instance/sign-in?claimed=1" : pending.x,
    [done, sessionCookie(s.session, origin)],
  );
}

const clientIp = (req: Request) =>
  req.headers.get("cf-connecting-ip") ?? "local";

/** Under the per-address limit (AnonLimiter)? A limiter that fails lets the request through, as authorize.ts does. */
const allowed = (env: Env, key: string): Promise<boolean> =>
  env.AnonLimiter !== undefined
    ? env.AnonLimiter.limit({ key }).then(
        (r) => r.success,
        () => true,
      )
    : Promise.resolve(true);

/** The username page with its "too many" notice, as a 429 (one WebService call; a plain 429 without the web UI). */
async function busyJoin(
  env: Env,
  origin: string,
  path: string,
): Promise<Response> {
  const headers = {
    "content-type": "text/plain; charset=utf-8",
    "retry-after": "60",
    "cache-control": "no-store",
  };
  if (env.WebService === undefined)
    return new Response(
      "Too many sign-ups from here. Wait a minute, then try again.\n",
      { status: 429, headers },
    );
  const page = await env.WebService.fetch(new Request(new URL(path, origin)));
  const h = new Headers(page.headers);
  h.set("retry-after", "60");
  h.set("cache-control", "no-store");
  return new Response(page.body, { status: 429, headers: h });
}

/** Who the provider says this is, to show back to them: the verified email, else the provider's username. */
const shownAs = (ext: External) =>
  (ext.email ?? ext.emails[0] ?? ext.suggest).slice(0, 254);

/** The refusal page, naming the address refused (someone with several accounts knows which to switch). */
function refusedUrl(reason: string, ext: External): string {
  const q = new URLSearchParams({ reason, provider: ext.provider });
  const as =
    reason === "email_unverified" ? ext.suggest.slice(0, 254) : shownAs(ext);
  if (as !== "") q.set("as", as);
  return `/signin/refused?${q.toString()}`;
}

/** The username page: suggested login, who they signed in as, and an error if any. */
function usernameUrl(
  ext: External,
  login: string,
  claim: boolean,
  error?: string,
): string {
  const q = new URLSearchParams({ provider: ext.provider });
  if (login !== "") q.set("login", login.slice(0, 39));
  const as = shownAs(ext);
  if (as !== "") q.set("as", as);
  if (claim) q.set("claim", "1");
  if (error !== undefined) q.set("error", error);
  return `/signin/username?${q.toString()}`;
}

/**
 * A refusal reached here only after signedInAs found no one, so a session cookie the browser still
 * sends is stale: cleared, so the refusal page (which sends anyone with a session home, with no
 * call to ask) shows.
 */
const staleSession = (req: Request, origin: string): string[] =>
  (cookie(req, HOST_SESSION_COOKIE) ?? cookie(req, SESSION_COOKIE)) !== null
    ? [clearCookie(SESSION_COOKIE, origin, "/")]
    : [];
const sessionCookie = (session: string, origin: string) =>
  setCookie(SESSION_COOKIE, session, origin, SESSION_MS / 1000, "/");

/** A valid login made from what the provider suggests, or "" (the person types one). */
export function suggestLogin(s: string): string {
  const t = s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 39)
    .replace(/[._-]+$/, "");
  return validLogin(t) ? t : "";
}
