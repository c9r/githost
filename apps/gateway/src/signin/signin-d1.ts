// The signin aspect's writes in D1, the directory's source of truth (program projects/platform/
// notebooks/registry-design.md): identities, settings, invites and the first-admin claim. Each is
// one `write()` batch of the Query<T> pieces below (backend-d1). Where a write decides from what it
// read (who may join), the batch re-checks it (`refuse`), so a change in between refuses rather
// than slipping through; primary keys decide the rest (an identity, the claim, an invite).

import { Conflict, primary, type Query, Refused, refuse, write } from "../d1";
import { makeAccountQueries } from "../directory/accounts-d1";
import type * as SignIn from "./signin";
import { settingsFrom } from "./signin-ops";
import { MAX_IDENTITIES, MAX_INVITES } from "./signin-sql";

const lc = (s: string): string => s.toLowerCase();

const IDENTITY_KEY = "provider = ? AND issuer = ? AND subject = ?";
const INVITE_COLUMNS = "email, invitedBy, createdAt, usedBy, usedAt";

/** The join policy's settings as one value, read and re-checked in the same form. */
const POLICY =
  "(SELECT json_group_object(key, value) FROM (SELECT key, value FROM SignInSetting " +
  "WHERE key IN ('join', 'domains', 'verifiedEmail') ORDER BY key))";

/** Identity `i` is at a provider enabled now (json_each of [provider, issuer] pairs). */
const USABLE_I =
  "EXISTS (SELECT 1 FROM json_each(?) e WHERE e.value->>0 = i.provider AND e.value->>1 = i.issuer)";
const USABLE_J =
  "EXISTS (SELECT 1 FROM json_each(?) e WHERE e.value->>0 = j.provider AND e.value->>1 = j.issuer)";

export type SignInResolved =
  | { login: string; claimed: boolean }
  | { login: null; admit: SignIn.Admission; claimable: boolean };

/** What a person names when unlinking: the provider and the subject the list shows. */
export interface UnlinkRef {
  readonly provider: string;
  readonly subject: string;
}

/** A policy change: `verifiedEmail` left out keeps what's stored. */
export type PolicyChange = Omit<SignIn.Policy, "verifiedEmail"> & {
  verifiedEmail?: boolean;
};

const keyOf = (r: SignIn.IdentityRef): string[] => [
  r.provider,
  r.issuer,
  r.subject,
];

// ---- queries ----

function settingsQuery(): Query<{ key: string; value: string }[]> {
  return { sql: "SELECT key, value FROM SignInSetting", params: [] };
}

function settingsOf(rows: { key: string; value: string }[]): SignIn.Settings {
  const by = new Map(rows.map((r) => [r.key, r.value]));
  return settingsFrom((k) => {
    const v = by.get(k);
    return v === undefined ? undefined : JSON.parse(v);
  });
}

function upsertSettingQuery(
  key: string,
  value: unknown,
): Query<{ key: string }[]> {
  return {
    sql:
      "INSERT INTO SignInSetting (key, value) VALUES (?, ?) " +
      "ON CONFLICT (key) DO UPDATE SET value = excluded.value " +
      "RETURNING key",
    params: [key, JSON.stringify(value)],
  };
}

function emailInUseQuery(emails: readonly string[]): Query<{ one: number }[]> {
  return {
    sql:
      "SELECT 1 AS one FROM SignInIdentity " +
      "WHERE email IN (SELECT value FROM json_each(?)) LIMIT 1",
    params: [JSON.stringify(emails)],
  };
}

function openInviteQuery(
  emails: readonly string[],
): Query<SignIn.InviteVal[]> {
  return {
    sql:
      "SELECT " +
      INVITE_COLUMNS +
      " FROM SignInInvite " +
      "WHERE usedBy IS NULL AND email IN (SELECT value FROM json_each(?)) LIMIT 1",
    params: [JSON.stringify(emails)],
  };
}

function policyQuery(): Query<{ policy: string | null }[]> {
  return { sql: "SELECT " + POLICY + " AS policy", params: [] };
}

