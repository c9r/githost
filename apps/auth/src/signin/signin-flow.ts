// The browser's side of signing in (routes.ts PUBLIC_ROUTES), on the apex by Cloudflare route, so
// auth's cookies are the apex's. auth renders no HTML: each route answers a 303 to a provider or to
// one of web's pages.
//
//   POST /signin/:provider            a start: the flow (state, nonce, PKCE verifier, intent, next)
//                                     sealed into a cookie, and the browser to the provider
//   GET  /signin/:provider/callback   the provider's answer: the state checked against the cookie,
//                                     the code exchanged, then a session, a link, or /join
//   POST /signin/join                 a new person's chosen login: the account made, then a session
//   GET  /signin/link?code=…          an administrator's one-time sign-in link: the code sealed into
//                                     a cookie, and the browser on to web's /join/link
//   POST /signin/out                  the session ended, and its cookie
//
// Intents: "signin"; "link" (a signed-in person adds an identity, from /settings/sign-in);
// "claim" (the first administrator, with the setup's code: a sealed claim cookie lets someone new
// past the join policy, and POST /signin/claim, signed in, takes it); and "account" (an existing
// person, with a sign-in link: the identity is linked to their account, whatever the join policy).
// Only "link" ever runs for someone signed in: any other start, answer or join that reaches a
// signed-in browser goes to /signin, which says who they are and offers Settings → Sign-in methods.
// Subrequests are fixed: a start ≤ 2 (the session, when there's a cookie; OIDC discovery), a
// callback ≤ 7 (the session, when there's a cookie; the provider ≤ 4; then the identity, or the
// link, in signin; and the account's session), a join ≤ 7 (the session, when there's a cookie;
// signin's admission, the directory's claim and its takeover, the identity, the account's POST /,
// its session), a link's GET 2 (signin, the directory), a sign-out 1.
import * as AccountClient from "../account/account-client.ts";
import type * as Account from "../account/account.ts";
import { validLogin } from "../account/names.ts";
import type { Env } from "../cloudflare.ts";
import * as Credential from "../credential/credential.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import type * as Service from "../service/service.ts";
import { signService } from "../sign.ts";
import { Conflict, reads } from "@githost/directory/d1";
import { createAccount, takeJoinClaim } from "@githost/directory/accounts";
import { accountsByIds } from "@githost/directory/read";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import { HttpError } from "@githost/lib/http-error";
import * as Oidc from "./oidc.ts";
import * as Providers from "./providers.ts";
import { randomToken, seal, sha256b64url, unseal } from "./seal.ts";
import * as SignInOps from "./signin-ops.ts";

const FLOW_COOKIE = "githost_signin";
const JOIN_COOKIE = "githost_join";
const SESSION_COOKIE = "githost_session";
/** A claim in progress: the code's hash, proven at the start, until the claim. */
const CLAIM_COOKIE = "githost_claim";
const CLAIM_MS = 30 * 60_000;
/** A sign-in link being followed: its code's hash, out of the URL, until the provider answers. */
const LINK_COOKIE = "githost_link";
const LINK_MS = 30 * 60_000;
/** A sign-in at the provider must finish within this. */
const FLOW_MS = 10 * 60_000;
/** Choosing a login must finish within this. */
const JOIN_MS = 15 * 60_000;
/** The most a form body may be. */
const MAX_FORM = 10_000;
/** The most a provider's code may be. */
const MAX_CODE = 2000;

type Intent = "signin" | "link" | "claim" | "account";

/** A sign-in between its start and its callback, as sealed. */
interface Flow {
  readonly provider: Service.Provider;
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly intent: Intent;
  /** link: the signed-in person the identity is for; null otherwise. */
  readonly accountId: number | null;
  /** account: the sign-in link's code hash; null otherwise. */
  readonly link: string | null;
  readonly next: string;
}

/** A new person between the callback and choosing a login, as sealed. */
interface Pending {
  readonly external: SignInOps.External;
  readonly next: string;
}

