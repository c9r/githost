// The signin aspect's D1 (auth's `signin`, migrations/d1-signin/): queries built apart from running
// them (backend-d1's Query<T>, run with @githost/directory/d1's reads, batches and writes), so a
// route that needs several runs one batch, and every write is one batch behind the schema guard.
// Every statement is by primary key or an index, over a bounded number of rows.
import {
  query,
  refuse,
  write,
  type Query,
  type Reads,
  type Writer,
} from "@githost/directory/d1";
import type * as Service from "../service/service.ts";

/** The migrations this code was written against (the schema guard counts them). */
const SIGNIN_MIGRATIONS: readonly string[] = [
  "0001-signin.sql",
  "0002-joins.sql",
  "0003-links.sql",
  "0004-device.sql",
  "0005-role-compare.sql",
];

/** Most identities one person may link, and most invites listed. */
const MAX_IDENTITIES = 10;
const MAX_INVITES = 1000;

/** A writer for the signin database, for the request's reads. */
function writer(reads: Reads): Writer {
  return { reads, expected: SIGNIN_MIGRATIONS.length };
}

/** An external identity: the provider, its issuer and the provider's stable id for the person. */
interface IdentityRef {
  readonly provider: Service.Provider;
  readonly issuer: string;
  readonly subject: string;
}

/** An identity as stored: whose it is, and when it was linked and last used. */
interface IdentityVal extends IdentityRef {
  readonly accountId: number;
  readonly email: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
}

type IdentityRow = {
  provider: string;
  issuer: string;
  subject: string;
  account_id: number;
  email: string | null;
  created_at: number;
  last_used_at: number | null;
};

const IDENTITY_COLUMNS =
  "provider, issuer, subject, account_id, email, created_at, last_used_at";

const PROVIDERS: ReadonlySet<string> = new Set<Service.Provider>([
  "github",
  "google",
  "oidc",
]);

function isProvider(value: string): value is Service.Provider {
  return PROVIDERS.has(value);
}