/** Stamp a returning identity's use (and its email, if the provider sent one): its login. */
function touchIdentityQuery(
  ext: SignIn.External,
  at: number,
): Query<{ login: string }[]> {
  return {
    sql:
      "UPDATE SignInIdentity SET lastUsedAt = ?, email = COALESCE(?, email) " +
      "WHERE " +
      IDENTITY_KEY +
      " RETURNING login",
    params: [at, ext.email, ...keyOf(ext)],
  };
}

/** The claim for the identity's person, if `wanted` and nobody has claimed (its key decides). */
function claimByIdentityQuery(
  ext: SignIn.IdentityRef,
  at: number,
  wanted: boolean,
): Query<{ key: string }[]> {
  return {
    sql:
      "INSERT INTO SignInSetting (key, value) " +
      "SELECT 'claimed', json_object('login', i.login, 'at', ?) FROM SignInIdentity i " +
      "WHERE ? AND i.provider = ? AND i.issuer = ? AND i.subject = ? " +
      "ON CONFLICT (key) DO NOTHING " +
      "RETURNING key",
    params: [at, wanted ? 1 : 0, ...keyOf(ext)],
  };
}

/** The claimant becomes a site administrator: only if this batch's claim (by its time) is theirs. */
function claimantAdminQuery(
  ext: SignIn.IdentityRef,
  at: number,
): Query<{ id: number }[]> {
  return {
    sql:
      "UPDATE accounts SET site_admin = 1 " +
      "WHERE login_lc = (SELECT i.loginLc FROM SignInIdentity i WHERE i.provider = ? AND i.issuer = ? AND i.subject = ?) " +
      "AND EXISTS (SELECT 1 FROM SignInSetting s, SignInIdentity i " +
      "WHERE s.key = 'claimed' AND i.provider = ? AND i.issuer = ? AND i.subject = ? " +
      "AND s.value->>'login' = i.login AND s.value->>'at' = ?) " +
      "RETURNING id",
    params: [...keyOf(ext), ...keyOf(ext), at],
  };
}

function insertIdentityQuery(
  d: SignIn.IdentityDef & Partial<SignIn.IdentityVal>,
  now: number,
): Query<{ provider: string }[]> {
  return {
    sql:
      "INSERT INTO SignInIdentity (provider, issuer, subject, login, loginLc, email, createdAt, lastUsedAt) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
      "RETURNING provider",
    params: [
      d.provider,
      d.issuer,
      d.subject,
      d.login,
      lc(d.login),
      d.email,
      d.createdAt ?? now,
      d.lastUsedAt === undefined ? now : d.lastUsedAt,
    ],
  };
}

/**
 * Link when the identity is nobody's, the person has fewer than MAX_IDENTITIES, and (`person`)
 * `login` is a person here; nothing otherwise.
 */
function linkIdentityQuery(
  d: SignIn.IdentityDef & Partial<SignIn.IdentityVal>,
  now: number,
  person: boolean,
): Query<{ provider: string }[]> {
  return {
    sql:
      "INSERT INTO SignInIdentity (provider, issuer, subject, login, loginLc, email, createdAt, lastUsedAt) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, ? " +
      "WHERE NOT EXISTS (SELECT 1 FROM SignInIdentity WHERE " +
      IDENTITY_KEY +
      ") " +
      "AND (SELECT count(*) FROM SignInIdentity WHERE loginLc = ?) < ? " +
      "AND (NOT ? OR EXISTS (SELECT 1 FROM accounts WHERE login_lc = ? AND type = 'User')) " +
      "RETURNING provider",
    params: [
      d.provider,
      d.issuer,
      d.subject,
      d.login,
      lc(d.login),
      d.email,
      d.createdAt ?? now,
      d.lastUsedAt === undefined ? now : d.lastUsedAt,
      d.provider,
      d.issuer,
      d.subject,
      lc(d.login),
      MAX_IDENTITIES,
      person ? 1 : 0,
      lc(d.login),
    ],
  };
}

function identityOwnerQuery(
  ref: SignIn.IdentityRef,
): Query<{ login: string }[]> {
  return {
    sql: "SELECT login FROM SignInIdentity WHERE " + IDENTITY_KEY,
    params: keyOf(ref),
  };
}

function personQuery(login: string): Query<{ one: number }[]> {
  return {
    sql: "SELECT 1 AS one FROM accounts WHERE login_lc = ? AND type = 'User'",
    params: [lc(login)],
  };
}