/** What every route here is handed. */
interface FlowAccess {
  readonly env: Env;
  readonly rid: string;
  readonly now: number;
}

// ---- where the browser goes

/** The public origin, without a trailing slash. */
const originOf = (env: Env): string => env.PUBLIC_ORIGIN.replace(/\/+$/, "");
const https = (origin: string): boolean => origin.startsWith("https:");

// C0 controls, DEL and the backslash: browsers drop or rewrite them, so "/\t/evil" would be "//evil".
const CONTROL_OR_BACKSLASH = new RegExp(
  "[" +
    String.fromCharCode(0) +
    "-" +
    String.fromCharCode(0x1f) +
    String.fromCharCode(0x7f) +
    "\\\\]",
);

/** Where to go after signing in: a path on this site, or "/". */
function safeNext(value: string | null): string {
  if (
    value === null ||
    value.length > 2000 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    CONTROL_OR_BACKSLASH.test(value)
  )
    return "/";
  try {
    const base = "https://githost.invalid";
    return new URL(value, base).origin === base ? value : "/";
  } catch {
    return "/";
  }
}

function redirect(to: string, cookies: readonly string[] = []): Response {
  const headers = new Headers({
    Location: to,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 303, headers });
}

/** Where each intent's errors are shown. */
const errorPage = (intent: Intent, code: Service.SignInError): string =>
  (intent === "link"
    ? "/settings/sign-in"
    : intent === "account"
      ? "/join/link"
      : "/signin") +
  "?error=" +
  encodeURIComponent(code);

// ---- cookies: over https each is __Host- (Secure, Path=/, no Domain: no other host can set or
// shadow it); plain http (local development) keeps the plain name, and the flow's stay on /signin,
// except the join and claim cookies, which web's /join reads the presence of (PAGE_PATH).

/** Where a cookie a page outside /signin asks about lives over plain http: everywhere, as over https. */
const PAGE_PATH = "/";

const cookieName = (name: string, origin: string): string =>
  https(origin) ? "__Host-" + name : name;

function setCookie(
  name: string,
  value: string,
  origin: string,
  maxAgeS: number,
  path = "/signin",
): string {
  return (
    cookieName(name, origin) +
    "=" +
    value +
    "; HttpOnly; SameSite=Lax; Path=" +
    (https(origin) ? "/" : path) +
    "; Max-Age=" +
    String(Math.max(0, Math.floor(maxAgeS))) +
    (https(origin) ? "; Secure" : "")
  );
}

const clearCookie = (name: string, origin: string, path = "/signin"): string =>
  setCookie(name, "", origin, 0, path);

function readCookie(
  request: Request,
  name: string,
  origin: string,
): string | undefined {
  const want = cookieName(name, origin);
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === want)
      return part.slice(at + 1).trim();
  }
  return undefined;
}

const sessionCookie = (
  opened: Credential.SessionOpened,
  origin: string,
  now: number,
): string =>
  setCookie(
    SESSION_COOKIE,
    opened.session,
    origin,
    opened.slides
      ? Credential.SESSION_COOKIE_S
      : (opened.expiresAt - now) / 1000,
    "/",
  );

// ---- requests

/** POSTs come from our own pages only: a page on another site can't start a flow as you. */
function sameOrigin(request: Request, origin: string): boolean {
  const from = request.headers.get("Origin") ?? "";
  if (from !== "") return from === origin;
  const site = request.headers.get("Sec-Fetch-Site") ?? "";
  if (site !== "") return site !== "cross-site";
  // Neither header (old browsers): the Referer must be ours.
  const referer = request.headers.get("Referer") ?? "";
  try {
    return referer !== "" && new URL(referer).origin === origin;
  } catch {
    return false;
  }
}

async function form(request: Request): Promise<URLSearchParams> {
  const type = request.headers.get("Content-Type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded"))
    return new URLSearchParams();
  const body = await request.text();
  return new URLSearchParams(body.length > MAX_FORM ? "" : body);
}