function fromIdentityRow(row: IdentityRow): IdentityVal {
  if (!isProvider(row.provider))
    throw new Error("identity row: unknown provider " + row.provider);
  return {
    provider: row.provider,
    issuer: row.issuer,
    subject: row.subject,
    accountId: row.account_id,
    email: row.email,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

function identityQuery(ref: IdentityRef): Query<IdentityRow[]> {
  return {
    sql:
      "SELECT " +
      IDENTITY_COLUMNS +
      " FROM identities WHERE provider = ? AND issuer = ? AND subject = ?",
    params: [ref.provider, ref.issuer, ref.subject],
  };
}

/** The identity, if it's linked to anyone. One subrequest. */
async function selectIdentity(
  reads: Reads,
  ref: IdentityRef,
): Promise<IdentityVal | undefined> {
  const [row] = await query(reads, identityQuery(ref));
  return row === undefined ? undefined : fromIdentityRow(row);
}

/** A person's linked identities, oldest first. One subrequest. */
async function selectIdentitiesOf(
  reads: Reads,
  accountId: number,
): Promise<IdentityVal[]> {
  const rows = await query<IdentityRow>(reads, {
    sql:
      "SELECT " +
      IDENTITY_COLUMNS +
      " FROM identities WHERE account_id = ? ORDER BY created_at LIMIT ?",
    params: [accountId, MAX_IDENTITIES],
  });
  return rows.map(fromIdentityRow);
}

/** Link an identity to a person, as it's first used; refused when the person has MAX_IDENTITIES. */
function insertIdentityQuery(
  identity: IdentityVal,
): readonly [Query<{ reason: string }[]>, Query<IdentityRow[]>] {
  return [
    refuse(
      "admission",
      "(SELECT count(*) FROM identities WHERE account_id = ?) >= ?",
      [identity.accountId, MAX_IDENTITIES],
    ),
    {
      sql:
        "INSERT INTO identities (" +
        IDENTITY_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING " +
        IDENTITY_COLUMNS,
      params: [
        identity.provider,
        identity.issuer,
        identity.subject,
        identity.accountId,
        identity.email,
        identity.createdAt,
        identity.lastUsedAt,
      ],
    },
  ];
}

/**
 * Link an identity to a signed-in person: refused when the person has MAX_IDENTITIES; an identity
 * that's someone's already is left as it is. The batch's last result is whose the identity is now.
 */
function linkIdentityQuery(
  identity: IdentityVal,
): readonly [
  Query<{ reason: string }[]>,
  Query<IdentityRow[]>,
  Query<IdentityRow[]>,
] {
  const [admission, insert] = insertIdentityQuery(identity);
  return [
    admission,
    {
      ...insert,
      sql: insert.sql.replace(
        ") RETURNING ",
        ") ON CONFLICT (provider, issuer, subject) DO NOTHING RETURNING ",
      ),
    },
    identityQuery(identity),
  ];
}

/** A sign-in with this identity: when, and the provider's latest verified email if it sent one. */
function touchIdentityQuery(
  ref: IdentityRef,
  email: string | null,
  now: number,
): Query<IdentityRow[]> {
  return {
    sql:
      "UPDATE identities SET last_used_at = ?, email = coalesce(?, email) " +
      "WHERE provider = ? AND issuer = ? AND subject = ? RETURNING " +
      IDENTITY_COLUMNS,
    params: [now, email, ref.provider, ref.issuer, ref.subject],
  };
}

/**
 * Unlink an identity of `accountId`'s, refused ("stale") unless the person still has the `held`
 * identities the caller decided from, so two unlinks at once can't leave nobody a way in.
 */
function deleteIdentityQuery(
  ref: IdentityRef,
  accountId: number,
  held: number,
): readonly [Query<{ reason: string }[]>, Query<IdentityRow[]>] {
  return [
    refuse(
      "stale",
      "(SELECT count(*) FROM identities WHERE account_id = ?) != ?",
      [accountId, held],
    ),
    {
      sql:
        "DELETE FROM identities WHERE provider = ? AND issuer = ? AND subject = ? AND account_id = ? RETURNING " +
        IDENTITY_COLUMNS,
      params: [ref.provider, ref.issuer, ref.subject, accountId],
    },
  ];
}

/** Is any of these (verified, lowercased) emails already a person's? */
function emailInUseQuery(
  emails: readonly string[],
): Query<{ found: number }[]> {
  return {
    sql: "SELECT 1 AS found FROM identities WHERE email IN (SELECT value FROM json_each(?)) LIMIT 1",
    params: [JSON.stringify(emails)],
  };
}

// ---- settings

/** Every setting, as stored (JSON values). */
function settingsQuery(): Query<{ key: string; value: string }[]> {
  return { sql: "SELECT key, value FROM settings", params: [] };
}

function upsertSettingQuery(
  key: string,
  value: unknown,
): Query<{ key: string }[]> {
  return {
    sql:
      "INSERT INTO settings (key, value) VALUES (?, ?) " +
      "ON CONFLICT (key) DO UPDATE SET value = excluded.value RETURNING key",
    params: [key, JSON.stringify(value)],
  };
}

/**
 * The first-administrator claim: refused ("claimed") when someone else has it. The same person's
 * claim again is no change, so a claim that stopped partway can be finished.
 */
function claimQuery(
  accountId: number,
  at: number,
): readonly [Query<{ reason: string }[]>, Query<{ key: string }[]>] {
  return [
    refuse(
      "claimed",
      "EXISTS (SELECT 1 FROM settings WHERE key = 'claimed' " +
        "AND json_extract(value, '$.accountId') IS NOT ?)",
      [accountId],
    ),
    {
      sql:
        "INSERT INTO settings (key, value) VALUES ('claimed', ?) " +
        "ON CONFLICT (key) DO NOTHING RETURNING key",
      params: [JSON.stringify({ accountId, at })],
    },
  ];
}

// ---- joins in progress

/**
 * This identity's join key: the one it has (a join that stopped), else `key`; either way stamped
 * now, so a join in progress is never old enough to sweep.
 */
function joinKeyQuery(
  ref: IdentityRef,
  key: string,
  at: number,
): Query<{ join_key: string }[]> {
  return {
    sql:
      "INSERT INTO joins (provider, issuer, subject, join_key, created_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (provider, issuer, subject) DO UPDATE SET created_at = excluded.created_at " +
      "RETURNING join_key",
    params: [ref.provider, ref.issuer, ref.subject, key, at],
  };
}

/**
 * The sweep's take: at most `limit` joins started before `before` and never finished, deleted now,
 * so a join that starts again gets a fresh key the release can't touch. Their keys.
 */
function takeStaleJoinsQuery(
  before: number,
  limit: number,
): Query<{ join_key: string }[]> {
  return {
    sql:
      "DELETE FROM joins WHERE rowid IN (SELECT rowid FROM joins WHERE created_at < ? " +
      "ORDER BY created_at LIMIT ?) RETURNING join_key",
    params: [before, limit],
  };
}

/** The join is done: its identity is linked. */
function deleteJoinQuery(ref: IdentityRef): Query<{ join_key: string }[]> {
  return {
    sql: "DELETE FROM joins WHERE provider = ? AND issuer = ? AND subject = ? RETURNING join_key",
    params: [ref.provider, ref.issuer, ref.subject],
  };
}

// ---- sign-in links

type LinkRow = {
  hash: string;
  account_id: number;
  created_by: number;
  created_at: number;
  expires_at: number;
};

const LINK_COLUMNS = "hash, account_id, created_by, created_at, expires_at";

/** A person's sign-in link, replacing any they had: one statement each, in one batch. */
function issueLinkQueries(
  link: LinkRow,
): readonly [Query<LinkRow[]>, Query<LinkRow[]>] {
  return [
    {
      sql: "DELETE FROM links WHERE account_id = ? RETURNING " + LINK_COLUMNS,
      params: [link.account_id],
    },
    {
      sql:
        "INSERT INTO links (" +
        LINK_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?) RETURNING " +
        LINK_COLUMNS,
      params: [
        link.hash,
        link.account_id,
        link.created_by,
        link.created_at,
        link.expires_at,
      ],
    },
  ];
}

/** A link that's still good, by its code's hash. */
function liveLinkQuery(hash: string, now: number): Query<LinkRow[]> {
  return {
    sql:
      "SELECT " +
      LINK_COLUMNS +
      " FROM links WHERE hash = ? AND expires_at > ?",
    params: [hash, now],
  };
}

/** Revoke a person's link. */
function revokeLinkQuery(accountId: number): Query<LinkRow[]> {
  return {
    sql: "DELETE FROM links WHERE account_id = ? RETURNING " + LINK_COLUMNS,
    params: [accountId],
  };
}

/**
 * Follow a sign-in link with the identity a provider vouched for, in one batch: refused ("stale")
 * unless the link is good, and ("admission") when its account has MAX_IDENTITIES; the identity
 * linked to the link's account unless it's someone's already; then whose it is now; and the link
 * used up only when the identity is its account's, so one linked elsewhere leaves it usable.
 */
function useLinkQueries(
  hash: string,
  identity: Omit<IdentityVal, "accountId">,
  now: number,
): readonly [
  Query<{ reason: string }[]>,
  Query<{ reason: string }[]>,
  Query<IdentityRow[]>,
  Query<IdentityRow[]>,
  Query<LinkRow[]>,
] {
  const ofLink = "(SELECT account_id FROM links WHERE hash = ?)";
  return [
    refuse(
      "stale",
      "NOT EXISTS (SELECT 1 FROM links WHERE hash = ? AND expires_at > ?)",
      [hash, now],
    ),
    refuse(
      "admission",
      "(SELECT count(*) FROM identities WHERE account_id = " +
        ofLink +
        ") >= ? AND NOT EXISTS (SELECT 1 FROM identities " +
        "WHERE provider = ? AND issuer = ? AND subject = ?)",
      [
        hash,
        MAX_IDENTITIES,
        identity.provider,
        identity.issuer,
        identity.subject,
      ],
    ),
    {
      sql:
        "INSERT INTO identities (" +
        IDENTITY_COLUMNS +
        ") SELECT ?, ?, ?, account_id, ?, ?, ? FROM links WHERE hash = ? " +
        "ON CONFLICT (provider, issuer, subject) DO NOTHING RETURNING " +
        IDENTITY_COLUMNS,
      params: [
        identity.provider,
        identity.issuer,
        identity.subject,
        identity.email,
        identity.createdAt,
        identity.lastUsedAt,
        hash,
      ],
    },
    identityQuery(identity),
    {
      sql:
        "DELETE FROM links WHERE hash = ? AND account_id = " +
        "(SELECT account_id FROM identities WHERE provider = ? AND issuer = ? AND subject = ?) " +
        "RETURNING " +
        LINK_COLUMNS,
      params: [hash, identity.provider, identity.issuer, identity.subject],
    },
  ];
}

// ---- invites

type InviteRow = {
  email: string;
  invited_by: number;
  created_at: number;
  used_by: number | null;
  used_at: number | null;
};

const INVITE_COLUMNS = "email, invited_by, created_at, used_by, used_at";

function fromInviteRow(row: InviteRow): Service.Invite {
  return {
    email: row.email,
    invitedBy: row.invited_by,
    createdAt: row.created_at,
    usedBy: row.used_by,
    usedAt: row.used_at,
  };
}

function invitesQuery(): Query<InviteRow[]> {
  return {
    sql:
      "SELECT " +
      INVITE_COLUMNS +
      " FROM invites ORDER BY created_at DESC LIMIT " +
      String(MAX_INVITES),
    params: [],
  };
}

/**
 * Invite an email; inviting it again keeps the first invitation. A new one only while the list
 * holds fewer than MAX_INVITES: past that, no row (the caller's 409).
 */
function insertInviteQuery(
  email: string,
  invitedBy: number,
  at: number,
  usedBy: number | null = null,
  usedAt: number | null = null,
): Query<InviteRow[]> {
  return {
    sql:
      "INSERT INTO invites (" +
      INVITE_COLUMNS +
      ") SELECT ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM invites) < ? " +
      "OR EXISTS (SELECT 1 FROM invites WHERE email = ?) " +
      "ON CONFLICT (email) DO UPDATE SET email = excluded.email RETURNING " +
      INVITE_COLUMNS,
    params: [
      email.toLowerCase(),
      invitedBy,
      at,
      usedBy,
      usedAt,
      MAX_INVITES,
      email.toLowerCase(),
    ],
  };
}

/** Withdraw an invitation nobody has used. */
function deleteInviteQuery(email: string): Query<InviteRow[]> {
  return {
    sql:
      "DELETE FROM invites WHERE email = ? AND used_by IS NULL RETURNING " +
      INVITE_COLUMNS,
    params: [email.toLowerCase()],
  };
}

/** An unused invitation for one of these emails, if any. */
function openInviteQuery(emails: readonly string[]): Query<InviteRow[]> {
  return {
    sql:
      "SELECT " +
      INVITE_COLUMNS +
      " FROM invites WHERE used_by IS NULL AND email IN (SELECT value FROM json_each(?)) LIMIT 1",
    params: [JSON.stringify(emails.map((e) => e.toLowerCase()))],
  };
}

/** Mark an invitation used by the person it let in. */
function useInviteQuery(
  email: string,
  accountId: number,
  at: number,
): Query<InviteRow[]> {
  return {
    sql:
      "UPDATE invites SET used_by = ?, used_at = ? WHERE email = ? AND used_by IS NULL RETURNING " +
      INVITE_COLUMNS,
    params: [accountId, at, email.toLowerCase()],
  };
}

// ---- administrators

function upsertAdminQuery(
  accountId: number,
  since: number,
): Query<{ account_id: number }[]> {
  return {
    sql:
      "INSERT INTO admins (account_id, since) VALUES (?, ?) " +
      "ON CONFLICT (account_id) DO NOTHING RETURNING account_id",
    params: [accountId, since],
  };
}

function deleteAdminQuery(accountId: number): Query<{ account_id: number }[]> {
  return {
    sql: "DELETE FROM admins WHERE account_id = ? RETURNING account_id",
    params: [accountId],
  };
}

export type { IdentityRef, IdentityRow, IdentityVal, InviteRow, LinkRow };
export {
  issueLinkQueries,
  liveLinkQuery,
  revokeLinkQuery,
  useLinkQueries,
  deleteJoinQuery,
  joinKeyQuery,
  takeStaleJoinsQuery,
  linkIdentityQuery,
  MAX_IDENTITIES,
  MAX_INVITES,
  SIGNIN_MIGRATIONS,
  claimQuery,
  deleteAdminQuery,
  deleteIdentityQuery,
  deleteInviteQuery,
  emailInUseQuery,
  fromIdentityRow,
  fromInviteRow,
  identityQuery,
  insertIdentityQuery,
  insertInviteQuery,
  invitesQuery,
  openInviteQuery,
  selectIdentitiesOf,
  selectIdentity,
  settingsQuery,
  touchIdentityQuery,
  upsertAdminQuery,
  upsertSettingQuery,
  useInviteQuery,
  write,
  writer,
};
