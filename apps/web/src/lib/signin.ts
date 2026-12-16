// What the sign-in pages say when a sign-in didn't work: auth's sign-in endpoints redirect with
// `?error=<code>`, from the lists in @githost/auth/service (test/signin.test.ts holds every code to
// a sentence here). Plain statements of what happened and what to do next.

import type * as Service from "@githost/auth/service";

export const SIGNIN_ERRORS: Record<string, string> = {
  state:
    "That sign-in didn't finish: it took longer than ten minutes, it started in another browser or at another address for this instance, or the Back button returned to a sign-in that had already finished. Start again.",
  host: "That sign-in started at another address for this instance, where it can't finish. You're at its own address now: start again here.",
  link: "That sign-in link has expired, was already used, or was replaced by a newer one. Ask an administrator for a new one.",
  denied: "Sign-in was canceled at the provider.",
  provider:
    "The provider couldn't be reached, or answered in a way githost didn't expect. Try again; if it keeps happening, tell this instance's administrator.",
  code: "The provider didn't accept that sign-in, perhaps because it had already been used. Start again.",
  token:
    "The provider's answer didn't verify, so githost didn't trust it. Start again.",
  nonce:
    "The provider's answer didn't belong to this sign-in, so githost didn't trust it. Start again.",
  expired: "That sign-in took too long and expired. Start again.",
  disabled: "That sign-in method isn't enabled on this instance.",
  cross_site: "That sign-in didn't start on this site.",
  account:
    "That account can't sign in right now. It may have been suspended: ask an administrator.",
  linked:
    "That identity is already linked to an account. Sign in with it again.",
  session: "Your session changed while linking. Sign in and try again.",
  token_session:
    "You signed in with a token, and a token can't add a sign-in method. Sign out, then sign in with a method you've already linked, or ask an administrator for a sign-in link.",
  linked_other:
    "That identity is already linked to another account here. Sign in with it to use that account, or unlink it there first.",
  linked_full:
    "You've linked as many sign-in methods as an account may have. Unlink one first.",
  busy: "Too many attempts from here. Wait a minute, then try again.",
  agent_code:
    "That agent's sign-in link was used already, has expired, or its session has stopped. Ask for a new one.",
};

export const errorText = (code: string | null): string | null =>
  code !== null && code !== ""
    ? (SIGNIN_ERRORS[code] ?? "Signing in didn't work. Start again.")
    : null;

/** What /join says when choosing a username didn't work (auth's JOIN_ERRORS). */
export const JOIN_ERRORS: Record<string, string> = {
  taken: "That username is taken. Choose another.",
  busy: "Too many sign-ups from here. Wait a minute, then send this form again.",
  invalid:
    "Usernames are 1 to 39 letters, digits, dots, hyphens or underscores, starting with a letter or digit, and some words are reserved.",
  state:
    "Your sign-in expired before you chose a username. Sign in again to choose one.",
};

/**
 * What /join/claim says when claiming didn't work (auth's CLAIM_ERRORS). `claimed` isn't an
 * error there: the page shows that the instance has its administrator, with a 410.
 */
export const CLAIM_ERRORS: Record<string, string> = {
  code: "That code didn't match. The setup printed it; copy it again.",
  claimed:
    "This instance already has its administrator, so this link no longer does anything.",
  session:
    "Your sign-in ended before the claim went through. Sign in again below to finish it.",
  busy: "Too many attempts from here. Wait a minute, then try again.",
};

export { safeNext } from "./next.ts";

/** What a sign-in page shows when auth's sign-in info can't be had: no provider, nothing open. */
export const noSignInInfo: Service.SignInInfo = {
  name: "",
  join: "invite",
  providers: [],
  claimOpen: false,
  plans: null,
  billing: false,
};

/** The cookies a page may ask about (Astro.cookies). */
interface CookieJar {
  has(name: string): boolean;
}

/**
 * Whether the first administrator's claim is under way in this browser: auth's claim cookie, set
 * when the claim code proved good, is there. Only its presence is read; its value is auth's.
 */
export const claimInProgress = (cookies: CookieJar): boolean =>
  cookies.has("githost_claim") || cookies.has("__Host-githost_claim");

/**
 * Whether a provider's answer waits for a username in this browser: auth's join cookie, set when
 * someone new signed in, is there. Only its presence is read; its value is auth's, which still
 * decides when the form is posted.
 */
export const joinPending = (cookies: CookieJar): boolean =>
  cookies.has("githost_join") || cookies.has("__Host-githost_join");

/**
 * Who the provider said this was, from the page's `as` parameter: shown only when it's shaped like
 * an email address or a username, so a crafted link can't put sentences on this instance's pages.
 */
export function shownAs(v: string | null): string {
  const s = (v ?? "").slice(0, 254);
  return /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,189}$/.test(s) ||
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(s)
    ? s
    : "";
}