/** Constant-time string comparison. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The person a browser is signed in as, and whether they signed in themselves (not with a token). */
interface SessionPerson {
  readonly accountId: number;
  readonly signedIn: boolean;
}

/**
 * The person signed in with this request's session cookie, verified at their account (1
 * subrequest); undefined for no cookie, a cookie that doesn't verify, or one that isn't a person's
 * web session.
 */
async function sessionPerson(
  access: FlowAccess,
  request: Request,
): Promise<SessionPerson | undefined> {
  const token = readCookie(request, SESSION_COOKIE, originOf(access.env));
  const parsed = token === undefined ? null : Credential.verifiable(token);
  if (token === undefined || parsed === null) return undefined;
  try {
    const verified = await CredentialClient.verifyCredential(
      { AccountDomain: access.env.AccountDomain, token },
      { accountId: parsed.accountId },
      { aud: ["auth"], rid: access.rid, meter: null },
    );
    return verified.kind === "s" && verified.principal.type === "User"
      ? {
          accountId: verified.principal.accountId,
          signedIn: verified.viewer?.signedIn === true,
        }
      : undefined;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return undefined;
    throw error;
  }
}

/** A web session at the person's account (1 subrequest); undefined when it can't sign in. */
async function openSession(
  access: FlowAccess,
  ref: Account.Ref,
): Promise<Credential.SessionOpened | undefined> {
  const token = await signService({
    keys: access.env.SERVICE_KEYS,
    purpose: "sign-in",
    aud: ["auth"],
    acting: { for: ref.accountId },
    rid: access.rid,
  });
  try {
    return await CredentialClient.openOidcSession(
      { AccountDomain: access.env.AccountDomain, token },
      ref,
    );
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return undefined;
    throw error;
  }
}

// ---- seals

function parseFlow(value: Readonly<Record<string, unknown>>): Flow | undefined {
  const { provider, state, nonce, verifier, intent, accountId, link, next } =
    value;
  const id = Providers.PROVIDERS.find((p) => p === provider);
  if (
    id === undefined ||
    typeof state !== "string" ||
    typeof nonce !== "string" ||
    typeof verifier !== "string" ||
    (intent !== "signin" &&
      intent !== "link" &&
      intent !== "claim" &&
      intent !== "account") ||
    (accountId !== null && typeof accountId !== "number") ||
    (link !== null && typeof link !== "string") ||
    typeof next !== "string"
  )
    return undefined;
  return {
    provider: id,
    state,
    nonce,
    verifier,
    intent,
    accountId,
    link,
    next,
  };
}

const strings = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const items: unknown[] = value;
  return items.every((v) => typeof v === "string")
    ? items.flatMap((v) => (typeof v === "string" ? [v] : []))
    : undefined;
};

function parsePending(
  value: Readonly<Record<string, unknown>>,
): Pending | undefined {
  const { external, next } = value;
  if (
    typeof external !== "object" ||
    external === null ||
    typeof next !== "string"
  )
    return undefined;
  const get = (key: string): unknown => Reflect.get(external, key);
  const provider = Providers.PROVIDERS.find((p) => p === get("provider"));
  const issuer = get("issuer");
  const subject = get("subject");
  const email = get("email");
  const emails = strings(get("emails"));
  const name = get("name");
  const suggest = get("suggest");
  if (
    provider === undefined ||
    typeof issuer !== "string" ||
    typeof subject !== "string" ||
    (email !== null && typeof email !== "string") ||
    emails === undefined ||
    typeof name !== "string" ||
    typeof suggest !== "string"
  )
    return undefined;
  return {
    external: { provider, issuer, subject, email, emails, name, suggest },
    next,
  };
}

// ---- pages a new person sees

/** Who the provider says this is, to show back to them: the verified email, else the provider's name for them. */
const shownAs = (external: SignInOps.External): string =>
  (external.email ?? external.emails[0] ?? external.suggest).slice(0, 254);

