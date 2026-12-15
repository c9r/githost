// The signin aspect's DO SQL (in the Registry DO): migrations and CRUD over SignInIdentity,
// SignInSetting and SignInInvite. Every statement is indexed and touches a bounded number of rows.

import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/signin/0001-initial.sql";
import migration0002 from "../../migrations/signin/0002-links.sql";
import type { Migration } from "../migrate";
import type * as SignIn from "./signin";

/** The signin aspect's migrations, appended to REGISTRY_MIGRATIONS (src/registry.ts). Append only. */
const signInMigrations: readonly Migration[] = [
  { aspect: "signin", version: 1, name: "initial", sql: migration0001 },
];
/** Sign-in links (one-time, for an existing person): appended at the end of REGISTRY_MIGRATIONS. */
const linkMigration: Migration = {
  aspect: "signin",
  version: 2,
  name: "links",
  sql: migration0002,
};

const IDENTITY_COLUMNS =
  "provider, issuer, subject, login, email, createdAt, lastUsedAt";
const INVITE_COLUMNS = "email, invitedBy, createdAt, usedBy, usedAt";
const LINK_COLUMNS = "hash, login, createdBy, createdAt, expiresAt";

/** Most identities one person may link, and most invites listed. */
const MAX_IDENTITIES = 10;
const MAX_INVITES = 1000;

function selectIdentity(
  sql: SqlStorage,
  ref: SignIn.IdentityRef,
): SignIn.IdentityVal | undefined {
  return sql
    .exec(
      "SELECT " +
        IDENTITY_COLUMNS +
        " FROM SignInIdentity WHERE provider = ? AND issuer = ? AND subject = ?",
      ref.provider,
      ref.issuer,
      ref.subject,
    )
    .next().value as SignIn.IdentityVal | undefined;
}

function selectIdentitiesOf(
  sql: SqlStorage,
  login: string,
): SignIn.IdentityVal[] {
  return sql
    .exec<SignIn.IdentityVal>(
      "SELECT " +
        IDENTITY_COLUMNS +
        " FROM SignInIdentity WHERE loginLc = ? ORDER BY createdAt LIMIT " +
        MAX_IDENTITIES,
      login.toLowerCase(),
    )
    .toArray();
}

/** Does any identity sign in with one of these (verified, lowercased) emails? */
function anyIdentityWithEmail(
  sql: SqlStorage,
  emails: readonly string[],
): boolean {
  if (emails.length === 0) return false;
  return (
    sql
      .exec(
        "SELECT 1 FROM SignInIdentity WHERE email IN (SELECT value FROM json_each(?)) LIMIT 1",
        JSON.stringify(emails),
      )
      .toArray().length > 0
  );
}

function insertIdentity(
  sql: SqlStorage,
  p: SignIn.IdentityDef & Partial<SignIn.IdentityVal>,
): SignIn.IdentityVal {
  const now = Date.now();
  return sql
    .exec<SignIn.IdentityVal>(
      "INSERT INTO SignInIdentity (provider, issuer, subject, login, loginLc, email, createdAt, lastUsedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        IDENTITY_COLUMNS,
      p.provider,
      p.issuer,
      p.subject,
      p.login,
      p.login.toLowerCase(),
      p.email,
      p.createdAt ?? now,
      p.lastUsedAt ?? now,
    )
    .one();
}

/** A sign-in with this identity: when, and the provider's latest verified email (if it sent one). */
function touchIdentity(
  sql: SqlStorage,
  ref: SignIn.IdentityRef,
  email: string | null,
): SignIn.IdentityVal | undefined {
  return sql
    .exec(
      "UPDATE SignInIdentity SET lastUsedAt = ?, email = COALESCE(?, email) WHERE provider = ? AND issuer = ? AND subject = ? RETURNING " +
        IDENTITY_COLUMNS,
      Date.now(),
      email,
      ref.provider,
      ref.issuer,
      ref.subject,
    )
    .next().value as SignIn.IdentityVal | undefined;
}

function deleteIdentity(
  sql: SqlStorage,
  ref: SignIn.IdentityRef,
): SignIn.IdentityVal | undefined {
  return sql
    .exec(
      "DELETE FROM SignInIdentity WHERE provider = ? AND issuer = ? AND subject = ? RETURNING " +
        IDENTITY_COLUMNS,
      ref.provider,
      ref.issuer,
      ref.subject,
    )
    .next().value as SignIn.IdentityVal | undefined;
}

function selectSetting(sql: SqlStorage, key: string): unknown {
  const r = sql
    .exec("SELECT value FROM SignInSetting WHERE key = ?", key)
    .next().value as { value: string } | undefined;
  return r !== undefined ? JSON.parse(r.value) : undefined;
}

