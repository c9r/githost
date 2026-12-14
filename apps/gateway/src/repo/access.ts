// The Repo DO's access table (MODEL.md §2): collaborators (role and ref patterns), team
// grants, protected refs, visibility. Platform owns this section of the Repo DO; other
// streams ask authorize()/can() rather than reading it.
import type { SqlStorage } from "@cloudflare/workers-types";
import { rank, type Role } from "../auth/actions";
import type { RateState } from "../accounts/ratelimit";
import type { RepoPolicy } from "../auth/can";

export interface RepoMeta {
  id: number;
  owner: string;
  ownerType: "User" | "Organization" | "Bot";
  name: string;
  visibility: "private" | "public";
  protected: string[];
  createdAt: number;
  /** The owner's account id (directory), kept here so reads needn't ask the directory; null on rows from before. */
  ownerId?: number | null;
  /** The repository's tenant (the directory's repo_tenants), stamped on its events. */
  tenant?: number | undefined;
}

export interface Collaborator {
  login: string;
  type: string;
  role: Role;
  refs: string[] | null;
  /** Folders and files its writes are narrowed to (null: every path); see auth/paths.ts. */
  paths: string[] | null;
  /** The account's id, kept from when ids were (delegation pins principals by id); absent on older rows. */
  id?: number | null;
}

/** A team's grant on the repository, by slug; `teamId` is the org's id for the team (absent on rows from before ids). */
export interface TeamGrant {
  slug: string;
  role: Role;
  teamId: number | undefined;
}

/** Policy without the owner's part (base role, Bot owner), which authorize() adds. */
export type RepoPolicyPart = Omit<RepoPolicy, "baseRole" | "botOwner"> & {
  /** Asked with a job (a job token): whether that job is still running here. */
  jobLive?: boolean | undefined;
  /** A job token's rate-limit state, when policy() charged it (accounts/ratelimit.ts). */
  rate?: RateState | undefined;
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
    sql
      .exec(
        "SELECT 1 FROM pragma_table_info('access_meta') WHERE name = 'owner_id'",
      )
      .toArray().length === 0
  )
    sql.exec("ALTER TABLE access_meta ADD COLUMN owner_id INTEGER");
  // collaborators.account_id: the account's id (delegation's stable principal); rows from before have none.
  if (
    sql
      .exec(
        "SELECT 1 FROM pragma_table_info('collaborators') WHERE name = 'account_id'",
      )
      .toArray().length === 0
  )
    sql.exec("ALTER TABLE collaborators ADD COLUMN account_id INTEGER");
}

/** Record the owner's account id (the lazy backfill for rows from before it was kept). */
export function setOwnerId(sql: SqlStorage, id: number): void {
  sql.exec("UPDATE access_meta SET owner_id = ? WHERE owner_id IS NULL", id);
}

// The tables' rows as SQL gives them (migrateAccess has added every column): absence is null.
type MetaRow = {
  id: number;
  owner: string;
  owner_type: RepoMeta["ownerType"];
  name: string;
  visibility: RepoMeta["visibility"];
  protected: string;
  created_at: number;
  owner_id: number | null;
};
type InvitationRow = {
  id: number;
  login: string;
  type: string;
  account_id: number;
  owner: string | null;
  role: Role;
  refs: string | null;
  paths: string | null;
  inviter: string;
  inviter_id: number | null;
  created_at: number;
  expires_at: number;
};

/** A row's ref patterns (null: every ref), as setCollaborator and invite store them. */
const refsOf = (json: string | null): string[] | null =>
  json === null ? null : (JSON.parse(json) as string[]);
const refsJson = (refs: string[] | null): string | null =>
  refs === null ? null : JSON.stringify(refs);

/** The repository's meta row; undefined before initAccess. Its ownerId is always read (null: not kept yet). */
export function readMeta(
  sql: SqlStorage,
): (RepoMeta & { ownerId: number | null }) | undefined {
  const r = sql.exec<MetaRow>("SELECT * FROM access_meta LIMIT 1").toArray()[0];
  if (r === undefined) return undefined;
  return {
    id: r.id,
    owner: r.owner,
    ownerType: r.owner_type,
    name: r.name,
    visibility: r.visibility,
    protected: JSON.parse(r.protected) as string[],
    createdAt: r.created_at,
    ownerId: r.owner_id,
  };
}

