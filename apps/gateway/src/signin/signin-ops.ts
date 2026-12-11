// The signin aspect's rules, over its SQL (signin-sql.ts), run inside the Registry DO's
// transactions: who may join (the instance's policy over the provider's verified emails),
// linking and unlinking (never the last), the first-admin claim, and invites.

import type * as SignIn from "./signin";
import * as SignInSql from "./signin-sql";

/** A fresh instance lets nobody join until its administrator says otherwise (the claim aside). */
const DEFAULT_JOIN: SignIn.JoinMode = "invite";
const MAX_DOMAINS = 50;

function settings(sql: SqlStorage): SignIn.Settings {
  const join = SignInSql.selectSetting(sql, "join");
  const domains = SignInSql.selectSetting(sql, "domains");
  return {
    join: join === "open" || join === "domains" || join === "invite" ? join : DEFAULT_JOIN,
    domains: Array.isArray(domains) ? (domains as string[]) : [],
    claimed: (SignInSql.selectSetting(sql, "claimed") as SignIn.Claim | undefined) ?? null,
  };
}

function setPolicy(sql: SqlStorage, p: SignIn.Policy): SignIn.Settings {
  SignInSql.upsertSetting(sql, "join", p.join);
  SignInSql.upsertSetting(sql, "domains", p.domains);
  return settings(sql);
}

/** A domain as an administrator may list it: `example.com`, lowercased; null if it isn't one. */
function normalizeDomain(d: string): string | null {
  const s = d.trim().toLowerCase().replace(/^@/, "");
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s) ? s : null;
}

function normalizeEmail(e: string): string | null {
  const s = e.trim().toLowerCase();
  const at = s.lastIndexOf("@");
  return at > 0 && s.length <= 254 && !/\s/.test(s) && normalizeDomain(s.slice(at + 1)) ? s : null;
}

/** The login an identity is linked to (recording the sign-in), or null. */
function lookup(sql: SqlStorage, ext: SignIn.External): string | null {
  return SignInSql.touchIdentity(sql, ext, ext.email)?.login ?? null;
}

/**
 * May this new person join? Never with a verified email another account already signs in with
 * (they sign in as before and link instead); then the claim, or the instance's policy.
 */
function admit(sql: SqlStorage, ext: SignIn.External, claim: boolean): SignIn.Admission {
  if (SignInSql.anyIdentityWithEmail(sql, ext.emails)) return { ok: false, reason: "email_in_use" };
  if (claim) return { ok: true, email: ext.email };
  const s = settings(sql);
  if (s.join === "open") return { ok: true, email: ext.email };
  if (!ext.emails.length) return { ok: false, reason: "email_unverified" };
  if (s.join === "domains") {
    const hit = ext.emails.find((e) => s.domains.includes(e.slice(e.lastIndexOf("@") + 1)));
    return hit ? { ok: true, email: hit } : { ok: false, reason: "domain" };
  }
  const inv = SignInSql.selectOpenInvite(sql, ext.emails);
  return inv ? { ok: true, email: inv.email } : { ok: false, reason: "invite" };
}

/** Link an identity to `login`, using up an invite for its email if there is one. */
function link(sql: SqlStorage, login: string, ext: SignIn.External, email: string | null): "ok" | "already" | "other" {
  const had = SignInSql.selectIdentity(sql, ext);
  if (had) return had.login.toLowerCase() === login.toLowerCase() ? "already" : "other";
  SignInSql.insertIdentity(sql, { provider: ext.provider, subject: ext.subject, login, email });
  if (email) SignInSql.useInvite(sql, { email }, login);
  return "ok";
}

/**
 * Unlink one of `login`'s identities, never the last: a person whose only way in is an identity
 * would lock themselves out (a token stays a recovery path, but not one anyone should need by surprise).
 */
function unlink(sql: SqlStorage, login: string, ref: SignIn.IdentityRef): "ok" | "last" | "missing" {
  const mine = SignInSql.selectIdentitiesOf(sql, login);
  if (!mine.some((i) => i.provider === ref.provider && i.subject === ref.subject)) return "missing";
  if (mine.length <= 1) return "last";
  SignInSql.deleteIdentity(sql, ref);
  return "ok";
}

/** Mark the instance claimed by `login`; false if someone already has. */
function claim(sql: SqlStorage, login: string): boolean {
  if (settings(sql).claimed) return false;
  SignInSql.upsertSetting(sql, "claimed", { login, at: Date.now() } satisfies SignIn.Claim);
  return true;
}

function invite(sql: SqlStorage, def: SignIn.InviteDef): "ok" | "exists" | "full" {
  if (SignInSql.countInvites(sql) >= SignInSql.MAX_INVITES) return "full";
  return SignInSql.insertInvite(sql, def) ? "ok" : "exists";
}

export { DEFAULT_JOIN, MAX_DOMAINS, settings, setPolicy, normalizeDomain, normalizeEmail, lookup, admit, link, unlink, claim, invite };