function upsertSetting(sql: SqlStorage, key: string, value: unknown): void {
  sql.exec(
    "INSERT INTO SignInSetting (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    key,
    JSON.stringify(value),
  );
}

function selectInvites(sql: SqlStorage): SignIn.InviteVal[] {
  return sql
    .exec<SignIn.InviteVal>(
      "SELECT " +
        INVITE_COLUMNS +
        " FROM SignInInvite ORDER BY createdAt DESC, email LIMIT " +
        MAX_INVITES,
    )
    .toArray();
}

function countInvites(sql: SqlStorage): number {
  return (
    sql.exec("SELECT count(*) AS n FROM SignInInvite").next().value as {
      n: number;
    }
  ).n;
}

/** The first unused invite for one of these (verified, lowercased) emails. */
function selectOpenInvite(
  sql: SqlStorage,
  emails: readonly string[],
): SignIn.InviteVal | undefined {
  if (emails.length === 0) return undefined;
  return sql
    .exec(
      "SELECT " +
        INVITE_COLUMNS +
        " FROM SignInInvite WHERE usedBy IS NULL AND email IN (SELECT value FROM json_each(?)) LIMIT 1",
      JSON.stringify(emails),
    )
    .next().value as SignIn.InviteVal | undefined;
}

function insertInvite(
  sql: SqlStorage,
  p: SignIn.InviteDef & Partial<SignIn.InviteVal>,
): SignIn.InviteVal | undefined {
  return sql
    .exec(
      "INSERT INTO SignInInvite (email, invitedBy, createdAt, usedBy, usedAt) VALUES (?, ?, ?, ?, ?) ON CONFLICT (email) DO NOTHING RETURNING " +
        INVITE_COLUMNS,
      p.email,
      p.invitedBy,
      p.createdAt ?? Date.now(),
      p.usedBy ?? null,
      p.usedAt ?? null,
    )
    .next().value as SignIn.InviteVal | undefined;
}

function useInvite(
  sql: SqlStorage,
  ref: SignIn.InviteRef,
  login: string,
): SignIn.InviteVal | undefined {
  return sql
    .exec(
      "UPDATE SignInInvite SET usedBy = ?, usedAt = ? WHERE email = ? AND usedBy IS NULL RETURNING " +
        INVITE_COLUMNS,
      login,
      Date.now(),
      ref.email,
    )
    .next().value as SignIn.InviteVal | undefined;
}

function deleteInvite(
  sql: SqlStorage,
  ref: SignIn.InviteRef,
): SignIn.InviteVal | undefined {
  return sql
    .exec(
      "DELETE FROM SignInInvite WHERE email = ? RETURNING " + INVITE_COLUMNS,
      ref.email,
    )
    .next().value as SignIn.InviteVal | undefined;
}

/** A person's sign-in link, replacing any they had (at most one per account). */
function upsertLink(sql: SqlStorage, p: SignIn.LinkDef): SignIn.LinkVal {
  sql.exec("DELETE FROM SignInLink WHERE loginLc = ?", p.login.toLowerCase());
  return sql
    .exec(
      "INSERT INTO SignInLink (hash, login, loginLc, createdBy, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?) RETURNING " +
        LINK_COLUMNS,
      p.hash,
      p.login,
      p.login.toLowerCase(),
      p.createdBy,
      Date.now(),
      p.expiresAt,
    )
    .one() as SignIn.LinkVal;
}

function selectLink(
  sql: SqlStorage,
  ref: SignIn.LinkRef,
): SignIn.LinkVal | undefined {
  return sql
    .exec(
      "SELECT " + LINK_COLUMNS + " FROM SignInLink WHERE hash = ?",
      ref.hash,
    )
    .next().value as SignIn.LinkVal | undefined;
}

function deleteLink(
  sql: SqlStorage,
  ref: SignIn.LinkRef,
): SignIn.LinkVal | undefined {
  return sql
    .exec(
      "DELETE FROM SignInLink WHERE hash = ? RETURNING " + LINK_COLUMNS,
      ref.hash,
    )
    .next().value as SignIn.LinkVal | undefined;
}

/** Revoke a person's link, if they have one. */
function deleteLinkOf(sql: SqlStorage, login: string): boolean {
  return (
    sql.exec("DELETE FROM SignInLink WHERE loginLc = ?", login.toLowerCase())
      .rowsWritten > 0
  );
}

export {
  signInMigrations as migrations,
  linkMigration,
  upsertLink,
  selectLink,
  deleteLink,
  deleteLinkOf,
  MAX_INVITES,
  MAX_IDENTITIES,
  selectIdentity,
  selectIdentitiesOf,
  anyIdentityWithEmail,
  insertIdentity,
  touchIdentity,
  deleteIdentity,
  selectSetting,
  upsertSetting,
  selectInvites,
  countInvites,
  selectOpenInvite,
  insertInvite,
  useInvite,
  deleteInvite,
};