/** Use up an invite for `email`, once, when this person's identity was linked at `createdAt`. */
function useInviteQuery(
  login: string,
  email: string,
  now: number,
): Query<{ email: string }[]> {
  return {
    sql:
      "UPDATE SignInInvite SET usedBy = ?, usedAt = ? WHERE email = ? AND usedBy IS NULL " +
      "RETURNING email",
    params: [login, now, email],
  };
}

function inviteOnLinkQuery(
  login: string,
  email: string,
  ref: SignIn.IdentityRef,
  now: number,
): Query<{ email: string }[]> {
  return {
    sql:
      "UPDATE SignInInvite SET usedBy = ?, usedAt = ? WHERE email = ? AND usedBy IS NULL " +
      "AND EXISTS (SELECT 1 FROM SignInIdentity WHERE " +
      IDENTITY_KEY +
      " AND loginLc = ? AND lastUsedAt = ?) " +
      "RETURNING email",
    params: [login, now, email, ...keyOf(ref), lc(login), now],
  };
}

function claimQuery(
  login: string,
  at: number,
  wanted: boolean,
): Query<{ key: string }[]> {
  return {
    sql:
      "INSERT INTO SignInSetting (key, value) " +
      "SELECT 'claimed', json_object('login', ?, 'at', ?) WHERE ? " +
      "RETURNING key",
    params: [login, at, wanted ? 1 : 0],
  };
}

function accountIdQuery(login: string): Query<{ id: number }[]> {
  return {
    sql: "SELECT id FROM accounts WHERE login_lc = ?",
    params: [lc(login)],
  };
}

function identityOfQuery(
  login: string,
  ref: UnlinkRef,
): Query<{ provider: string }[]> {
  return {
    sql:
      "SELECT provider FROM SignInIdentity WHERE loginLc = ? AND provider = ? AND subject = ?",
    params: [lc(login), ref.provider, ref.subject],
  };
}

/** Delete the identity unless it's the person's last one at an enabled provider. */
function unlinkQuery(
  login: string,
  ref: UnlinkRef,
  enabledJson: string,
): Query<{ provider: string }[]> {
  return {
    sql:
      "DELETE FROM SignInIdentity AS i " +
      "WHERE i.loginLc = ? AND i.provider = ? AND i.subject = ? " +
      "AND (NOT " +
      USABLE_I +
      " OR EXISTS (SELECT 1 FROM SignInIdentity j WHERE j.loginLc = i.loginLc " +
      "AND NOT (j.provider = i.provider AND j.issuer = i.issuer AND j.subject = i.subject) AND " +
      USABLE_J +
      ")) " +
      "RETURNING provider",
    params: [lc(login), ref.provider, ref.subject, enabledJson, enabledJson],
  };
}

function invitesQuery(): Query<SignIn.InviteVal[]> {
  return {
    sql:
      "SELECT " +
      INVITE_COLUMNS +
      " FROM SignInInvite ORDER BY createdAt DESC, email LIMIT ?",
    params: [MAX_INVITES],
  };
}

function insertInviteQuery(
  def: SignIn.InviteDef & Partial<SignIn.InviteVal>,
  now: number,
): Query<{ email: string }[]> {
  return {
    sql:
      "INSERT INTO SignInInvite (email, invitedBy, createdAt, usedBy, usedAt) " +
      "SELECT ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM SignInInvite) < ? " +
      "ON CONFLICT (email) DO NOTHING " +
      "RETURNING email",
    params: [
      def.email,
      def.invitedBy,
      def.createdAt ?? now,
      def.usedBy ?? null,
      def.usedAt ?? null,
      MAX_INVITES,
    ],
  };
}

function countInvitesQuery(): Query<{ n: number }[]> {
  return { sql: "SELECT count(*) AS n FROM SignInInvite", params: [] };
}

function deleteInviteQuery(ref: SignIn.InviteRef): Query<{ email: string }[]> {
  return {
    sql: "DELETE FROM SignInInvite WHERE email = ? RETURNING email",
    params: [ref.email],
  };
}

// ---- admission ----

/**
 * May this new person join? Never with a verified email another account already signs in with
 * (they sign in as before and link instead); then the claim, or the instance's policy.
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
  if (ext.emails.length === 0)
    return { ok: false, reason: "email_unverified" };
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

/**
 * What decides whether a new person may join, read on the primary in one batch: the settings,
 * whether a verified email is already someone's, an open invite, and the policy as `join`
 * re-checks it.
 */