/** The refusal page, naming the address refused (someone with several accounts knows which to switch). */
function refusedUrl(
  reason: SignInOps.Refusal,
  external: SignInOps.External,
): string {
  const q = new URLSearchParams({ reason, provider: external.provider });
  const as =
    reason === "email_unverified"
      ? external.suggest.slice(0, 254)
      : shownAs(external);
  if (as !== "") q.set("as", as);
  return "/join/refused?" + q.toString();
}

/** The join page: the login suggested or typed, who they signed in as, and an error if any. */
function joinUrl(
  external: SignInOps.External,
  login: string,
  error: Service.JoinError | null,
): string {
  const q = new URLSearchParams({ provider: external.provider });
  if (login !== "") q.set("login", login.slice(0, 39));
  const as = shownAs(external);
  if (as !== "") q.set("as", as);
  if (error !== null) q.set("error", error);
  return "/join?" + q.toString();
}

/** A valid login made from what the provider suggests, or "" (the person types one). */
function suggestLogin(suggest: string): string {
  const login = suggest
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, 39)
    .replace(/-$/, "");
  return validLogin(login) ? login : "";
}

/** The shortest ADMIN_CLAIM that claims (setup makes 43 base64url characters). */
const MIN_CLAIM = 32;

/** Is `hash` the hash of the claim code configured now? Compared in constant time. */
async function claimHash(env: Env, hash: string): Promise<boolean> {
  const configured = env.ADMIN_CLAIM ?? "";
  return (
    hash !== "" &&
    configured.length >= MIN_CLAIM &&
    same(hash, await sha256b64url(configured))
  );
}

const claimPage = (code: Service.ClaimError): string =>
  "/join/claim?error=" + encodeURIComponent(code);

/** The claim cookie's code hash, when it's the code configured now. */
async function claimInProgress(
  access: FlowAccess,
  request: Request,
): Promise<string | undefined> {
  const sealed = await unseal(
    access.env.AUTH_SEAL_KEYS,
    "claim",
    readCookie(request, CLAIM_COOKIE, originOf(access.env)),
    access.now,
  );
  const hash = sealed?.["hash"];
  return typeof hash === "string" && (await claimHash(access.env, hash))
    ? hash
    : undefined;
}

/** The sign-in link cookie's code hash, or null (the link itself is checked when it's used). */
async function linkInProgress(
  access: FlowAccess,
  request: Request,
): Promise<string | null> {
  const sealed = await unseal(
    access.env.AUTH_SEAL_KEYS,
    "link",
    readCookie(request, LINK_COOKIE, originOf(access.env)),
    access.now,
  );
  const hash = sealed?.["hash"];
  return typeof hash === "string" && hash !== "" ? hash : null;
}

// ---- the routes

/**
 * GET /signin/link?code=…: an administrator's one-time sign-in link (POST /service/signin/links).
 * As with the claim, the code leaves the URL at once: its hash is sealed into a short-lived cookie,
 * and the browser goes on to web's /join/link, which names the account and offers the providers
 * (each starts with intent=account), or says the link is no good. The link is checked here (signin,
 * 1) and its person named (the directory, 1); it's used up only when a provider answers.
 */
async function followLink(
  access: FlowAccess,
  request: Request,
): Promise<Response> {
  const { env, now } = access;
  const origin = originOf(env);
  const code = (new URL(request.url).searchParams.get("code") ?? "").slice(
    0,
    200,
  );
  const hash = code === "" ? "" : await sha256b64url(code);
  const link =
    hash === ""
      ? undefined
      : await SignInOps.liveLink(reads(env.signin), hash, now);
  const accounts =
    link === undefined
      ? undefined
      : await accountsByIds(reads(env.directory), [link.account_id]);
  const person =
    link === undefined ? undefined : accounts?.get(link.account_id);
  if (link === undefined || person === undefined)
    return redirect(errorPage("account", "link"), [
      clearCookie(LINK_COOKIE, origin),
    ]);
  const ms = Math.min(LINK_MS, link.expires_at - now);
  return redirect("/join/link?for=" + encodeURIComponent(person.login), [
    setCookie(
      LINK_COOKIE,
      await seal(env.AUTH_SEAL_KEYS, "link", { hash }, ms, now),
      origin,
      ms / 1000,
    ),
  ]);
}

