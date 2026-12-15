// What the sign-in pages say when a sign-in didn't work (the gateway's src/signin/flow.ts
// redirects with `?error=<code>`). Plain statements of what happened and what to do next.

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
  linked_other:
    "That identity is already linked to another account here. Sign in with it to use that account, or unlink it there first.",
  linked_full:
    "You've linked as many sign-in methods as an account may have. Unlink one first.",
  busy: "Too many attempts from here. Wait a minute, then try again.",
};

export const errorText = (code: string | null): string | null =>
  code !== null && code !== ""
    ? (SIGNIN_ERRORS[code] ?? "Signing in didn't work. Start again.")
    : null;

export { safeNext } from "../../../gateway/src/signin/next";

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