async function admission(
  env: object,
  ext: SignIn.External,
  claimWanted: boolean,
): Promise<{
  admit: SignIn.Admission;
  settings: SignIn.Settings;
  policy: string | null;
  claimable: boolean;
}> {
  const [rows, inUse, invite, [p]] = await primary(env, "accounts", [
    settingsQuery(),
    emailInUseQuery(ext.emails),
    openInviteQuery(ext.emails),
    policyQuery(),
  ] as const);
  const settings = settingsOf(rows);
  const claimable = claimWanted && settings.claimed === null;
  return {
    admit: admit(
      settings,
      ext,
      claimable,
      ext.emails.length > 0 && inUse.length > 0,
      invite[0],
    ),
    settings,
    policy: p?.policy ?? null,
    claimable,
  };
}

// ---- operations ----

/**
 * A callback's identity: the login it's linked to, stamping its use (with `claim`, that person
 * claims the instance in the same batch if nobody has), or whether this new person may join.
 */
export async function signinResolve(
  env: object,
  ext: SignIn.External,
  o: { claim: boolean },
): Promise<SignInResolved> {
  const at = Date.now();
  const [touched, claimed] = await write(env, "accounts", [
    touchIdentityQuery(ext, at),
    claimByIdentityQuery(ext, at, o.claim),
    claimantAdminQuery(ext, at),
  ] as const);
  const login = touched[0]?.login;
  if (login !== undefined) return { login, claimed: claimed.length > 0 };
  const a = await admission(env, ext, o.claim);
  return { login: null, admit: a.admit, claimable: a.claimable };
}

/**
 * A new person, in one batch: the account, its first identity, the invite it uses, and the claim
 * (for the first administrator). The batch re-checks what admission read (the policy, the emails,
 * the claim); if it changed in between, admission decides again, once.
 */
export async function signinJoin(
  env: object,
  login: string,
  ext: SignIn.External,
  o: { claim: boolean },
): Promise<
  | { id: number; admin: boolean }
  | { error: "taken" | "linked" | "claimed" | SignIn.Refusal }
> {
  for (let attempt = 0; ; attempt++) {
    const a = await admission(env, ext, o.claim);
    if (o.claim && a.settings.claimed !== null) return { error: "claimed" };
    if (!a.admit.ok) return { error: a.admit.reason };
    const at = Date.now();
    const email = a.admit.email;
    try {
      const out = await write(env, "accounts", [
        refuse(
          "claimed",
          "? AND EXISTS (SELECT 1 FROM SignInSetting WHERE key = 'claimed')",
          [o.claim ? 1 : 0],
        ),
        refuse(
          "admission",
          POLICY +
            " IS NOT ? OR EXISTS (SELECT 1 FROM SignInIdentity WHERE email IN (SELECT value FROM json_each(?)))",
          [a.policy, JSON.stringify(ext.emails)],
        ),
        ...makeAccountQueries(
          { login, type: "User", siteAdmin: o.claim },
          at,
        ),
        insertIdentityQuery({ ...keyOfDef(ext), login, email }, at),
        ...(email !== null && email !== ""
          ? [useInviteQuery(login, email, at)]
          : []),
        claimQuery(login, at, o.claim),
        accountIdQuery(login),
      ]);
      const [row] = out[out.length - 1] as { id: number }[];
      if (row === undefined) throw new Error("join made no account row");
      return { id: row.id, admin: o.claim };
    } catch (e) {
      if (e instanceof Conflict && e.on === "accounts.login_lc")
        return { error: "taken" };
      if (e instanceof Conflict && e.on.startsWith("SignInIdentity."))
        return { error: "linked" };
      if (e instanceof Refused && e.reason === "claimed")
        return { error: "claimed" };
      if (e instanceof Refused && e.reason === "admission" && attempt === 0)
        continue;
      throw e;
    }
  }
}

const keyOfDef = (r: SignIn.IdentityRef): SignIn.IdentityRef => ({
  provider: r.provider,
  issuer: r.issuer,
  subject: r.subject,
});