/** POST /signin/:provider: start a sign-in, or a link. */
async function start(
  access: FlowAccess,
  request: Request,
  provider: Providers.Provider,
): Promise<Response> {
  const { env, now } = access;
  const origin = originOf(env);
  const fields = await form(request);
  const asked = fields.get("intent");
  const intent: Intent =
    asked === "link" || asked === "claim" || asked === "account"
      ? asked
      : "signin";
  const next =
    intent === "claim" ? "/join/claim" : safeNext(fields.get("next"));
  if (!sameOrigin(request, origin)) {
    // Started at another address of this instance (127.0.0.1 for localhost, say): the provider
    // answers at the public origin, where this browser has no flow cookie, so it would fail as
    // "state". Say so at the instance's own address instead.
    const from = request.headers.get("Origin") ?? "";
    return from !== "" && from === new URL(request.url).origin
      ? redirect(origin + errorPage(intent, "host"))
      : redirect(errorPage(intent, "cross_site"));
  }
  // Signed in already: there's nothing to sign in to. Connecting another provider is Settings →
  // Sign-in methods (intent link) and nothing else; /signin says who they are and offers it.
  if (intent !== "link" && (await sessionPerson(access, request)) !== undefined)
    return redirect("/signin");
  const cookies: string[] = [];
  if (intent === "claim") {
    const hash = await sha256b64url((fields.get("code") ?? "").trim());
    if (!(await claimHash(env, hash))) return redirect(claimPage("code"));
    cookies.push(
      setCookie(
        CLAIM_COOKIE,
        await seal(env.AUTH_SEAL_KEYS, "claim", { hash }, CLAIM_MS, now),
        origin,
        CLAIM_MS / 1000,
        PAGE_PATH,
      ),
    );
  }
  // The sign-in link's code hash, from its cookie: used (and used up) when the provider answers.
  let link: string | null = null;
  if (intent === "account") {
    link = await linkInProgress(access, request);
    if (link === null) return redirect(errorPage("account", "link"));
  }
  let accountId: number | null = null;
  if (intent === "link") {
    const person = await sessionPerson(access, request);
    if (person === undefined)
      return redirect(
        "/signin?next=" + encodeURIComponent("/settings/sign-in"),
      );
    if (!person.signedIn) return redirect(errorPage("link", "token_session"));
    accountId = person.accountId;
  }
  const flow: Flow = {
    provider: provider.provider,
    state: randomToken(),
    nonce: randomToken(),
    verifier: randomToken(),
    intent,
    accountId,
    link,
    next,
  };
  let to: string;
  try {
    to = await Oidc.authorizeUrl(provider, {
      redirectUri: Providers.callbackUrl(origin, provider.provider),
      state: flow.state,
      nonce: flow.nonce,
      challenge: await sha256b64url(flow.verifier),
      now,
    });
  } catch (error) {
    if (!(error instanceof Oidc.SignInError)) throw error;
    console.warn("signin " + provider.provider + ": " + error.message);
    return redirect(errorPage(intent, "provider"));
  }
  return redirect(to, [
    ...cookies,
    setCookie(
      FLOW_COOKIE,
      await seal(env.AUTH_SEAL_KEYS, "flow", { ...flow }, FLOW_MS, now),
      origin,
      FLOW_MS / 1000,
    ),
  ]);
}

