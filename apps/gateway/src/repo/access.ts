// The Repo DO's access table (MODEL.md §2): collaborators (role and ref patterns), team
// grants, protected refs, visibility. Platform owns this section of the Repo DO; other
// streams ask authorize()/can() rather than reading it.
import { rank, type Role } from "../auth/actions";
import type { RepoPolicy } from "../auth/can";

export interface RepoMeta {
  id: number;
  owner: string;
  ownerType: "User" | "Organization" | "Bot";
  name: string;
  visibility: "private" | "public";
  protected: string[];
  createdAt: number;
  /** The owner's account id (Registry), kept here so reads needn't ask the Registry; null on rows from before. */
  ownerId?: number | null;
  /** The repository's tenant (the directory's repo_tenants), stamped on its events. */
  tenant?: number;
}

export interface Collaborator {
  login: string;
  type: string;
  role: Role;
  refs: string[] | null;
  /** The account's id, kept from when ids were (delegation pins principals by id); absent on older rows. */
  id?: number | null;
}

export interface AccessInfo extends RepoMeta {
  collaborators: Collaborator[];
  teams: { slug: string; role: Role }[];
}

/** Policy without the owner's part (base role, Bot owner), which authorize() adds. */
export type RepoPolicyPart = Omit<RepoPolicy, "baseRole" | "botOwner"> & {
  /** Asked with a job (a job token): whether that job is still running here. */
  jobLive?: boolean;
  /** A job token's rate-limit state, when policy() charged it (accounts/ratelimit.ts). */
  rate?: import("../accounts/ratelimit").RateState;
};

