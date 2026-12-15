// The signin aspect's rules, with no storage of their own: names, domains and emails as an
// administrator may give them, the settings from their stored values, and who may join (the
// instance's policy over the provider's verified emails). Its writes are signin-d1.ts.

import type * as SignIn from "./signin";

/** A fresh instance lets nobody join until its administrator says otherwise (the claim aside). */
const DEFAULT_JOIN: SignIn.JoinMode = "invite";
const MAX_DOMAINS = 50;
const DEFAULT_NAME = "githost";
const MAX_NAME = 60;
/** Identities one person may link. */
const MAX_IDENTITIES = 10;
/** Invites an instance keeps, used or not. */
const MAX_INVITES = 1000;

/** An instance name as an administrator may set it: trimmed, 1 to 60 characters, no control characters; undefined if not. */
function normalizeName(n: string): string | undefined {
  const s = n.trim().replace(/\s+/g, " ");
  // No control, zero-width or direction-changing characters (they'd make the name read as something else).
  return s.length >= 1 &&
    s.length <= MAX_NAME &&
    !/[\p{Cc}\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u.test(s)
    ? s
    : undefined;
}

/**
 * The settings from their stored values (JSON-decoded, by key), as D1 holds them. `operatorJoin` is
 * the operator's SIGNIN_JOIN: the join policy an instance has until an administrator sets one, and
 * only once it's claimed, so the claim link, never open sign-up, makes the first administrator.
 * An instance its operator opens also asks for a verified email until an administrator says not.
 */
function settingsFrom(
  get: (key: string) => unknown,
  operatorJoin?: string,
): SignIn.Settings {
  const join = get("join");
  const domains = get("domains");
  const verifiedEmail = get("verifiedEmail");
  const claimed = (get("claimed") as SignIn.Claim | undefined) ?? null;
  const opened =
    join === undefined && operatorJoin === "open" && claimed !== null;
  return {
    join:
      join === "open" || join === "domains" || join === "invite"
        ? join
        : opened
          ? "open"
          : DEFAULT_JOIN,
    domains: Array.isArray(domains) ? (domains as string[]) : [],
    verifiedEmail:
      verifiedEmail === undefined ? opened : verifiedEmail === true,
    claimed,
    name: (get("name") as string | undefined) ?? DEFAULT_NAME,
  };
}

/** A policy change: `verifiedEmail` left out keeps what's stored. */
type PolicyChange = Omit<SignIn.Policy, "verifiedEmail"> & {
  verifiedEmail?: boolean;
};

/** A domain as an administrator may list it: `example.com`, lowercased; undefined if it isn't one. */
function normalizeDomain(d: string): string | undefined {
  const s = d.trim().toLowerCase().replace(/^@/, "");
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(
    s,
  )
    ? s
    : undefined;
}

/** An email address, trimmed and lowercased, ASCII, at a valid domain; undefined if it isn't one. */
function normalizeEmail(e: string): string | undefined {
  const s = e.trim().toLowerCase();
  const at = s.lastIndexOf("@");
  // ASCII only: Unicode lookalikes (U+212A lowercases to "k") must not match a domain or an invite.
  return at > 0 &&
    s.length <= 254 &&
    /^[\x21-\x7e]+$/.test(s) &&
    normalizeDomain(s.slice(at + 1)) !== undefined
    ? s
    : undefined;
}

/**
 * May this new person join? Never with a verified email another account already signs in with
 * (`inUse`: they sign in as before and link instead); then the claim, or the instance's policy
 * (`invite`: an open invite for one of their emails, if any).
 */
function admit(
  s: SignIn.Settings,
  ext: SignIn.External,
  claim: boolean,
  inUse: boolean,
  invite: SignIn.InviteVal | undefined,
): SignIn.Admission {
  if (inUse) return { ok: false, reason: "email_in_use" };
  if (claim) return { ok: true, email: ext.email };
  if (s.join === "open" && !s.verifiedEmail)
    return { ok: true, email: ext.email };
  if (ext.emails.length === 0) return { ok: false, reason: "email_unverified" };
  if (s.join === "open") return { ok: true, email: ext.email };
  if (s.join === "domains") {
    const hit = ext.emails.find((e) =>
      s.domains.includes(e.slice(e.lastIndexOf("@") + 1)),
    );
    return hit !== undefined
      ? { ok: true, email: hit }
      : { ok: false, reason: "domain" };
  }
  return invite !== undefined
    ? { ok: true, email: invite.email }
    : { ok: false, reason: "invite" };
}

/** What a person names when unlinking: the provider and the subject the list shows. */
interface UnlinkRef {
  readonly provider: string;
  readonly subject: string;
}

export type { UnlinkRef };
export type { PolicyChange };
export {
  admit,
  DEFAULT_JOIN,
  MAX_DOMAINS,
  MAX_IDENTITIES,
  MAX_INVITES,
  normalizeDomain,
  normalizeEmail,
  normalizeName,
  settingsFrom,
};