/** GET /signin/:provider/callback: the provider's answer. */
async function callback(
  access: FlowAccess,
  request: Request,
  provider: Providers.Provider,
): Promise<Response> {
  const { env, now } = access;
  const origin = originOf(env);
  const q = new URL(request.url).searchParams;
  // The flow cookie is single-use: cleared whatever happens next.
  const done = clearCookie(FLOW_COOKIE, origin);
  const sealed = await unseal(
    env.AUTH_SEAL_KEYS,
    "flow",
    readCookie(request, FLOW_COOKIE, origin),
    now,
  );
  const flow = sealed === undefined ? undefined : parseFlow(sealed);
  const state = q.get("state") ?? "";
  if (
    flow === undefined ||
    flow.provider !== provider.provider ||
    state === "" ||
    !same(state, flow.state)
  )
    return redirect(errorPage("signin", "state"), [done]);
  const { intent } = flow;
  // Only a link from Settings connects an identity to someone signed in. Any other flow that comes
  // back to a signed-in browser (started in another tab before signing in, say) changes nothing:
  // no second sign-in, no link, and a sign-in link stays unused.
  if (intent !== "link" && (await sessionPerson(access, request)) !== undefined)
    return redirect("/signin", [done]);
  const error = q.get("error") ?? "";
  if (error !== "")
    return redirect(
      errorPage(intent, error === "access_denied" ? "denied" : "provider"),
      [done],
    );
  const code = q.get("code") ?? "";
  if (code === "" || code.length > MAX_CODE)
    return redirect(errorPage(intent, "code"), [done]);

  let external: SignInOps.External;
  try {
    external = await Oidc.finish(provider, {
      code,
      redirectUri: Providers.callbackUrl(origin, provider.provider),
      verifier: flow.verifier,
      nonce: flow.nonce,
      now,
    });
  } catch (failure) {
    if (!(failure instanceof Oidc.SignInError)) throw failure;
    console.warn("signin " + provider.provider + ": " + failure.message);
    return redirect(errorPage(intent, failure.code), [done]);
  }

  const signin = reads(env.signin);
  if (intent === "link") {
    const person = await sessionPerson(access, request);
    if (person === undefined || person.accountId !== flow.accountId)
      return redirect(errorPage("link", "session"), [done]);
    // Again here: the browser may hold another of their sessions by now.
    if (!person.signedIn)
      return redirect(errorPage("link", "token_session"), [done]);
    const refused = await SignInOps.link(
      signin,
      person.accountId,
      external,
      now,
    );
    return redirect(
      refused === null
        ? "/settings/sign-in?linked=" + provider.provider
        : errorPage("link", refused),
      [done],
    );
  }

  if (intent === "account") {
    const used = await SignInOps.useLink(
      signin,
      flow.link ?? "",
      external,
      now,
    );
    if ("refused" in used)
      return redirect(errorPage("account", used.refused), [done]);
    const opened = await openSession(access, { accountId: used.accountId });
    if (opened === undefined)
      return redirect(errorPage("account", "account"), [done]);
    return redirect(
      used.linked ? "/settings/sign-in?linked=" + provider.provider : flow.next,
      [
        done,
        sessionCookie(opened, origin, now),
        clearCookie(LINK_COOKIE, origin),
      ],
    );
  }

  const accountId = await SignInOps.lookup(signin, external, now);
  if (accountId !== undefined) {
    const opened = await openSession(access, { accountId });
    if (opened === undefined)
      return redirect(errorPage("signin", "account"), [done]);
    return redirect(flow.next, [done, sessionCookie(opened, origin, now)]);
  }
  const claiming = (await claimInProgress(access, request)) !== undefined;
  const admission = await SignInOps.admit(signin, external, claiming);
  if (!admission.ok)
    return redirect(refusedUrl(admission.reason, external), [done]);
  // Someone new: they choose a login, then join. Only what joining needs, bounded so the cookie
  // stays well under browsers' 4 KB.
  const pending: Pending = {
    external: {
      ...external,
      name: external.name.slice(0, 100),
      suggest: external.suggest.slice(0, 39),
      emails: external.emails.slice(0, 5),
    },
    next: flow.next,
  };
  return redirect(joinUrl(external, suggestLogin(external.suggest), null), [
    done,
    setCookie(
      JOIN_COOKIE,
      await seal(env.AUTH_SEAL_KEYS, "join", { ...pending }, JOIN_MS, now),
      origin,
      JOIN_MS / 1000,
      PAGE_PATH,
    ),
  ]);
}

