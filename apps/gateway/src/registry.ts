import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { CEILINGS } from "./ceilings";
import { budgetEntryPoints, CountedDurableObject } from "./counted";
import { pitrPrepare, type PitrResult, type PitrTarget } from "./pitr";
import { applyAspectMigrations, baseline, type Migration } from "./migrate";
import type { Env } from "./env";
import { migrateD1 } from "./d1migrate";
import {
  Mirror,
  mirrorMigrations,
  type MirrorStatus,
  type MirrorTable,
} from "./mirror";
import { warnIfLarge } from "./storagewatch";
import registry0002 from "../migrations/registry/0002-repo-facts.sql";
import registry0004 from "../migrations/registry/0004-tenants.sql";
import registry0005 from "../migrations/registry/0005-contract.sql";
import registry0006 from "../migrations/registry/0006-signin-mirror.sql";
import registry0007 from "../migrations/registry/0007-creator.sql";
import registry0008 from "../migrations/registry/0008-retired.sql";
import registry0009 from "../migrations/registry/0009-reach.sql";
import registry0010 from "../migrations/registry/0010-kinds.sql";
import { PUSHED_AT_STEP_MS } from "./events/emit";

/** What the Registry mirrors to DB_ACCOUNTS (migrations/accounts): every row of these tables. */
export const REGISTRY_MIRROR: readonly MirrorTable[] = [
  {
    name: "accounts",
    key: ["id"],
    cols: [
      "id",
      "login_lc",
      "login",
      "type",
      "owner",
      "site_admin",
      "revoked",
      "created_at",
      "creator_id",
      "retired_at",
    ],
  },
  {
    name: "repos",
    key: ["id"],
    cols: ["id", "full_name_lc", "owner", "name", "handle", "created_at"],
  },
  // Direct grants, retired in v0.3.0 (tenants 4b's contract: every reader asks a tenant). Kept as
  // a slot: the prune cursor names a table by its place in this list.
  {
    name: "grants",
    key: ["repo", "agent"],
    cols: ["repo", "agent", "role"],
    retired: true,
  },
  // Repository search's facts (migrations/registry/0002-repo-facts.sql). Appended: the mirror's
  // prune cursor names a table by its place in this list.
  {
    name: "repo_facts",
    key: ["id"],
    cols: ["id", "name", "description", "default_branch", "pushed_at"],
  },
  // The directory's tenants (migrations/registry/0003-tenants.sql; program reads.md "Tenants").
  { name: "tenants", key: ["id"], cols: ["id", "kind", "hint", "replicas"] },
  { name: "account_tenants", key: ["id"], cols: ["id", "tenant"] },
  { name: "repo_tenants", key: ["id"], cols: ["id", "tenant"] },
  // Sign-in settings and identities (migrations/registry/0006-signin-mirror.sql): GET /api/instance
  // and /api/me/identities read them from D1. Invites stay in the DO.
  { name: "SignInSetting", key: ["key"], cols: ["key", "value"] },
  {
    name: "SignInIdentity",
    key: ["provider", "issuer", "subject"],
    cols: [
      "provider",
      "issuer",
      "subject",
      "login",
      "loginLc",
      "email",
      "createdAt",
      "lastUsedAt",
    ],
    // Sign-in reads identities from D1 (signinUnchanged): an unlink reaches it ahead of any backlog.
    first: true,
  },
  // How many repositories each account reaches (migrations/registry/0009-reach.sql): a site
  // administrator's GET /api/agents reads it from D1.
  { name: "account_reach", key: ["id"], cols: ["id", "repos"] },
];

/**
 * The directory database's split trigger: half of D1's 10 GB cap, so the split (agents into a
 * database of their own: program projects/platform/notebooks/directory-writer.md "Growth") starts
 * with room to run. Past it, every Registry write and alarm warns once a day.
 */
export const D1_SPLIT_BYTES = 5 * 1024 ** 3;

/** Logins a Tenant sends to setReach at once (one Registry call per alarm). */
export const REACH_PAGE = 100;
/** A Tenant sends an unchanged count again after this long (tenant migration 0010): a day. */
export const REACH_RESEND_MS = 86_400_000;

/** A repository turned public or private (its `publicized`/`privatized` event, by its seq). */
export interface VisibilityChange {
  id: number;
  seq: number;
  public: boolean;
}

/** What a Repo DO's state message tells the Registry for repository search (RepoFacts in events/emit.ts), with its repository id and `v`. */
export interface RepoFactsChange {
  id: number;
  v: number;
  description: string | null;
  default_branch: string | null;
  pushed_at: number | null;
}

/** A write's answer: its value, and DB_ACCOUNTS's bookmark once the write reached it (src/d1.ts). */
export interface Written<T> {
  value: T;
  bookmark: string | null;
}
import type * as SignIn from "./signin/signin";
import * as SignInOps from "./signin/signin-ops";
import * as SignInSql from "./signin/signin-sql";
import registry0003 from "../migrations/registry/0003-repos-owner.sql";

