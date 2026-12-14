// The signin aspect's rules, over its SQL (signin-sql.ts), run inside the Registry DO's
// transactions: who may join (the instance's policy over the provider's verified emails),
// linking and unlinking (never the last), the first-admin claim, and invites.

import type { SqlStorage } from "@cloudflare/workers-types";
import type * as SignIn from "./signin";
import * as SignInSql from "./signin-sql";

/** A fresh instance lets nobody join until its administrator says otherwise (the claim aside). */
const DEFAULT_JOIN: SignIn.JoinMode = "invite";
const MAX_DOMAINS = 50;
const DEFAULT_NAME = "githost";
const MAX_NAME = 60;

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

function setName(sql: SqlStorage, name: string): SignIn.Settings {
  SignInSql.upsertSetting(sql, "name", name);
  return settings(sql);
}

function settings(sql: SqlStorage): SignIn.Settings {
  return settingsFrom((k) => SignInSql.selectSetting(sql, k));
}

/** The settings from their stored values (JSON-decoded, by key): the Registry's, or D1's copy. */
function settingsFrom(get: (key: string) => unknown): SignIn.Settings {
  const join = get("join");
  const domains = get("domains");
  return {
    join:
      join === "open" || join === "domains" || join === "invite"
        ? join
        : DEFAULT_JOIN,
    domains: Array.isArray(domains) ? (domains as string[]) : [],
    verifiedEmail: get("verifiedEmail") === true,
    claimed: (get("claimed") as SignIn.Claim | undefined) ?? null,
    name: (get("name") as string | undefined) ?? DEFAULT_NAME,
  };
}

/** A policy change: `verifiedEmail` left out keeps what's stored. */
type PolicyChange = Omit<SignIn.Policy, "verifiedEmail"> & {
  verifiedEmail?: boolean;
};

function setPolicy(sql: SqlStorage, p: PolicyChange): SignIn.Settings {
  SignInSql.upsertSetting(sql, "join", p.join);
  SignInSql.upsertSetting(sql, "domains", p.domains);
  if (p.verifiedEmail !== undefined)
    SignInSql.upsertSetting(sql, "verifiedEmail", p.verifiedEmail);
  return settings(sql);
}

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

/** The login an identity is linked to (recording the sign-in), or null. */
function lookup(sql: SqlStorage, ext: SignIn.External): string | null {
  return SignInSql.touchIdentity(sql, ext, ext.email)?.login ?? null;
}

/**
 * May this new person join? Never with a verified email another account already signs in with
 * (they sign in as before and link instead); then the claim, or the instance's policy.
 */
function admit(
  sql: SqlStorage,
  ext: SignIn.External,
  claim: boolean,
): SignIn.Admission {
  if (SignInSql.anyIdentityWithEmail(sql, ext.emails))
    return { ok: false, reason: "email_in_use" };
  if (claim) return { ok: true, email: ext.email };
  const s = settings(sql);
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
  const inv = SignInSql.selectOpenInvite(sql, ext.emails);
  return inv !== undefined
    ? { ok: true, email: inv.email }
    : { ok: false, reason: "invite" };
}

/**
 * Link an identity to `login`, using up an invite for its email if there is one. `at`: the times
 * a restored identity had (scripts/backup.ts), else now.
 */
function link(
  sql: SqlStorage,
  login: string,
  ext: SignIn.IdentityRef,
  email: string | null,
  at?: { createdAt?: number; lastUsedAt?: number | null },
): "ok" | "already" | "other" | "full" {
  const had = SignInSql.selectIdentity(sql, ext);
  if (had !== undefined)
    return had.login.toLowerCase() === login.toLowerCase()
      ? "already"
      : "other";
  if (
    SignInSql.selectIdentitiesOf(sql, login).length >= SignInSql.MAX_IDENTITIES
  )
    return "full";
  SignInSql.insertIdentity(sql, {
    provider: ext.provider,
    issuer: ext.issuer,
    subject: ext.subject,
    login,
    email,
    ...at,
  });
  if (email !== null && email !== "")
    SignInSql.useInvite(sql, { email }, login);
  return "ok";
}

/**
 * Unlink one of `login`'s identities (by provider and subject), never the last one that still
 * works: a person whose only way in is an identity would lock themselves out (a token stays a
 * recovery path, but not one anyone should need by surprise). `enabled`: the providers enabled now,
 * with their issuers; an identity at any other is no way in.
 */
function unlink(
  sql: SqlStorage,
  login: string,
  ref: UnlinkRef,
  enabled: readonly SignIn.IssuerRef[],
): "ok" | "last" | "missing" {
  const usable = (i: SignIn.IdentityVal) =>
    enabled.some((e) => e.provider === i.provider && e.issuer === i.issuer);
  const mine = SignInSql.selectIdentitiesOf(sql, login);
  const it = mine.find(
    (i) => i.provider === ref.provider && i.subject === ref.subject,
  );
  if (it === undefined) return "missing";
  if (usable(it) && mine.filter((i) => i !== it && usable(i)).length === 0)
    return "last";
  SignInSql.deleteIdentity(sql, it);
  return "ok";
}

/** What a person names when unlinking: the provider and the subject the list shows. */
interface UnlinkRef {
  readonly provider: string;
  readonly subject: string;
}

/** Mark the instance claimed by `login`; false if someone already has. */
function claim(sql: SqlStorage, login: string): boolean {
  if (settings(sql).claimed !== null) return false;
  SignInSql.upsertSetting(sql, "claimed", {
    login,
    at: Date.now(),
  } satisfies SignIn.Claim);
  return true;
}

function invite(
  sql: SqlStorage,
  def: SignIn.InviteDef & Partial<SignIn.InviteVal>,
): "ok" | "exists" | "full" {
  if (SignInSql.countInvites(sql) >= SignInSql.MAX_INVITES) return "full";
  return SignInSql.insertInvite(sql, def) !== undefined ? "ok" : "exists";
}

export type { UnlinkRef };
export type { PolicyChange };
export {
  DEFAULT_JOIN,
  MAX_DOMAINS,
  normalizeName,
  setName,
  settings,
  settingsFrom,
  setPolicy,
  normalizeDomain,
  normalizeEmail,
  lookup,
  admit,
  link,
  unlink,
  claim,
  invite,
};