/** Make the person's account at its object (1 subrequest); one already made is taken as done. */
async function construct(
  access: FlowAccess,
  body: Extract<Account.CreateBody, { type: "User" }>,
): Promise<void> {
  const token = await signService({
    keys: access.env.SERVICE_KEYS,
    purpose: "create",
    aud: ["auth"],
    acting: { for: body.accountId },
    rid: access.rid,
  });
  try {
    await AccountClient.createAccount(
      { AccountDomain: access.env.AccountDomain, token },
      { accountId: body.accountId },
      body,
    );
  } catch (error) {
    if (!(
      error instanceof HttpError &&
      error.status === 409 &&
      error.type === "constructed"
    ))
      throw error;
  }
}

/**
 * POST /signin/join: a new person's chosen login. The order is the directory's claim, the identity
 * (with the invitation used), then the account. A join that stopped after the identity is finished
 * by the next attempt, which finds the identity linked and makes the account it names. One that
 * stopped after the claim is taken over by the next join of the same identity: the claim carries
 * the identity's join key (signin's `joins`), and the next join presents it (takeJoinClaim). A
 * claim nobody comes back for is freed by the sweep (signin-sweep.ts) after JOIN_WINDOW_MS.
 */
async function join(access: FlowAccess, request: Request): Promise<Response> {
  const { env, now } = access;
  const origin = originOf(env);
  const sealed = await unseal(
    env.AUTH_SEAL_KEYS,
    "join",
    readCookie(request, JOIN_COOKIE, origin),
    now,
  );
  const pending = sealed === undefined ? undefined : parsePending(sealed);
  if (pending === undefined) return redirect(errorPage("signin", "expired"));
  if (!sameOrigin(request, origin))
    return redirect(errorPage("signin", "cross_site"));
  // Signed in since (in another tab): no second account, and no second sign-in.
  if ((await sessionPerson(access, request)) !== undefined)
    return redirect("/signin", [clearCookie(JOIN_COOKIE, origin, PAGE_PATH)]);
  const { external } = pending;
  const fields = await form(request);
  const login = (fields.get("login") ?? "").trim();
  if (!validLogin(login)) return redirect(joinUrl(external, login, "invalid"));
  const done = clearCookie(JOIN_COOKIE, origin, PAGE_PATH);
  const signin = reads(env.signin);
  const directory = {
    reads: reads(env.directory),
    expected: DIRECTORY_MIGRATIONS.length,
  };
  const name = external.name.slice(0, 200);

  const claiming = (await claimInProgress(access, request)) !== undefined;
  const { admission, joinKey } = await SignInOps.beginJoin(
    signin,
    external,
    claiming,
    randomToken(),
    now,
  );
  if (admission.linked !== undefined) {
    // A join that got as far as the identity (a double submit, or one that stopped): finish it.
    const accounts = await accountsByIds(directory.reads, [admission.linked]);
    const made = accounts.get(admission.linked);
    if (made === undefined || made.type !== "User")
      return redirect(errorPage("signin", "account"), [done]);
    await construct(access, {
      accountId: made.id,
      login: made.login,
      type: "User",
      name,
    });
    return await signedIn(access, made.id, pending.next, done);
  }
  if (!admission.ok)
    return redirect(refusedUrl(admission.reason, external), [done]);

  let accountId: number;
  try {
    accountId = (
      await createAccount(directory, { login, type: "User", joinKey }, now)
    ).id;
  } catch (error) {
    if (!(error instanceof Conflict)) throw error;
    // Taken, unless by this identity's own join that stopped after the claim: that one's key is
    // this join's, and taking it over clears the key so the sweep can't free it under us.
    const mine = await takeJoinClaim(directory, login, joinKey);
    if (mine === undefined || mine.type !== "User")
      return redirect(joinUrl(external, login, "taken"));
    accountId = mine.id;
  }
  const linked = await SignInOps.joinIdentity(
    signin,
    accountId,
    external,
    admission.invite,
    now,
  );
  // The identity became someone else's meanwhile. The login just claimed keeps its key, and the
  // sweep frees it once the join is a day old.
  if (linked !== null) return redirect(errorPage("signin", "linked"), [done]);
  await construct(access, { accountId, login, type: "User", name });
  return await signedIn(access, accountId, pending.next, done);
}