// Frozen: version 1 of the Repo DO's "access" migrations (repo/schema.ts), with migrateAccess.
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
export const ACCESS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS access_meta (
    id INTEGER NOT NULL,
    owner TEXT NOT NULL,
    owner_type TEXT NOT NULL,
    name TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private',
    protected TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS collaborators (
    login_lc TEXT PRIMARY KEY,
    login TEXT NOT NULL,
    type TEXT NOT NULL,
    role TEXT NOT NULL,
    refs TEXT
  );
  CREATE TABLE IF NOT EXISTS team_grants (
    slug TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    team_id INTEGER
  );
`;

/**
 * team_grants.team_id: the org's id for the team, never reused (Account DO teams.tid). can()
 * matches grants to a member's teams by id, so a team deleted and made again under its slug
 * doesn't inherit the old team's grants. Rows from before have none and grant nothing.
 */
export function migrateAccess(sql: SqlStorage): void {
  try {
    sql.exec("SELECT team_id FROM team_grants LIMIT 0");
  } catch {
    sql.exec("ALTER TABLE team_grants ADD COLUMN team_id INTEGER");
  }
  // access_meta.owner_id: the owner's account id; rows from before get it on first read (setOwnerId).
  if (
    !sql
      .exec(
        "SELECT 1 FROM pragma_table_info('access_meta') WHERE name = 'owner_id'",
      )
      .toArray().length
  )
    sql.exec("ALTER TABLE access_meta ADD COLUMN owner_id INTEGER");
  // collaborators.account_id: the account's id (delegation's stable principal); rows from before have none.
  if (
    !sql
      .exec(
        "SELECT 1 FROM pragma_table_info('collaborators') WHERE name = 'account_id'",
      )
      .toArray().length
  )
    sql.exec("ALTER TABLE collaborators ADD COLUMN account_id INTEGER");
}

/** Record the owner's account id (the lazy backfill for rows from before it was kept). */
export function setOwnerId(sql: SqlStorage, id: number): void {
  sql.exec("UPDATE access_meta SET owner_id = ? WHERE owner_id IS NULL", id);
}

type Row = Record<string, SqlStorageValue>;

export function readMeta(sql: SqlStorage): RepoMeta | null {
  const r = sql.exec<Row>("SELECT * FROM access_meta LIMIT 1").toArray()[0];
  if (!r) return null;
  return {
    id: r.id as number,
    owner: r.owner as string,
    ownerType: r.owner_type as RepoMeta["ownerType"],
    name: r.name as string,
    visibility: r.visibility as RepoMeta["visibility"],
    protected: JSON.parse(r.protected as string),
    createdAt: r.created_at as number,
    ownerId: (r.owner_id as number | null | undefined) ?? null,
  };
}

export function initAccess(
  sql: SqlStorage,
  m: RepoMeta,
  collaborators: Collaborator[],
): boolean {
  if (readMeta(sql)) return false;
  sql.exec(
    "INSERT INTO access_meta (id, owner, owner_type, name, visibility, protected, created_at, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    m.id,
    m.owner,
    m.ownerType,
    m.name,
    m.visibility,
    JSON.stringify(m.protected),
    m.createdAt,
    m.ownerId ?? null,
  );
  for (const c of collaborators) setCollaborator(sql, c);
  return true;
}

/**
 * The policy as `login` needs it: only their own collaborator row is loaded (bounded), and with
 * `chain` (V2: an agent's ancestors, ≤ 8) theirs too, which cap its role.
 */
export function policyFor(
  sql: SqlStorage,
  login: string | null,
  chain: string[] = [],
): RepoPolicyPart | null {
  const m = readMeta(sql);
  if (!m) return null;
  const collaborators: RepoPolicy["collaborators"] = {};
  const logins = login
    ? [login, ...chain.slice(0, 8)].map((l) => l.toLowerCase())
    : [];
  if (logins.length)
    for (const c of sql.exec<Row>(
      "SELECT login_lc, role, refs FROM collaborators WHERE login_lc IN (SELECT value FROM json_each(?))",
      JSON.stringify(logins),
    ))
      collaborators[c.login_lc as string] = {
        role: c.role as Role,
        refs: c.refs ? JSON.parse(c.refs as string) : null,
      };
  const teams: Record<string, Role> = {};
  for (const t of sql.exec<{ team_id: number; role: Role }>(
    "SELECT team_id, role FROM team_grants WHERE team_id IS NOT NULL LIMIT 500",
  ))
    teams[String(t.team_id)] = t.role;
  return {
    id: m.id,
    owner: m.owner,
    ownerType: m.ownerType === "Organization" ? "Organization" : "User",
    name: m.name,
    visibility: m.visibility,
    collaborators,
    teams,
    protected: m.protected,
    ownerId: m.ownerId ?? null,
  };
}

export function accessInfo(sql: SqlStorage): AccessInfo | null {
  const m = readMeta(sql);
  if (!m) return null;
  const collaborators = sql
    .exec<Row>(
      "SELECT login, type, role, refs FROM collaborators ORDER BY login_lc LIMIT 500",
    )
    .toArray()
    .map((c) => ({
      login: c.login as string,
      type: c.type as string,
      role: c.role as Role,
      refs: c.refs ? (JSON.parse(c.refs as string) as string[]) : null,
    }));
  const teams = sql
    .exec<{ slug: string; role: Role }>(
      "SELECT slug, role FROM team_grants ORDER BY slug LIMIT 500",
    )
    .toArray();
  return { ...m, collaborators, teams };
}

/** A collaborator's pinned account id, or null (not a collaborator, or granted before ids were kept). */
export function collaboratorId(
  sql: SqlStorage,
  login: string,
): { id: number | null; login: string; type: string } | null {
  const r = sql
    .exec<{ account_id: number | null; login: string; type: string }>(
      "SELECT account_id, login, type FROM collaborators WHERE login_lc = ?",
      login.toLowerCase(),
    )
    .toArray()[0];
  return r ? { id: r.account_id ?? null, login: r.login, type: r.type } : null;
}

/** Add or change a collaborator; returns the previous role, or null if new. */
export function setCollaborator(sql: SqlStorage, c: Collaborator): Role | null {
  const lc = c.login.toLowerCase();
  const prev =
    sql
      .exec<{ role: Role }>(
        "SELECT role FROM collaborators WHERE login_lc = ?",
        lc,
      )
      .toArray()[0]?.role ?? null;
  sql.exec(
    "INSERT OR REPLACE INTO collaborators (login_lc, login, type, role, refs, account_id) VALUES (?, ?, ?, ?, ?, ?)",
    lc,
    c.login,
    c.type,
    c.role,
    c.refs ? JSON.stringify(c.refs) : null,
    c.id ?? null,
  );
  return prev;
}

export function removeCollaborator(
  sql: SqlStorage,
  login: string,
): Role | null {
  const lc = login.toLowerCase();
  const prev =
    sql
      .exec<{ role: Role }>(
        "SELECT role FROM collaborators WHERE login_lc = ?",
        lc,
      )
      .toArray()[0]?.role ?? null;
  sql.exec("DELETE FROM collaborators WHERE login_lc = ?", lc);
  return prev;
}

export function setTeamGrant(
  sql: SqlStorage,
  slug: string,
  role: Role | null,
  teamId: number | null = null,
): void {
  if (role)
    sql.exec(
      "INSERT OR REPLACE INTO team_grants (slug, role, team_id) VALUES (?, ?, ?)",
      slug,
      role,
      teamId,
    );
  else sql.exec("DELETE FROM team_grants WHERE slug = ?", slug);
}

export function setProtected(sql: SqlStorage, patterns: string[]): void {
  sql.exec("UPDATE access_meta SET protected = ?", JSON.stringify(patterns));
}

export function setVisibility(sql: SqlStorage, v: "private" | "public"): void {
  sql.exec("UPDATE access_meta SET visibility = ?", v);
}

// ---- invitations (threat review H6; migrations/access/0002-invitations.sql) ----

/** How long an invitation waits to be accepted. */
export const INVITATION_TTL_MS = 7 * 86_400_000;
/** The most new invitations a repository makes in 24 hours. */
export const INVITATIONS_PER_DAY = 50;

export interface Invitation {
  id: number;
  login: string;
  type: string;
  accountId: number;
  /** An agent invitee's owner (login), who holds a copy and may answer for it; null for people. */
  owner: string | null;
  role: Role;
  refs: string[] | null;
  inviter: string;
  inviterId: number | null;
  createdAt: number;
  expiresAt: number;
}

const toInvitation = (r: Row): Invitation => ({
  id: r.id as number,
  login: r.login as string,
  type: r.type as string,
  accountId: r.account_id as number,
  owner: (r.owner as string | null) ?? null,
  role: r.role as Role,
  refs: r.refs ? (JSON.parse(r.refs as string) as string[]) : null,
  inviter: r.inviter as string,
  inviterId: (r.inviter_id as number | null) ?? null,
  createdAt: r.created_at as number,
  expiresAt: r.expires_at as number,
});

/** What inviting did: added them (they already held the role or more), invited them, or refused (the day's cap). */
export type InviteOutcome =
  | { added: Role | null }
  | { invitation: Invitation; renewed: boolean }
  | { limited: true };

/**
 * Invite `c`, or change their pending invitation (it keeps its id and gets a new week). Someone who
 * already holds `c.role` or more as a collaborator is changed at once: nothing they could refuse.
 * A new invitation counts toward the day's cap; a changed one doesn't. Expired ones are dropped first.
 */
export function invite(
  sql: SqlStorage,
  c: Collaborator & { id: number; owner?: string | null },
  by: { login: string; id: number | null },
  now: number,
  newId: () => number,
): InviteOutcome {
  sql.exec("DELETE FROM repo_invitations WHERE expires_at <= ?", now);
  sql.exec("DELETE FROM repo_invitations_made WHERE at <= ?", now - 86_400_000);
  const lc = c.login.toLowerCase();
  const held =
    sql
      .exec<{ role: Role }>(
        "SELECT role FROM collaborators WHERE login_lc = ?",
        lc,
      )
      .toArray()[0]?.role ?? null;
  if (held && rank(held) >= rank(c.role))
    return { added: setCollaborator(sql, c) };
  const prev = sql
    .exec<Row>("SELECT * FROM repo_invitations WHERE login_lc = ?", lc)
    .toArray()[0];
  if (
    !prev &&
    sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM repo_invitations_made")
      .one().n >= INVITATIONS_PER_DAY
  )
    return { limited: true };
  const id = prev ? (prev.id as number) : newId();
  sql.exec(
    "INSERT OR REPLACE INTO repo_invitations (id, login_lc, login, type, account_id, owner, role, refs, inviter, inviter_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    lc,
    c.login,
    c.type,
    c.id,
    c.owner ?? null,
    c.role,
    c.refs ? JSON.stringify(c.refs) : null,
    by.login,
    by.id,
    now,
    now + INVITATION_TTL_MS,
  );
  if (!prev) sql.exec("INSERT INTO repo_invitations_made (at) VALUES (?)", now);
  return {
    invitation: toInvitation(
      sql.exec<Row>("SELECT * FROM repo_invitations WHERE id = ?", id).one(),
    ),
    renewed: !!prev,
  };
}

/** Pending invitations, oldest first (≤ 50 a day for 7 days: ≤ 350). */
export function invitations(sql: SqlStorage, now: number): Invitation[] {
  return sql
    .exec<Row>(
      "SELECT * FROM repo_invitations WHERE expires_at > ? ORDER BY created_at, id LIMIT 500",
      now,
    )
    .toArray()
    .map(toInvitation);
}

/** Drop invitation `id` (cancelled, declined or accepted); `accountId` limits it to that invitee's. Returns it, or null. */
export function dropInvitation(
  sql: SqlStorage,
  id: number,
  accountId?: number,
): Invitation | null {
  const r = sql
    .exec<Row>("SELECT * FROM repo_invitations WHERE id = ?", id)
    .toArray()[0];
  if (!r || (accountId !== undefined && r.account_id !== accountId))
    return null;
  sql.exec("DELETE FROM repo_invitations WHERE id = ?", id);
  return toInvitation(r);
}