export type Role = "reader" | "writer";

export type AccountRef = {
  id: number;
  login: string;
  type: "User" | "Bot" | "Organization";
  owner: string | null;
  /** That owner's type (from its row: null when the owner has been renamed or deleted). */
  ownerType?: "User" | "Bot" | "Organization" | null;
};
export type Kind = "agent" | "user" | "admin";

export interface Principal {
  name: string;
  kind: Kind;
  /** Administrators: `$ACCEPTANCE_TOKEN`, and humans created with `admin: true`. */
  admin: boolean;
}

export type WriterSpec = string | { name: string; refs?: string[] | null };

/**
 * The registry schema from before versions began (githost d3498681), frozen: version 1 of
 * REGISTRY_MIGRATIONS (src/migrate.ts). A change is a new entry at the end of the list.
 */
function registryBaseline(sql: SqlStorage): void {
  // Name lookups (MODEL.md §1): used on create and in directory listings, never on the git
  // or per-repository API path. Credentials live in Account DOs, access in Repo DOs.
  sql.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      login_lc TEXT NOT NULL UNIQUE,
      login TEXT NOT NULL,
      type TEXT NOT NULL,
      owner TEXT,
      site_admin INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS repos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name_lc TEXT NOT NULL UNIQUE,
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      handle TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    -- The index's copy of direct grants, by repository handle, for filtering cross-repo views
    -- (the Index DO replaces it). Roles in the old names: reader, writer, admin.
    CREATE TABLE IF NOT EXISTS grants (
      repo TEXT NOT NULL,
      agent TEXT NOT NULL,
      role TEXT NOT NULL,
      PRIMARY KEY (repo, agent)
    );
    INSERT OR IGNORE INTO accounts (login_lc, login, type, created_at) VALUES ('acceptance', 'acceptance', 'Organization', 0);
    CREATE VIEW IF NOT EXISTS agents AS
      SELECT login AS name, CASE type WHEN 'Bot' THEN 'agent' ELSE 'human' END AS kind, site_admin AS admin, revoked, created_at
      FROM accounts WHERE type != 'Organization';
  `);
  sql.exec("CREATE INDEX IF NOT EXISTS grants_agent ON grants(agent, repo)");
  sql.exec(
    "CREATE TABLE IF NOT EXISTS grant_seq (repo TEXT NOT NULL, agent TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (repo, agent))",
  );
  // The cross-repository index (feed, repo summaries, reviews) moved to the Index DO, and since
  // v0.2.0 lives in each tenant's (src/tenant.ts), fed by the `index` queue; drop what is left here.
  sql.exec(
    "DROP TABLE IF EXISTS events; DROP TABLE IF EXISTS repo_index; DROP TABLE IF EXISTS review_index;",
  );
}

/** This class's schema migrations, in the order they apply. Append only (docs/selfhost/upgrading.md). */
export const REGISTRY_MIGRATIONS: readonly Migration[] = [
  baseline("registry", (s) => registryBaseline(s.sql)),
  // The outbox of the mirror to DB_ACCOUNTS, and every row from before it (src/mirror.ts).
  ...mirrorMigrations(REGISTRY_MIRROR),
  { aspect: "registry", version: 2, name: "repo-facts", sql: registry0002 },
  // Sign-in (src/signin/): identities, settings, invites.
  ...SignInSql.migrations,
  { aspect: "registry", version: 3, name: "repos-owner", sql: registry0003 },
  { aspect: "registry", version: 4, name: "tenants", sql: registry0004 },
  // v0.3.0 contracts: direct grants and private repositories' search facts leave the directory.
  { aspect: "registry", version: 5, name: "contract", sql: registry0005 },
  { aspect: "registry", version: 6, name: "signin-mirror", sql: registry0006 },
  // V2: an agent's creator (the authority edge), mirrored.
  { aspect: "registry", version: 7, name: "creator", sql: registry0007 },
  // V2-3: when an agent was retired, mirrored (mentions of it resolve upward).
  { aspect: "registry", version: 8, name: "retired", sql: registry0008 },
  // How many repositories each account reaches, by its home tenant, mirrored (GET /api/agents).
  { aspect: "registry", version: 9, name: "reach", sql: registry0009 },
  // users-and-agents: a person's kind is "user" in its copy of the agents view.
  { aspect: "registry", version: 10, name: "kinds", sql: registry0010 },
  // One-time sign-in links for existing people (src/signin/).
  SignInSql.linkMigration,
];

/**
 * Singleton (idFromName("registry")): the writer of names (accounts and repositories, with
 * numeric ids) and the direct grants listings filter by. Its SQLite is the source of truth, and
 * it mirrors every change to DB_ACCOUNTS (src/mirror.ts), where every read comes from
 * (src/registry-client.ts). It's on write paths only: no request reads through it.
 */
export class Registry extends CountedDurableObject<Env> {
  // Every invocation (fetch, alarm, each RPC method) has its own subrequest budget (src/counted.ts).
  static {
    budgetEntryPoints(this, CEILINGS.Registry);
  }

  // ---- point-in-time recovery (src/pitr.ts): an administrator's, through /api/admin/pitr ----

  /** Have the next session start at `to` (a time or a bookmark); the bookmark that undoes it. */
  pitr(to: PitrTarget): Promise<PitrResult> {
    return pitrPrepare(this.ctx.storage, to);
  }
  /** End this session, so the next request opens the recovered state. The caller sees an error. */
  restart(): void {
    this.ctx.abort("point-in-time recovery");
  }

  private sql: SqlStorage;
  private mirror: Mirror;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    applyAspectMigrations(ctx.storage, REGISTRY_MIGRATIONS);
    // DB_ACCOUNTS, the read copy this DO writes (src/d1migrate.ts): current before any call.
    void ctx.blockConcurrencyWhile(() =>
      migrateD1(this.sql, env.accounts, "accounts").catch((e) =>
        console.error("DB_ACCOUNTS migration", e),
      ),
    );
    this.mirror = new Mirror(
      ctx,
      () => this.env.accounts,
      REGISTRY_MIRROR,
      () => migrateD1(this.sql, this.env.accounts, "accounts"),
    );
  }

  override async alarm(): Promise<void> {
    await this.mirror.alarm();
    this.mirror.d1SizeCheck("accounts", Date.now(), D1_SPLIT_BYTES);
    // Past 2 GB, a daily warning naming the largest tables (src/storagewatch.ts): the split trigger.
    await warnIfLarge(this.ctx.storage, "the Registry DO");
  }

  /**
   * Every row (or one account's, by login) back to DB_ACCOUNTS, by the alarm: D1 rebuilds from
   * here. `prune`: also delete what D1 has and this DO doesn't (after a recovery to an earlier
   * moment); returns at once, and mirrorStatus() says when it's done.
   */
  async remirror(
    arg?: string | { login?: string | undefined; prune?: boolean | undefined },
  ): Promise<{ queued: number }> {
    const o = typeof arg === "string" ? { login: arg } : (arg ?? {});
    if (o.prune === true) return this.mirror.prune();
    if (o.login === undefined) return { queued: await this.mirror.remirror() };
    const lc = o.login.toLowerCase();
    return {
      queued: await this.mirror.remirror({
        table: "accounts",
        where: "login_lc = ?",
        args: [lc],
      }),
    };
  }

  /** The mirror's progress: keys waiting for D1, and whether a prune is under way or when it finished. */
  mirrorStatus(): MirrorStatus {
    return this.mirror.status();
  }

  /** The value, once this call's changes are in DB_ACCOUNTS (or queued for the alarm). */
  private async written<T>(value: T): Promise<Written<T>> {
    const bookmark = await this.mirror.flush();
    // The directory database's growth trigger, from the size the drain just read (no I/O).
    this.mirror.d1SizeCheck("accounts", Date.now(), D1_SPLIT_BYTES);
    return { value, bookmark };
  }

  /**
   * Every account by login, a page at a time, for the accounts export (docs/selfhost/backup.md): from
   * this object, the source of truth, not the D1 copy, which can lag or miss rows. Admin-only,
   * rare and bounded (at most 500 a call, a keyset on login_lc); the client drives the pages.
   */
  exportAccounts(after = "", limit = 500): AccountItem[] {
    return this.sql
      .exec<{
        name: string;
        id: number;
        type: AccountRef["type"];
        owner: string | null;
        site_admin: number;
        revoked: number;
        created_at: number;
      }>(
        "SELECT login AS name, id, type, owner, site_admin, revoked, created_at FROM accounts WHERE login_lc > lower(?) ORDER BY login_lc LIMIT ?",
        after,
        Math.max(1, Math.min(limit, 500)),
      )
      .toArray()
      .map((a) => ({
        name: a.name,
        id: a.id,
        type: a.type,
        owner: a.owner,
        siteAdmin: a.site_admin !== 0,
        revoked: a.revoked !== 0,
        createdAt: a.created_at,
      }));
  }

  /**
   * The post-deploy call (src/mirror-sync.ts: POST /api/admin/mirror/sync for a site administrator
   * after a deploy by hand, POST /internal/mirror/sync on loopback for serve). Reads never wake this DO,
   * so until something does, DB_ACCOUNTS lacks the tables and rows it holds. Applies the D1 migrations and
   * drains one flush's worth of the outbox (bounded); the caller repeats until `pending` is 0.
   */
  async sync(): Promise<MirrorStatus> {
    await migrateD1(this.sql, this.env.accounts, "accounts");
    await this.mirror.syncStep();
    return this.mirror.status();
  }

  // ---- writes: each returns once its changes are mirrored, with DB_ACCOUNTS's bookmark ----

  /**
   * Claim a login (case-insensitive): its numeric id and tenant, or undefined if taken. Users and
   * organizations are tenants of their own; a Bot belongs to its owner's tenant (its own if the
   * owner is unknown).
   */
  private createAccount(a: {
    login: string;
    type: "User" | "Bot" | "Organization";
    owner?: string | undefined;
    siteAdmin?: boolean | undefined;
    creatorId?: number | undefined;
  }): { id: number; tenant: number } | undefined {
    if (
      this.sql
        .exec(
          "SELECT 1 FROM accounts WHERE login_lc = ?",
          a.login.toLowerCase(),
        )
        .toArray().length > 0
    )
      return undefined;
    return this.ctx.storage.transactionSync(() => {
      const id = this.sql
        .exec<{ id: number }>(
          "INSERT INTO accounts (login_lc, login, type, owner, site_admin, created_at, creator_id) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
          a.login.toLowerCase(),
          a.login,
          a.type,
          a.owner ?? null,
          a.siteAdmin === true ? 1 : 0,
          Date.now(),
          a.type === "Bot" ? (a.creatorId ?? null) : null,
        )
        .one().id;
      const tenant =
        (a.type === "Bot" && a.owner !== undefined
          ? this.tenantOfLogin(a.owner)
          : undefined) ?? id;
      this.sql.exec(
        "INSERT OR REPLACE INTO account_tenants (id, tenant) VALUES (?, ?)",
        id,
        tenant,
      );
      if (tenant === id)
        this.sql.exec(
          "INSERT OR IGNORE INTO tenants (id, kind) VALUES (?, ?)",
          id,
          a.type === "Organization" ? "org" : "person",
        );
      return { id, tenant };
    });
  }

  /** The tenant of the account `login` (any case), or undefined if there's none. */
  private tenantOfLogin(login: string): number | undefined {
    return this.sql
      .exec<{ tenant: number }>(
        "SELECT t.tenant FROM accounts a JOIN account_tenants t ON t.id = a.id WHERE a.login_lc = ?",
        login.toLowerCase(),
      )
      .toArray()[0]?.tenant;
  }

  /** Claim a login, with the owner's id (provenance's on_behalf_of) read in the same call; undefined if taken. */
  async createAccountWithOwner(a: {
    login: string;
    type: "User" | "Bot" | "Organization";
    owner?: string | undefined;
    siteAdmin?: boolean | undefined;
    /** V2: an agent's creator (undefined: a root). */
    creatorId?: number | undefined;
  }): Promise<
    Written<
      | {
          id: number;
          ownerId: number | undefined;
          ownerType: AccountRef["type"] | undefined;
          tenant: number;
        }
      | undefined
    >
  > {
    const made = this.createAccount(a);
    if (made === undefined) return { value: undefined, bookmark: null };
    const o = a.owner !== undefined ? this.accounts([a.owner])[0] : undefined;
    return this.written({
      id: made.id,
      ownerId: o?.id,
      ownerType: o?.type,
      tenant: made.tenant,
    });
  }

  /**
   * Accounts by login (any case), as created, from the source of truth: for write paths that
   * check an account an earlier request made (PUT collaborator, org owners and members, an
   * agent's owner), which a D1 replica may not have yet. Never for reads: every read uses
   * DB_ACCOUNTS (src/registry-client.ts). At most 1000.
   */
  accountsForWrite(logins: string[]): AccountRef[] {
    return this.accounts(logins);
  }

  private accounts(logins: string[]): AccountRef[] {
    return this.sql
      .exec<AccountRef>(
        "SELECT a.id, a.login, a.type, a.owner, o.type AS ownerType FROM accounts a LEFT JOIN accounts o ON o.login_lc = lower(a.owner) WHERE a.login_lc IN (SELECT lower(value) FROM json_each(?))",
        JSON.stringify(logins.slice(0, 1000)),
      )
      .toArray();
  }

  /**
   * Claim `owner/name` for a new repository (its search facts row only when it's public).
   * Returns its id and the owner's account, or why not. The owner and grantees are read here, from
   * the source of truth: an account made a moment ago is there.
   */
  async createRepo(
    owner: string,
    name: string,
    handle: string,
    grants: { login: string; role: string }[],
    /** The most repositories the owner may have (its plan, src/plans); none when absent. */
    max?: number,
    ownedBy?: { logins: string[]; ownerless: boolean },
    visibility: "private" | "public" = "private",
  ): Promise<
    Written<
      | {
          id: number;
          owner: AccountRef;
          tenant: number;
          grantees: AccountRef[];
        }
      | { error: "exists" | "no owner" | "limit" }
      | { error: "not owned"; logins: string[] }
    >
  > {
    const [o] = this.accounts([owner]);
    if (o === undefined)
      return { value: { error: "no owner" }, bookmark: null };
    // Threat review H6: `ownedBy` given, the grants may name only agents those accounts own (the
    // creator and the owner); anyone else is invited once the repository exists.
    // By login: the accounts row keeps the owner's login, not its id (the direct add of PUT
    // collaborator compares ids, from the agent's Account DO, which keeps both).
    if (ownedBy !== undefined) {
      const own = new Set(ownedBy.logins.map((l) => l.toLowerCase()));
      const by = new Map(
        this.accounts(grants.map((g) => g.login)).map((a) => [
          a.login.toLowerCase(),
          a,
        ]),
      );
      const bad = grants.filter((g) => {
        const a = by.get(g.login.toLowerCase());
        // An agent with no owner (only administrators make them, POST /api/principals) is the site's: its keeper, a site admin, may add it.
        if (a?.type === "Bot" && a.owner === null) return !ownedBy.ownerless;
        return (
          a === undefined ||
          a.type !== "Bot" ||
          a.owner === null ||
          !own.has(a.owner.toLowerCase())
        );
      });
      if (bad.length > 0)
        return {
          value: { error: "not owned", logins: bad.map((g) => g.login) },
          bookmark: null,
        };
    }
    const full = `${o.login}/${name}`.toLowerCase();
    if (
      this.sql
        .exec(
          "SELECT 1 FROM repos WHERE full_name_lc = ? OR handle = ?",
          full,
          handle,
        )
        .toArray().length > 0
    )
      return { value: { error: "exists" }, bookmark: null };
    // Counted here, where repositories are created: exact, whatever happened before plans were on.
    if (max !== undefined) {
      if (
        this.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM repos WHERE owner = ?",
            o.login,
          )
          .one().n >= max
      )
        return { value: { error: "limit" }, bookmark: null };
    }
    const tenant = this.tenantOfLogin(o.login) ?? o.id;
    const id = this.ctx.storage.transactionSync(() => {
      const id = this.sql
        .exec<{ id: number }>(
          "INSERT INTO repos (full_name_lc, owner, name, handle, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
          full,
          o.login,
          name,
          handle,
          Date.now(),
        )
        .one().id;
      // Search facts are public repositories' only (a private one's are its tenant's).
      this.sql.exec(
        "INSERT OR REPLACE INTO repo_vis (id, seq, public) VALUES (?, 0, ?)",
        id,
        visibility === "public" ? 1 : 0,
      );
      if (visibility === "public")
        this.sql.exec(
          "INSERT OR REPLACE INTO repo_facts (id, name) VALUES (?, ?)",
          id,
          name,
        );
      this.sql.exec(
        "INSERT OR REPLACE INTO repo_tenants (id, tenant) VALUES (?, ?)",
        id,
        tenant,
      );
      return id;
    });
    return this.written({
      id,
      owner: o,
      tenant,
      grantees: this.accounts(grants.map((g) => g.login)),
    });
  }

  /**
   * Repository search's facts, from the index consumer, in one call per batch off the request path:
   * visibility changes (`publicized`/`privatized` events, by event `seq`) and facts (state
   * messages, by their `v`); a late change never undoes a newer one. Only public repositories have
   * a facts row, so only theirs reach the `accounts` D1: turning private deletes it (and the mirror
   * deletes D1's), turning public makes it, which the Repo DO's next state message fills.
   */
  async indexFacts(
    facts: RepoFactsChange[],
    vis: VisibilityChange[] = [],
  ): Promise<Written<void>> {
    this.ctx.storage.transactionSync(() => {
      for (const c of vis) {
        const last =
          this.sql
            .exec<{ seq: number }>(
              "SELECT seq FROM repo_vis WHERE id = ?",
              c.id,
            )
            .toArray()[0]?.seq ?? -1;
        if (
          c.seq <= last ||
          this.sql.exec("SELECT 1 FROM repos WHERE id = ?", c.id).toArray()
            .length === 0
        )
          continue;
        this.sql.exec(
          "INSERT OR REPLACE INTO repo_vis (id, seq, public) VALUES (?, ?, ?)",
          c.id,
          c.seq,
          c.public ? 1 : 0,
        );
        if (c.public)
          this.sql.exec(
            "INSERT OR IGNORE INTO repo_facts (id, name) SELECT id, name FROM repos WHERE id = ?",
            c.id,
          );
        else this.sql.exec("DELETE FROM repo_facts WHERE id = ?", c.id);
      }
      // By repository id: a deleted repository's late message matches no row (a recreated one has
      // a new id), nor does a private one's. Rows are written only when something changes.
      for (const f of facts) {
        this.sql.exec(
          "UPDATE repo_facts SET description = ?, default_branch = ?, state_v = ? WHERE id = ? AND state_v < ? AND (description IS NOT ? OR default_branch IS NOT ?)",
          f.description,
          f.default_branch,
          f.v,
          f.id,
          f.v,
          f.description,
          f.default_branch,
        );
        if (f.pushed_at !== null)
          this.sql.exec(
            "UPDATE repo_facts SET pushed_at = ? WHERE id = ? AND (pushed_at IS NULL OR pushed_at <= ?)",
            f.pushed_at,
            f.id,
            f.pushed_at - PUSHED_AT_STEP_MS,
          );
      }
    });
    return this.written(undefined);
  }

  /**
   * The contract's backfill: a tenant's private repositories (≤ 200 ids a call, Tenant.forgetPrivate)
   * lose the facts rows written before only public ones had them, unless a `publicized` event
   * since says otherwise. Local SQL; the mirror deletes D1's rows.
   */
  async forgetFacts(ids: number[]): Promise<Written<number>> {
    const n = this.sql.exec(
      "DELETE FROM repo_facts WHERE id IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT id FROM repo_vis WHERE public = 1)",
      JSON.stringify(ids.slice(0, 200)),
    ).rowsWritten;
    return this.written(n);
  }

  /**
   * How many repositories accounts reach, from tenant `tenant`'s count (≤ REACH_PAGE logins a call,
   * Tenant.sendReach): kept only for accounts whose home is that tenant, so a tenant that counted a
   * login homed elsewhere changes nothing. An unchanged count writes nothing, so the mirror sends
   * only changes. Local SQL; the mirror copies the rows to D1.
   */
  async setReach(
    tenant: number,
    counts: readonly { login: string; repos: number }[],
  ): Promise<Written<void>> {
    this.sql.exec(
      `INSERT INTO account_reach (id, repos)
         SELECT a.id, c.value->>1 FROM json_each(?) c
         JOIN accounts a ON a.login_lc = c.value->>0
         JOIN account_tenants t ON t.id = a.id AND t.tenant = ?
         WHERE true
       ON CONFLICT (id) DO UPDATE SET repos = excluded.repos WHERE repos IS NOT excluded.repos`,
      JSON.stringify(
        counts
          .slice(0, REACH_PAGE)
          .map((c) => [c.login.toLowerCase(), c.repos]),
      ),
      tenant,
    );
    return this.written(undefined);
  }

  /**
   * Release `owner/name` (lowercased): its row, its search facts and visibility (a recreated
   * repository's Repo DO counts from 1 again), its tenant row. Returns the handle it went by, or
   * undefined if there was none. Bounded: four indexed statements.
   */
  async deleteRepo(fullLc: string): Promise<Written<string | undefined>> {
    const handle = this.ctx.storage.transactionSync(() => {
      const r = this.sql
        .exec<{ id: number; handle: string }>(
          "DELETE FROM repos WHERE full_name_lc = ? RETURNING id, handle",
          fullLc,
        )
        .toArray()[0];
      if (r === undefined) return undefined;
      this.sql.exec("DELETE FROM repo_facts WHERE id = ?", r.id);
      this.sql.exec("DELETE FROM repo_tenants WHERE id = ?", r.id);
      this.sql.exec("DELETE FROM repo_vis WHERE id = ?", r.id);
      return r.handle;
    });
    return handle === undefined
      ? { value: undefined, bookmark: null }
      : this.written(handle);
  }

  // ---- the signin aspect (src/signin/): one call per sign-in callback or settings page ----

  /**
   * A callback's identity: the login it's linked to (with `claim`, that person claims the
   * instance in this call if nobody has), or whether this new person may join.
   */
  async signinResolve(
    ext: SignIn.External,
    o: { claim: boolean },
  ): Promise<Written<SignInResolved>> {
    const r = this.ctx.storage.transactionSync((): SignInResolved => {
      const login = SignInOps.lookup(this.sql, ext);
      const claimable =
        o.claim && SignInOps.settings(this.sql).claimed === null;
      if (login !== null) {
        const claimed = claimable && SignInOps.claim(this.sql, login);
        if (claimed)
          this.sql.exec(
            "UPDATE accounts SET site_admin = 1 WHERE login_lc = ?",
            login.toLowerCase(),
          );
        return { login, claimed };
      }
      return {
        login: null,
        admit: SignInOps.admit(this.sql, ext, claimable),
        claimable,
      };
    });
    // A sign-in stamps its identity's lastUsedAt (and email), and a claim accounts.site_admin and the
    // settings: mirrored rows, so the person's next read (their sign-in settings, from D1) has them.
    return r.login !== null ? this.written(r) : { value: r, bookmark: null };
  }

  /**
   * A new person, in one transaction: the policy again (it may have changed since the callback),
   * the claim (for the first administrator), the account's name and its first identity.
   */
  async signinJoin(
    login: string,
    ext: SignIn.External,
    o: { claim: boolean },
  ): Promise<
    Written<
      | { id: number; admin: boolean }
      | { error: "taken" | "linked" | "claimed" | SignIn.Refusal }
    >
  > {
    const r = this.ctx.storage.transactionSync(() => {
      if (o.claim && SignInOps.settings(this.sql).claimed !== null)
        return { error: "claimed" as const };
      const a = SignInOps.admit(this.sql, ext, o.claim);
      if (!a.ok) return { error: a.reason };
      if (SignInSql.selectIdentity(this.sql, ext) !== undefined)
        return { error: "linked" as const };
      const made = this.createAccount({
        login,
        type: "User",
        siteAdmin: o.claim,
      });
      if (made === undefined) return { error: "taken" as const };
      SignInOps.link(this.sql, login, ext, a.email);
      if (o.claim) SignInOps.claim(this.sql, login);
      return { id: made.id, admin: o.claim };
    });
    return "error" in r ? { value: r, bookmark: null } : this.written(r);
  }

  /** Link another identity; its bookmark, so the person's next read of their identities (from D1) has it. */
  async signinLink(
    login: string,
    ext: SignIn.External,
  ): Promise<Written<"ok" | "already" | "other" | "full">> {
    return this.written(
      this.ctx.storage.transactionSync(() =>
        SignInOps.link(this.sql, login, ext, ext.email),
      ),
    );
  }

  /**
   * A person's identity as a backup recorded it (scripts/backup.ts restoreAccounts), with its
   * times: "missing" when no person has that login here. Its bookmark (identities are mirrored).
   */
  async signinRestoreIdentity(
    login: string,
    id: SignIn.IdentityDef & Partial<SignIn.IdentityVal>,
  ): Promise<Written<"ok" | "already" | "other" | "full" | "missing">> {
    return this.written(
      this.ctx.storage.transactionSync(() => {
        const person =
          this.sql
            .exec(
              "SELECT 1 FROM accounts WHERE login_lc = ? AND type = 'User'",
              login.toLowerCase(),
            )
            .toArray().length > 0;
        if (!person) return "missing";
        return SignInOps.link(this.sql, login, id, id.email, {
          ...(id.createdAt !== undefined ? { createdAt: id.createdAt } : {}),
          ...(id.lastUsedAt !== undefined ? { lastUsedAt: id.lastUsedAt } : {}),
        });
      }),
    );
  }

  /**
   * A one-time sign-in link for an existing person (`login`, any case): its code's hash, who issued
   * it and when it expires, replacing any link they had. "missing" when no person has that login.
   */
  signinIssueLink(
    def: Omit<SignIn.LinkDef, "login"> & { login: string },
  ): SignIn.LinkVal | "missing" {
    return this.ctx.storage.transactionSync(() => {
      const person = this.sql
        .exec<{ login: string }>(
          "SELECT login FROM accounts WHERE login_lc = ? AND type = 'User' AND revoked = 0",
          def.login.toLowerCase(),
        )
        .next().value;
      if (person === undefined) return "missing";
      return SignInSql.upsertLink(this.sql, { ...def, login: person.login });
    });
  }

  /** Whom a sign-in link (by its code's hash) is for, while it's good; undefined if it isn't. */
  signinPeekLink(
    ref: SignIn.LinkRef,
  ): { login: string; expiresAt: number } | undefined {
    const l = SignInSql.selectLink(this.sql, ref);
    return l !== undefined && l.expiresAt > Date.now()
      ? { login: l.login, expiresAt: l.expiresAt }
      : undefined;
  }

  /**
   * Follow a sign-in link with the identity a provider just vouched for, in one transaction: link
   * the identity to the link's account (if it isn't already), use the link up, and, when that
   * account is an administrator and nobody has claimed the instance, mark it claimed (its
   * administrator is in, so a claim link must not make another). The instance's join policy doesn't
   * apply: an administrator chose this account. An identity linked to someone else, or an account
   * with no room for another, leaves the link unused.
   */
  async signinUseLink(
    ref: SignIn.LinkRef,
    ext: SignIn.External,
  ): Promise<
    Written<
      | { login: string; claimed: boolean; linked: boolean }
      | { error: "link" | "linked_other" | "linked_full" }
    >
  > {
    const r = this.ctx.storage.transactionSync(() => {
      const l = SignInSql.selectLink(this.sql, ref);
      if (l === undefined) return { error: "link" as const };
      if (l.expiresAt <= Date.now()) {
        SignInSql.deleteLink(this.sql, ref);
        return { error: "link" as const };
      }
      const person = this.sql
        .exec<{ login: string; site_admin: number }>(
          "SELECT login, site_admin FROM accounts WHERE login_lc = ? AND type = 'User' AND revoked = 0",
          l.login.toLowerCase(),
        )
        .next().value;
      if (person === undefined) {
        SignInSql.deleteLink(this.sql, ref);
        return { error: "link" as const };
      }
      const linked = SignInOps.link(this.sql, person.login, ext, ext.email);
      if (linked === "other") return { error: "linked_other" as const };
      if (linked === "full") return { error: "linked_full" as const };
      SignInSql.deleteLink(this.sql, ref);
      // Stamp this sign-in (lastUsedAt and email), as any sign-in does.
      SignInOps.lookup(this.sql, ext);
      const claimed =
        person.site_admin === 1 &&
        SignInOps.settings(this.sql).claimed === null &&
        SignInOps.claim(this.sql, person.login);
      return { login: person.login, claimed, linked: linked === "ok" };
    });
    // Links aren't mirrored; the identity (and a claim) are, so a success waits for D1.
    return "error" in r ? { value: r, bookmark: null } : this.written(r);
  }

  /** Revoke a person's sign-in link; false if they had none. */
  signinRevokeLink(login: string): boolean {
    return SignInSql.deleteLinkOf(this.sql, login);
  }

  /** Unlink one identity (never the last); its bookmark, so the person's next read has it. */
  async signinUnlink(
    login: string,
    ref: SignInOps.UnlinkRef,
    enabled: SignIn.IssuerRef[],
  ): Promise<Written<"ok" | "last" | "missing">> {
    return this.written(
      this.ctx.storage.transactionSync(() =>
        SignInOps.unlink(this.sql, login, ref, enabled),
      ),
    );
  }

  /** A person's identities, as this object (the source) has them: tests compare D1's copy with it. No request reads them here (registry-client.ts signinIdentities reads D1). */
  signinIdentities(login: string): SignIn.IdentityVal[] {
    return SignInSql.selectIdentitiesOf(this.sql, login);
  }

  /** The settings, as this object (the source) has them: tests compare D1's copy with it. No request reads them here (registry-client.ts signinSettings reads D1). */
  signinSettings(): SignIn.Settings {
    return SignInOps.settings(this.sql);
  }

  /** The settings and the invites, for the instance's sign-in settings page. */
  signinAdmin(): SignIn.Settings & { invites: SignIn.InviteVal[] } {
    return {
      ...SignInOps.settings(this.sql),
      invites: SignInSql.selectInvites(this.sql),
    };
  }

  /** Settings writes return their bookmark, so the administrator's next read (from D1) has them. */
  async setInstanceName(name: string): Promise<Written<SignIn.Settings>> {
    return this.written(SignInOps.setName(this.sql, name));
  }

  async setSigninPolicy(
    p: SignInOps.PolicyChange,
  ): Promise<Written<SignIn.Settings>> {
    return this.written(
      this.ctx.storage.transactionSync(() => SignInOps.setPolicy(this.sql, p)),
    );
  }

  signinInvite(
    def: SignIn.InviteDef & Partial<SignIn.InviteVal>,
  ): "ok" | "exists" | "full" {
    return SignInOps.invite(this.sql, def);
  }

  signinUninvite(ref: SignIn.InviteRef): boolean {
    return SignInSql.deleteInvite(this.sql, ref) !== undefined;
  }

  /** Mark an account's credentials revoked (or live again) for listings. */
  async setRevoked(login: string, revoked: boolean): Promise<Written<boolean>> {
    const changed =
      this.sql.exec(
        "UPDATE accounts SET revoked = ? WHERE login_lc = ?",
        revoked ? 1 : 0,
        login.toLowerCase(),
      ).rowsWritten > 0;
    return changed ? this.written(true) : { value: false, bookmark: null };
  }

  /** Agents that moved up to a new creator (V2-3: their creator retired): their creator_id, mirrored. */
  async setCreator(
    logins: string[],
    creatorId: number,
  ): Promise<Written<number>> {
    const n = this.sql.exec(
      "UPDATE accounts SET creator_id = ? WHERE type = 'Bot' AND login_lc IN (SELECT value FROM json_each(?))",
      creatorId,
      JSON.stringify(logins.map((l) => l.toLowerCase())),
    ).rowsWritten;
    return n > 0 ? this.written(n) : { value: 0, bookmark: null };
  }

  /** Mark an agent retired (V2-3): revoked for listings, and retired_at for mentions. Never undone. */
  async setRetired(login: string, at: number): Promise<Written<boolean>> {
    const changed =
      this.sql.exec(
        "UPDATE accounts SET revoked = 1, retired_at = coalesce(retired_at, ?) WHERE login_lc = ? AND type = 'Bot'",
        at,
        login.toLowerCase(),
      ).rowsWritten > 0;
    return changed ? this.written(true) : { value: false, bookmark: null };
  }
}

export type SignInResolved =
  | { login: string; claimed: boolean }
  | { login: null; admit: SignIn.Admission; claimable: boolean };

export interface AccountItem {
  name: string;
  id: number;
  type: AccountRef["type"];
  owner: string | null;
  siteAdmin: boolean;
  revoked: boolean;
  createdAt: number;
}

export interface PrincipalItem {
  name: string;
  kind: string;
  admin: boolean;
  revoked: boolean;
  createdAt: number;
  /** Repositories shared with the caller (GET /api/agents); absent from a site administrator's list. */
  repos?: { name: string; role: Role }[];
  /** `repos` was cut: more are shared than it lists (open the principal, or its profile, for them). */
  reposMore?: boolean;
  /**
   * How many repositories it reaches, as its home tenant last counted them (Registry account_reach):
   * a site administrator's list only, and absent until its home has counted.
   */
  reposCount?: number | undefined;
}