export function initAccess(
  sql: SqlStorage,
  m: RepoMeta,
  collaborators: Collaborator[],
): boolean {
  if (readMeta(sql) !== undefined) return false;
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
 * `chain` (V2: an agent's ancestors, ≤ 8) theirs too, which cap its role. `teams` is empty: the
 * caller's teams are the owner's to say, so the grants of those teams are read once they're known
 * (teamGrants; repo.ts access()).
 */
export function policyFor(
  sql: SqlStorage,
  login: string | null,
  chain: string[] = [],
): RepoPolicyPart | null {
  const m = readMeta(sql);
  if (m === undefined) return null;
  const collaborators = new Map<
    string,
    { role: Role; refs: string[] | undefined; paths: string[] | undefined }
  >();
  // Anonymous callers come as null, or as the anonymous subject's login, "".
  const logins =
    login === null || login === ""
      ? []
      : [login, ...chain.slice(0, 8)].map((l) => l.toLowerCase());
  if (logins.length > 0)
    for (const c of sql.exec<{
      login_lc: string;
      role: Role;
      refs: string | null;
      paths: string | null;
    }>(
      "SELECT login_lc, role, refs, paths FROM collaborators WHERE login_lc IN (SELECT value FROM json_each(?))",
      JSON.stringify(logins),
    ))
      collaborators.set(c.login_lc, {
        role: c.role,
        refs: refsOf(c.refs) ?? undefined,
        paths: refsOf(c.paths) ?? undefined,
      });
  return {
    id: m.id,
    owner: m.owner,
    ownerType: m.ownerType === "Organization" ? "Organization" : "User",
    name: m.name,
    visibility: m.visibility,
    collaborators,
    teams: {},
    protected: m.protected,
    ownerId: m.ownerId ?? undefined,
  };
}

/**
 * The grants of the teams `ids` (team ids as the owner's view gives them: OwnerView.membership.teams),
 * by id: one indexed read, however many teams the repository grants.
 */
export function teamGrants(
  sql: SqlStorage,
  ids: readonly string[],
): Record<string, Role> {
  const out: Record<string, Role> = {};
  if (ids.length === 0) return out;
  for (const t of sql.exec<{ team_id: number; role: Role }>(
    "SELECT team_id, role FROM team_grants WHERE team_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(ids.map(Number)),
  ))
    out[String(t.team_id)] = t.role;
  return out;
}

type CollaboratorRow = {
  login: string;
  type: string;
  role: Role;
  refs: string | null;
  paths: string | null;
  account_id: number | null;
};
const toCollaborator = (c: CollaboratorRow): Collaborator => ({
  login: c.login,
  type: c.type,
  role: c.role,
  refs: refsOf(c.refs),
  paths: refsOf(c.paths),
  id: c.account_id,
});

/** A LIKE pattern matching `q` anywhere, its wildcards escaped (with ESCAPE '\\'). */
const likeAnywhere = (q: string) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;

/**
 * A page of the direct collaborators, by login: `limit` of them after the login `after` ("" from
 * the first), skipping `offset` more. Callers ask one past the page to learn whether there's more.
 */
export function collaboratorsAfter(
  sql: SqlStorage,
  after: string,
  limit: number,
  offset = 0,
  q = "",
): Collaborator[] {
  return sql
    .exec<CollaboratorRow>(
      `SELECT login, type, role, refs, paths, account_id FROM collaborators WHERE login_lc > ?${q === "" ? "" : " AND login_lc LIKE ? ESCAPE '\\'"} ORDER BY login_lc LIMIT ? OFFSET ?`,
      after.toLowerCase(),
      ...(q === "" ? [] : [likeAnywhere(q.toLowerCase())]),
      limit,
      offset,
    )
    .toArray()
    .map(toCollaborator);
}

/** Those of `logins` who are direct collaborators (one indexed read). */
export function collaboratorsNamed(
  sql: SqlStorage,
  logins: readonly string[],
): Collaborator[] {
  if (logins.length === 0) return [];
  return sql
    .exec<CollaboratorRow>(
      "SELECT login, type, role, refs, paths, account_id FROM collaborators WHERE login_lc IN (SELECT value FROM json_each(?)) ORDER BY login_lc",
      JSON.stringify(logins.map((l) => l.toLowerCase())),
    )
    .toArray()
    .map(toCollaborator);
}

/** How many direct collaborators the repository has. */
/** How many direct collaborators; with `q`, those whose login contains it. */
export function collaboratorCount(sql: SqlStorage, q = ""): number {
  return q === ""
    ? sql.exec<{ n: number }>("SELECT count(*) AS n FROM collaborators").one().n
    : sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM collaborators WHERE login_lc LIKE ? ESCAPE '\\'",
          likeAnywhere(q.toLowerCase()),
        )
        .one().n;
}

/** A page of the team grants, by slug, as collaboratorsAfter pages collaborators. */
export function teamGrantsAfter(
  sql: SqlStorage,
  after: string,
  limit: number,
  offset = 0,
): TeamGrant[] {
  return sql
    .exec<{ slug: string; role: Role; team_id: number | null }>(
      "SELECT slug, role, team_id FROM team_grants WHERE slug > ? ORDER BY slug LIMIT ? OFFSET ?",
      after,
      limit,
      offset,
    )
    .toArray()
    .map((t) => ({
      slug: t.slug,
      role: t.role,
      teamId: t.team_id ?? undefined,
    }));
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
  return r === undefined
    ? null
    : { id: r.account_id, login: r.login, type: r.type };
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
    "INSERT OR REPLACE INTO collaborators (login_lc, login, type, role, refs, paths, account_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    lc,
    c.login,
    c.type,
    c.role,
    refsJson(c.refs),
    refsJson(c.paths),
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
  if (role !== null)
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
  paths: string[] | null;
  inviter: string;
  inviterId: number | null;
  createdAt: number;
  expiresAt: number;
}

const toInvitation = (r: InvitationRow): Invitation => ({
  id: r.id,
  login: r.login,
  type: r.type,
  accountId: r.account_id,
  owner: r.owner,
  role: r.role,
  refs: refsOf(r.refs),
  paths: refsOf(r.paths),
  inviter: r.inviter,
  inviterId: r.inviter_id,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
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
  if (held !== null && rank(held) >= rank(c.role))
    return { added: setCollaborator(sql, c) };
  const prev = sql
    .exec<InvitationRow>(
      "SELECT * FROM repo_invitations WHERE login_lc = ?",
      lc,
    )
    .toArray()[0];
  if (
    prev === undefined &&
    sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM repo_invitations_made")
      .one().n >= INVITATIONS_PER_DAY
  )
    return { limited: true };
  const id = prev === undefined ? newId() : prev.id;
  sql.exec(
    "INSERT OR REPLACE INTO repo_invitations (id, login_lc, login, type, account_id, owner, role, refs, paths, inviter, inviter_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    lc,
    c.login,
    c.type,
    c.id,
    c.owner ?? null,
    c.role,
    refsJson(c.refs),
    refsJson(c.paths),
    by.login,
    by.id,
    now,
    now + INVITATION_TTL_MS,
  );
  if (prev === undefined)
    sql.exec("INSERT INTO repo_invitations_made (at) VALUES (?)", now);
  return {
    invitation: toInvitation(
      sql
        .exec<InvitationRow>("SELECT * FROM repo_invitations WHERE id = ?", id)
        .one(),
    ),
    renewed: prev !== undefined,
  };
}

/** Pending invitations, oldest first (≤ 50 a day for 7 days: ≤ 350). */
export function invitations(sql: SqlStorage, now: number): Invitation[] {
  return sql
    .exec<InvitationRow>(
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
    .exec<InvitationRow>("SELECT * FROM repo_invitations WHERE id = ?", id)
    .toArray()[0];
  if (
    r === undefined ||
    (accountId !== undefined && r.account_id !== accountId)
  )
    return null;
  sql.exec("DELETE FROM repo_invitations WHERE id = ?", id);
  return toInvitation(r);
}