/**
 * Link an identity to `login` (one batch), using up an invite for its email if there is one: "ok",
 * "already" (it's this person's), "other" (someone else's), "full" (MAX_IDENTITIES), or, with
 * `person`, "missing" when `login` isn't a person here. `at`: a restored identity's times
 * (scripts/backup.ts), else now.
 */
export async function signinLink(
  env: object,
  login: string,
  ref: SignIn.IdentityRef,
  email: string | null,
  o: {
    at?: { createdAt?: number; lastUsedAt?: number | null } | undefined;
    person?: boolean | undefined;
  } = {},
): Promise<"ok" | "already" | "other" | "full" | "missing"> {
  const now = Date.now();
  const def = {
    ...keyOfDef(ref),
    login,
    email,
    ...(o.at?.createdAt !== undefined ? { createdAt: o.at.createdAt } : {}),
    lastUsedAt: o.at?.lastUsedAt === undefined ? now : o.at.lastUsedAt,
  };
  const [had, person, made] = await write(env, "accounts", [
    identityOwnerQuery(ref),
    personQuery(login),
    linkIdentityQuery(def, now, o.person === true),
    ...(email !== null && email !== ""
      ? [inviteOnLinkQuery(login, email, ref, def.lastUsedAt ?? now)]
      : []),
  ] as const);
  if (made.length > 0) return "ok";
  if (had[0] !== undefined)
    return lc(had[0].login) === lc(login) ? "already" : "other";
  if (o.person === true && person.length === 0) return "missing";
  return "full";
}

/**
 * Unlink one of `login`'s identities (one batch), never the last one that still works. `enabled`:
 * the providers enabled now, with their issuers; an identity at any other is no way in.
 */
export async function signinUnlink(
  env: object,
  login: string,
  ref: UnlinkRef,
  enabled: readonly SignIn.IssuerRef[],
): Promise<"ok" | "last" | "missing"> {
  const [it, gone] = await write(env, "accounts", [
    identityOfQuery(login, ref),
    unlinkQuery(
      login,
      ref,
      JSON.stringify(enabled.map((e) => [e.provider, e.issuer])),
    ),
  ] as const);
  if (gone.length > 0) return "ok";
  return it.length === 0 ? "missing" : "last";
}

/** The settings and the invites, for the instance's sign-in settings page (the primary's). */
export async function signinAdmin(
  env: object,
): Promise<SignIn.Settings & { invites: SignIn.InviteVal[] }> {
  const [rows, invites] = await primary(env, "accounts", [
    settingsQuery(),
    invitesQuery(),
  ] as const);
  return { ...settingsOf(rows), invites };
}

/** The instance's name: one batch, with the settings after it. */
export async function setInstanceName(
  env: object,
  name: string,
): Promise<SignIn.Settings> {
  const [, rows] = await write(env, "accounts", [
    upsertSettingQuery("name", name),
    settingsQuery(),
  ] as const);
  return settingsOf(rows);
}

/** The join policy: one batch, with the settings after it. */
export async function setSigninPolicy(
  env: object,
  p: PolicyChange,
): Promise<SignIn.Settings> {
  const [, , , rows] = await write(env, "accounts", [
    upsertSettingQuery("join", p.join),
    upsertSettingQuery("domains", p.domains),
    p.verifiedEmail !== undefined
      ? upsertSettingQuery("verifiedEmail", p.verifiedEmail)
      : settingsQuery(),
    settingsQuery(),
  ] as const);
  return settingsOf(rows);
}

/** Invite an email: "ok", "exists", or "full" (MAX_INVITES). One batch. */
export async function signinInvite(
  env: object,
  def: SignIn.InviteDef & Partial<SignIn.InviteVal>,
): Promise<"ok" | "exists" | "full"> {
  const [made, [n]] = await write(env, "accounts", [
    insertInviteQuery(def, Date.now()),
    countInvitesQuery(),
  ] as const);
  if (made.length > 0) return "ok";
  return (n?.n ?? 0) >= MAX_INVITES ? "full" : "exists";
}

/** Withdraw an invite: whether there was one. */
export async function signinUninvite(
  env: object,
  ref: SignIn.InviteRef,
): Promise<boolean> {
  const [gone] = await write(env, "accounts", [deleteInviteQuery(ref)]);
  return gone.length > 0;
}