/** The session at a just-made account, and the browser on to `next`. */
async function signedIn(
  access: FlowAccess,
  accountId: number,
  next: string,
  done: string,
): Promise<Response> {
  const opened = await openSession(access, { accountId });
  if (opened === undefined)
    return redirect(errorPage("signin", "account"), [done]);
  return redirect(next, [
    done,
    sessionCookie(opened, originOf(access.env), access.now),
  ]);
}

/**
 * POST /signin/claim: the first administrator, signed in, with the code the setup printed. The
 * session at its account (1), the claim in signin (1), then the account's PUT /site-admin (1). The
 * same person's claim again finishes one that stopped between the last two.
 */
async function claim(access: FlowAccess, request: Request): Promise<Response> {
  const { env, now } = access;
  if (!sameOrigin(request, originOf(env)))
    return redirect(claimPage("session"));
  const fields = await form(request);
  const person = await sessionPerson(access, request);
  if (person === undefined) return redirect(claimPage("session"));
  const typed = (fields.get("code") ?? "").trim();
  const proven =
    typed === ""
      ? await claimInProgress(access, request)
      : await sha256b64url(typed);
  if (proven === undefined || !(await claimHash(env, proven)))
    return redirect(claimPage("code"));
  if (!(await SignInOps.claim(reads(env.signin), person.accountId, now)))
    return redirect(claimPage("claimed"));
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "claim",
    aud: ["auth"],
    acting: { for: person.accountId },
    rid: access.rid,
  });
  await AccountClient.setSiteAdmin(
    { AccountDomain: env.AccountDomain, token },
    { accountId: person.accountId },
    { siteAdmin: true },
  );
  return redirect("/settings/instance/sign-in?claimed=1", [
    clearCookie(CLAIM_COOKIE, originOf(env), PAGE_PATH),
  ]);
}

/** POST /signin/out: end the session at its account, and clear its cookie. */
async function signOut(
  access: FlowAccess,
  request: Request,
): Promise<Response> {
  const { env } = access;
  const origin = originOf(env);
  const fields = await form(request);
  const next = safeNext(fields.get("next"));
  if (!sameOrigin(request, origin))
    return redirect(errorPage("signin", "cross_site"));
  const cleared = clearCookie(SESSION_COOKIE, origin, "/");
  const token = readCookie(request, SESSION_COOKIE, origin);
  const parsed = token === undefined ? null : Credential.verifiable(token);
  if (token !== undefined && parsed !== null)
    try {
      await CredentialClient.endSession(
        { AccountDomain: env.AccountDomain, token },
        { accountId: parsed.accountId },
      );
    } catch (error) {
      // A session that's gone already is signed out.
      if (!(error instanceof HttpError && error.status < 500)) throw error;
    }
  return redirect(next, [cleared]);
}

/** A provider path segment that's on, or 404. */
function providerOf(env: Env, segment: string): Providers.Provider {
  const provider = Providers.resolveSegment(env, segment);
  if (provider === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return provider;
}

export type { FlowAccess };
export {
  CLAIM_COOKIE,
  FLOW_COOKIE,
  LINK_COOKIE,
  claim,
  followLink,
  JOIN_COOKIE,
  SESSION_COOKIE,
  callback,
  form,
  originOf,
  sameOrigin,
  setCookie,
  join,
  providerOf,
  redirect,
  safeNext,
  signOut,
  start,
  suggestLogin,
};
