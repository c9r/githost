import { DurableObject } from "cloudflare:workers";
import { applyAspectMigrations, baseline, type Migration } from "../migrate";
import type { Env } from "../env";
import { migrateD1 } from "../d1migrate";
import type { ReviewRow } from "../repo";
import type { HeadChecks } from "../pulls/checks";
import { handleOf, isOrgEvent, type OrgEvent, type QueueBody, type RepoEvent, type StateMessage } from "./emit";
import { warnIfLarge } from "../storagewatch";

/**
 * The cross-repository index (MODEL.md §5, `index` consumer): a singleton DO
 * (`idFromName("index")`) fed only by the `index` queue, so no request path writes it. It holds
 * what cross-repository views read, each one call, cursor-paginated with a page cap, filtered
 * by who reads which repository in SQL:
 * - `feed`: the merged event feed (`/api/events`, activity); `seq` is the cursor.
 * - `repos`: each repository's summary (`/api/repos`), visibility and creation time.
 * - `access`: direct grants on each repository, from `repository` and `member` events.
 * - org facts, from the Account DOs' events (repo null): `accounts` (site admins), `org_members`
 *   (owners are "admin"), `org_base` (the org's base role), `teams` and `team_members` by the
 *   team's never-reused id, and `team_grants` (repo, team id) from the Repo DOs' `team` events.
 *   Who reads a repository is the union `can()` takes: direct ∪ owner ∪ org owner ∪ org base role
 *   ∪ a Bot's User owner ∪ team grant via membership (∪ site admin, ∪ public for participants: `readersOf`).
 * - `review_index`: open and closed reviews and pull requests (`/api/reviews`, "Needs you").
 * Every write is idempotent: events by (repo, seq), state by a per-repository version.
 *
 * Rows are keyed by the repository's id (`rid`; `repos.id`), the handle only names it: a
 * repository recreated under an old name has a new id, and the old one's rows never reach it.
 * Rows from before the id columns get theirs from a bounded alarm backfill (`backfill()`);
 * until it's done, reads take a row's id from its handle (`ridOf`, `feedRid`).
 */

/** Who is asking: today's principal (name, admin). */
export interface Reader {
  name: string;
  admin: boolean;
  /** A fine-grained token's repository list (lowercased handles): nothing outside it, whatever the reach. */
  repos?: string[] | null;
}

export interface RepoSummaryRow {
  head: string | null;
  refs: number;
  updatedAt: number | null;
  lastPush: { agent: string; ref: string; at: number } | null;
  openReviews: number;
  /** The repository's description (PATCH /repos/:o/:r); the index doesn't keep it. */
  description?: string | null;
}

export type RepoListItem = Omit<RepoSummaryRow, "head" | "lastPush"> & {
  name: string;
  /** The Registry's id (null until an event carrying it reached the index). */
  id: number | null;
  role: string;
  createdAt: number;
  defaultBranch: string | null;
  lastPush: RepoSummaryRow["lastPush"];
};

/** A review as the index holds it: the row, the latest verdict per reviewer on the current
 * revision, and the last known mergeability and size (null until something computed them). */
export type IndexedReview = ReviewRow & {
  verdicts: { by: string; byKind: string; verdict: "approve" | "reject"; revision: number; at: number }[];
  commentCount: number;
  mergeable: string;
  conflicts: string[] | null;
  size: { files: number; additions: number; deletions: number } | null;
  /** The head's checks (pulls/checks.ts): null when nothing reported and nothing is required. */
  checks?: HeadChecks;
};

export interface EventQuery {
  after: number;
  limit: number;
  repo?: string | null;
  agent?: string | null;
  types?: string[] | null;
  /** The newest `last` matching events (oldest first) instead of paging from `after`. */
  last?: number | null;
  /** Long-poll: seconds to hold the request if nothing matches yet. */
  wait?: number;
}

export interface OutEvent {
  id: number;
  cursor: string;
  at: number;
  repo: string;
  agent: string;
  /** The actor's account id (null on rows from before it was kept). */
  agent_id?: number | null;
  kind: string;
  type: string;
  [k: string]: unknown;
}

type EventRow = { seq: number; repo: string; type: string; agent: string; agent_id: number | null; kind: string; at: number; data: string };

function outEvent(r: EventRow): OutEvent {
  return { ...(JSON.parse(r.data) as Record<string, unknown>), id: r.seq, cursor: String(r.seq), at: r.at, repo: r.repo, agent: r.agent, agent_id: r.agent_id ?? null, kind: r.kind, type: r.type };
}

/**
 * Types the feed leaves out: access changes, duplicates of `push`, and CI's per-job and per-check
 * churn (webhooks get those; the feed keeps `workflow_run`).
 */
const NOT_IN_FEED = new Set(["repository", "member", "create", "delete", "workflow_job", "check_run", "check_suite", "status"]);

/**
 * How the feed (`/api/events`, `/api/repos/:r/events`) shows an envelope: `push` is today's
 * `ref.updated`; every other type keeps its name, with `action`, the payload's fields and
 * `notify` flattened into the data, as collab's events read before the outbox.
 */
export function feedRow(ev: RepoEvent): { type: string; data: Record<string, unknown> } | null {
  if (NOT_IN_FEED.has(ev.type)) return null;
  const p = ev.payload as Record<string, unknown>;
  if (ev.type === "push") {
    // Ours (provenance): for whom, and the push's sessions (option, trailers ≤20).
    const pv = p.provenance as { on_behalf_of?: unknown; session?: unknown; sessions?: unknown; sessions_truncated?: unknown } | undefined;
    const prov = pv ? { on_behalf_of: pv.on_behalf_of ?? null, session: pv.session ?? null, sessions: pv.sessions ?? [], ...(pv.sessions_truncated ? { sessions_truncated: true } : {}) } : {};
    return { type: "ref.updated", data: { ref: p.ref, old: p.before, new: p.after, reason: p.reason ?? "push", ...prov } };
  }
  let payload = p;
  if (ev.type === "workflow_run") {
    const r = (p.workflow_run ?? {}) as Record<string, unknown>;
    payload = { workflow_run: { id: r.id, name: r.name, head_branch: r.head_branch, head_sha: r.head_sha, status: r.status, conclusion: r.conclusion } };
  }
  return { type: ev.type, data: { ...(ev.action ? { action: ev.action } : {}), ...payload, ...(ev.notify ? { notify: ev.notify } : {}) } };
}

/** Collaborator roles (GitHub's, or the old ones) as the index and `/api/*` name them. */
export function legacyRole(r: string | null): "reader" | "writer" | "admin" | null {
  if (!r) return null;
  if (r === "admin") return "admin";
  return r === "read" || r === "pull" || r === "triage" || r === "reader" ? "reader" : "writer";
}

/** A handle's owner, lowercased: `owner/name`, or the acceptance org for a bare name. */
const OWNER_OF = (col: string) => `CASE WHEN instr(${col}, '/') > 0 THEN lower(substr(${col}, 1, instr(${col}, '/') - 1)) ELSE 'acceptance' END`;
const ownerOf = (handle: string) => (handle.includes("/") ? handle.slice(0, handle.indexOf("/")).toLowerCase() : "acceptance");
/**
 * A Bot account `bo` whose owner is a User (aliased `bu`): the User administers the Bot's
 * repositories, as can() does. An organization owning a Bot (the acceptance agents' "acceptance")
 * gives nobody extra reach.
 */
const BOT_USER = `accounts bo JOIN accounts bu ON bu.login = bo.bot_owner AND bu.type = 'User'`;
/**
 * A row's repository id: its `rid`, or until the backfill is done, its handle's current id
 * (access, team_grants and review_index rows only ever belong to the handle's current repository).
 */
const ridOf = (t: string, done: boolean) => (done ? `${t}.rid` : `COALESCE(${t}.rid, (SELECT x.id FROM repos x WHERE x.repo = ${t}.repo))`);
/** A feed row's: as ridOf, but a row from before the handle's last deletion has none (hidden). */
const feedRid = (t: string, done: boolean) =>
  done ? `${t}.rid` : `COALESCE(${t}.rid, (SELECT x.id FROM repos x WHERE x.repo = ${t}.repo AND ${t}.repo_seq > x.gone_seq))`;
/** The backfill: tables, how each row's id is found, and how big a row is (bounded per alarm). */
const BACKFILL: { table: string; rid: string; bytes: string }[] = [
  { table: "access", rid: "(SELECT x.id FROM repos x WHERE x.repo = access.repo)", bytes: "length(repo) + length(login) + COALESCE(length(refs), 0)" },
  { table: "team_grants", rid: "(SELECT x.id FROM repos x WHERE x.repo = team_grants.repo)", bytes: "length(repo) + 16" },
  { table: "review_index", rid: "(SELECT x.id FROM repos x WHERE x.repo = review_index.repo)", bytes: "length(repo) + length(data)" },
  { table: "feed", rid: "(SELECT x.id FROM repos x WHERE x.repo = feed.repo AND feed.repo_seq > x.gone_seq)", bytes: "length(repo) + length(data)" },
];
export const BACKFILL_ROWS = 2000;
export const BACKFILL_BYTES = 1 << 20;
/** Legacy role → rank (0: none). */
const RANK = (e: string) => `CASE ${e} WHEN 'admin' THEN 3 WHEN 'writer' THEN 2 WHEN 'reader' THEN 1 ELSE 0 END`;
/** An org's base role ("none" is none). */
const baseOf = (v: unknown) => (typeof v === "string" && v !== "none" ? legacyRole(v) : null);

/**
 * The rank (0–3) of `login` on the repository row aliased `r` (its id, owner), from every source
 * but site admin and public: direct, owner, a Bot owner's User, org owner, org base role, team grants
 * via membership.
 * `login` and `lc` are SQL expressions (the login as given, and lowercased); `n` placeholders
 * each, in the order of `rankArgs`.
 */
function rankSql(login: string, lc: string, done: boolean, r = "r"): string {
  const direct = `(SELECT ${RANK("a.role")} FROM access a WHERE ${ridOf("a", done)} = ${r}.id AND a.login = ${login})`;
  const owner = `(CASE WHEN ${r}.owner = ${lc} THEN 3 ELSE 0 END)`;
  const bot = `(SELECT 3 FROM ${BOT_USER} WHERE bo.login = ${r}.owner AND bo.bot_owner = ${lc})`;
  const org = `(SELECT CASE m.role WHEN 'admin' THEN 3 ELSE COALESCE((SELECT ${RANK("b.base")} FROM org_base b WHERE b.org = m.org), 0) END
     FROM org_members m WHERE m.org = ${r}.owner AND m.login = ${lc} AND m.role IS NOT NULL)`;
  const team = `(SELECT MAX(${RANK("g.role")}) FROM team_grants g JOIN team_members tm ON tm.org = g.org AND tm.tid = g.tid
     WHERE ${ridOf("g", done)} = ${r}.id AND g.role IS NOT NULL AND tm.login = ${lc} AND tm.present = 1)`;
  return `MAX(COALESCE(${direct}, 0), ${owner}, COALESCE(${bot}, 0), COALESCE(${org}, 0), COALESCE(${team}, 0))`;
}
const rankArgs = (name: string) => [name, ...Array(4).fill(name.toLowerCase())];

const kindOf = (ev: RepoEvent) => ev.actor.kind ?? (ev.actor.type === "Bot" ? "agent" : "human");

/** Teams one event may mention, and members one team mention reaches (the notify consumer caps recipients at 50 anyway). */
export const MAX_TEAMS = 10;
export const TEAM_MEMBERS = 50;

/** `readersOf`'s answer: readers by repository, `behind` repositories, and expanded team mentions. */
export type Readers = Record<string, string[]> & { behind?: string[]; teams?: Record<string, Record<string, string[]>> };

/**
 * The index schema from before versions began (githost 1e8d7149), frozen: version 1 of
 * INDEX_MIGRATIONS (src/migrate.ts). A change is a new entry at the end of the list.
 */
function indexBaseline(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS feed (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      repo_seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      agent TEXT NOT NULL,
      kind TEXT NOT NULL,
      at INTEGER NOT NULL,
      data TEXT NOT NULL,
      UNIQUE (repo, repo_seq)
    );
    CREATE INDEX IF NOT EXISTS feed_repo ON feed(repo, seq);
    CREATE INDEX IF NOT EXISTS feed_agent ON feed(agent, seq);
    CREATE TABLE IF NOT EXISTS repos (
      repo TEXT PRIMARY KEY,
      created_at INTEGER,
      visibility TEXT NOT NULL DEFAULT 'private',
      head TEXT,
      refs INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER,
      last_push TEXT,
      open_reviews INTEGER NOT NULL DEFAULT 0,
      state_v INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS access (
      repo TEXT NOT NULL,
      login TEXT NOT NULL,
      role TEXT,
      refs TEXT,
      seq INTEGER NOT NULL,
      PRIMARY KEY (repo, login)
    );
    CREATE INDEX IF NOT EXISTS access_login ON access(login, repo);
    CREATE INDEX IF NOT EXISTS repos_visibility ON repos(visibility, repo);
    CREATE TABLE IF NOT EXISTS review_index (
      repo TEXT NOT NULL,
      kind TEXT NOT NULL,
      number INTEGER NOT NULL,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      v INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (repo, kind, number)
    );
    CREATE INDEX IF NOT EXISTS review_index_state ON review_index(state, updated_at);
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS accounts (login TEXT PRIMARY KEY, id INTEGER, type TEXT, site_admin INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS org_members (org TEXT NOT NULL, login TEXT NOT NULL, role TEXT, seq INTEGER NOT NULL, PRIMARY KEY (org, login));
    CREATE INDEX IF NOT EXISTS org_members_login ON org_members(login, org);
    CREATE TABLE IF NOT EXISTS org_base (org TEXT PRIMARY KEY, base TEXT, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS teams (org TEXT NOT NULL, tid INTEGER NOT NULL, slug TEXT, deleted INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL, PRIMARY KEY (org, tid));
    CREATE TABLE IF NOT EXISTS team_members (org TEXT NOT NULL, tid INTEGER NOT NULL, login TEXT NOT NULL, present INTEGER NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (org, tid, login));
    CREATE INDEX IF NOT EXISTS team_members_login ON team_members(login, org, tid);
    CREATE TABLE IF NOT EXISTS team_grants (repo TEXT NOT NULL, tid INTEGER NOT NULL, org TEXT NOT NULL, role TEXT, seq INTEGER NOT NULL, PRIMARY KEY (repo, tid));
    CREATE INDEX IF NOT EXISTS team_grants_team ON team_grants(org, tid);
  `);
  // Added after the first index: each repository's owner (lowercased), for the org union.
  if (!sql.exec("SELECT 1 FROM pragma_table_info('repos') WHERE name = 'owner'").toArray().length) {
    sql.exec("ALTER TABLE repos ADD COLUMN owner TEXT");
    sql.exec(`UPDATE repos SET owner = ${OWNER_OF("repo")}`);
  }
  sql.exec("CREATE INDEX IF NOT EXISTS repos_owner ON repos(owner, repo)");
  // Repositories by name in any case (reposByName: team grants keep the name as typed).
  sql.exec("CREATE INDEX IF NOT EXISTS repos_lc ON repos(lower(repo))");
  // Added after the first index: the actor's account id per feed row (v3 events need no Registry call).
  if (!sql.exec("SELECT 1 FROM pragma_table_info('feed') WHERE name = 'agent_id'").toArray().length)
    sql.exec("ALTER TABLE feed ADD COLUMN agent_id INTEGER");
  // Added after the first index: the highest event seq applied per repository (notify waits on it).
  if (!sql.exec("SELECT 1 FROM pragma_table_info('repos') WHERE name = 'seen_seq'").toArray().length)
    sql.exec("ALTER TABLE repos ADD COLUMN seen_seq INTEGER NOT NULL DEFAULT 0");
  // Added after the first index: the seq of the repository's last `repository deleted`.
  if (!sql.exec("SELECT 1 FROM pragma_table_info('repos') WHERE name = 'gone_seq'").toArray().length)
    sql.exec("ALTER TABLE repos ADD COLUMN gone_seq INTEGER NOT NULL DEFAULT 0");
  // Added later (plat-api): the repository's Registry id, from the envelopes, for /api/v3 lists.
  if (!sql.exec("SELECT 1 FROM pragma_table_info('repos') WHERE name = 'id'").toArray().length)
    sql.exec("ALTER TABLE repos ADD COLUMN id INTEGER");
  // Added after the first index: a Bot's owner (lowercased), from its account `created` event.
  if (!sql.exec("SELECT 1 FROM pragma_table_info('accounts') WHERE name = 'bot_owner'").toArray().length)
    sql.exec("ALTER TABLE accounts ADD COLUMN bot_owner TEXT");
  sql.exec("CREATE INDEX IF NOT EXISTS accounts_bot_owner ON accounts(bot_owner) WHERE bot_owner IS NOT NULL");
  // Added after the first index: rows keyed by repository id (`rid`), and the id of the
  // handle's last deleted repository (`gone_id`; late events for it apply nothing).
  for (const t of ["access", "team_grants", "review_index", "feed"])
    if (!sql.exec(`SELECT 1 FROM pragma_table_info('${t}') WHERE name = 'rid'`).toArray().length) sql.exec(`ALTER TABLE ${t} ADD COLUMN rid INTEGER`);
  if (!sql.exec("SELECT 1 FROM pragma_table_info('repos') WHERE name = 'gone_id'").toArray().length) sql.exec("ALTER TABLE repos ADD COLUMN gone_id INTEGER");
  sql.exec(`
    CREATE INDEX IF NOT EXISTS repos_id ON repos(id);
    CREATE INDEX IF NOT EXISTS access_rid ON access(rid, login);
    CREATE INDEX IF NOT EXISTS team_grants_rid ON team_grants(rid);
    CREATE INDEX IF NOT EXISTS review_index_rid ON review_index(rid);
    CREATE INDEX IF NOT EXISTS feed_rid ON feed(rid, seq);
    CREATE TABLE IF NOT EXISTS ix_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  // An agent's last ref update (agentStats): by its id, and by login for rows from before agent_id.
  sql.exec(`
    CREATE INDEX IF NOT EXISTS feed_agent_id_at ON feed(agent_id, type, at) WHERE agent_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS feed_agent_at ON feed(agent, type, at);
  `);
}

/** This class's schema migrations, in the order they apply. Append only (docs/UPGRADING.md). */
export const INDEX_MIGRATIONS: readonly Migration[] = [baseline("index", (s) => indexBaseline(s.sql))];

export class Index extends DurableObject<Env> {
  private sql: SqlStorage;
  /** The rid backfill is done: reads take `rid` as it is. */
  private done = false;
  private waiters = new Set<() => void>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    applyAspectMigrations(ctx.storage, INDEX_MIGRATIONS);

    // DB_INDEX, the read copy this DO writes (src/d1migrate.ts): current before any call.
    void ctx.blockConcurrencyWhile(() => migrateD1(this.sql, env.DB_INDEX, "index").catch((e) => console.error("DB_INDEX migration", e)));
    this.done = this.meta("rid_backfill") === "done";
    if (!this.done) {
      if (this.backfillLeft()) void ctx.storage.setAlarm(Date.now());
      else this.finishBackfill();
    }
  }

  /**
   * Apply this DO's pending D1 migrations now and return the versions (admin, after a deploy:
   * Workers read DB_INDEX before a quiet DO would wake and migrate it). Throws if D1 refuses.
   */
  async migrate(): Promise<Record<string, number>> {
    return { "d1:index": await migrateD1(this.sql, this.env.DB_INDEX, "index") };
  }

  // ---- the rid backfill: bounded, one alarm at a time ----

  private meta(k: string): string | null {
    return this.sql.exec<{ v: string }>("SELECT v FROM ix_meta WHERE k = ?", k).toArray()[0]?.v ?? null;
  }

  private setMetaRow(k: string, v: string): void {
    this.sql.exec("INSERT INTO ix_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }

  /** Whether any table has rows past its cursor still without a `rid`. */
  private backfillLeft(): boolean {
    return BACKFILL.some(
      (b) => this.sql.exec(`SELECT 1 FROM ${b.table} WHERE rid IS NULL AND rowid > ? LIMIT 1`, Number(this.meta(`rid:${b.table}`) ?? 0)).toArray().length > 0,
    );
  }

  private finishBackfill(): void {
    this.setMetaRow("rid_backfill", "done");
    this.done = true;
  }

  /**
   * One step: per table, at most BACKFILL_ROWS rows and BACKFILL_BYTES bytes past its cursor get
   * their id (SQL only, no subrequests). Rows whose id can't be known (a feed row from before its
   * handle's last deletion) stay without one and are passed: only admins see them.
   */
  backfill(): { left: boolean } {
    if (this.done) return { left: false };
    this.ctx.storage.transactionSync(() => {
      for (const b of BACKFILL) {
        const from = Number(this.meta(`rid:${b.table}`) ?? 0);
        const rows = this.sql
          .exec<{ k: number; n: number }>(
            `SELECT k, SUM(n) OVER (ORDER BY k) AS n FROM (SELECT rowid AS k, ${b.bytes} AS n FROM ${b.table} WHERE rowid > ? ORDER BY rowid LIMIT ?)`,
            from,
            BACKFILL_ROWS,
          )
          .toArray();
        if (!rows.length) continue;
        let to = rows[0].k;
        for (const r of rows) {
          if (r.n > BACKFILL_BYTES) break;
          to = r.k;
        }
        this.sql.exec(`UPDATE ${b.table} SET rid = ${b.rid} WHERE rowid > ? AND rowid <= ? AND rid IS NULL`, from, to);
        this.setMetaRow(`rid:${b.table}`, String(to));
      }
      if (!this.backfillLeft()) this.finishBackfill();
    });
    return { left: !this.done };
  }

  async alarm(): Promise<void> {
    if (this.backfill().left) await this.ctx.storage.setAlarm(Date.now() + 1000);
    await warnIfLarge(this.ctx.storage, "the Index DO");
  }

  // ---- writes: the `index` consumer, one call per batch ----

  /** Apply one batch of queue messages. Idempotent; order across repositories doesn't matter. */
  ingest(bodies: QueueBody[]): { added: number } {
    let added = 0;
    this.ctx.storage.transactionSync(() => {
      for (const b of bodies) {
        if (b.type === "githost.state") this.applyState(b as StateMessage);
        else if (isOrgEvent(b)) this.applyOrgEvent(b);
        else added += this.applyEvent(b as RepoEvent);
      }
    });
    if (added) {
      const w = [...this.waiters];
      this.waiters.clear();
      for (const f of w) f();
    }
    return { added };
  }

  /** Membership, teams and base roles from an organization's Account DO (list queries use them). */
  private applyOrgEvent(ev: OrgEvent): void {
    const org = ev.organization.login.toLowerCase();
    const p = ev.payload as Record<string, unknown>;
    const seq = ev.seq;
    const lc = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : null);
    if (ev.type === "account") {
      const a = (p.account ?? {}) as { id?: number; login?: string; type?: string; owner?: string | null };
      const login = lc(a.login) ?? org;
      this.sql.exec(
        `INSERT INTO accounts (login, id, type, site_admin, bot_owner, seq) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (login) DO UPDATE SET id = excluded.id, type = excluded.type, site_admin = excluded.site_admin,
           bot_owner = COALESCE(excluded.bot_owner, accounts.bot_owner), seq = excluded.seq WHERE excluded.seq > accounts.seq`,
        login, a.id ?? null, a.type ?? null, p.site_admin ? 1 : 0, a.type === "Bot" ? lc(a.owner) : null, seq,
      );
      // An organization starts with the base role it was made with (the Account DO's default: read).
      if (a.type === "Organization") this.setBase(login, "default_repository_permission" in p ? baseOf(p.default_repository_permission) : "reader", seq);
    } else if (ev.type === "organization") {
      if (ev.action === "edited" && "default_repository_permission" in p) this.setBase(org, baseOf(p.default_repository_permission), seq);
      const m = (p.membership ?? null) as { user?: { login?: string }; role?: string } | null;
      const login = lc(m?.user?.login);
      if (login && (ev.action === "member_added" || ev.action === "member_removed")) {
        const role = ev.action === "member_added" ? (m!.role === "admin" ? "admin" : "member") : null;
        this.sql.exec(
          `INSERT INTO org_members (org, login, role, seq) VALUES (?, ?, ?, ?)
           ON CONFLICT (org, login) DO UPDATE SET role = excluded.role, seq = excluded.seq WHERE excluded.seq > org_members.seq`,
          org, login, role, seq,
        );
        // Leaving the org leaves its teams (no per-team events are sent for that).
        if (!role) this.sql.exec("UPDATE team_members SET present = 0, seq = ? WHERE org = ? AND login = ? AND seq < ?", seq, org, login, seq);
      }
    } else if (ev.type === "team") {
      const t = (p.team ?? null) as { id?: number; slug?: string } | null;
      if (typeof t?.id !== "number") return;
      const deleted = ev.action === "deleted" ? 1 : 0;
      this.sql.exec(
        `INSERT INTO teams (org, tid, slug, deleted, seq) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (org, tid) DO UPDATE SET slug = excluded.slug, deleted = excluded.deleted, seq = excluded.seq WHERE excluded.seq > teams.seq`,
        org, t.id, t.slug ?? null, deleted, seq,
      );
      // A deleted team's members go; its grants then reach no one (a new team of the slug has a new id).
      if (deleted) this.sql.exec("UPDATE team_members SET present = 0, seq = ? WHERE org = ? AND tid = ? AND seq < ?", seq, org, t.id, seq);
    } else if (ev.type === "membership" && p.scope === "team") {
      const t = (p.team ?? null) as { id?: number } | null;
      const login = lc((p.member as { login?: string } | undefined)?.login);
      if (typeof t?.id !== "number" || !login) return;
      const present = ev.action === "added" ? 1 : 0;
      // Nothing from before the team was deleted, or before the member left the org, comes back.
      if (present) {
        const gone = this.sql.exec<{ n: number }>(
          `SELECT (SELECT COUNT(*) FROM teams WHERE org = ? AND tid = ? AND deleted = 1 AND seq > ?)
                + (SELECT COUNT(*) FROM org_members WHERE org = ? AND login = ? AND role IS NULL AND seq > ?) AS n`,
          org, t.id, seq, org, login, seq,
        ).one().n;
        if (gone) return;
      }
      this.sql.exec(
        `INSERT INTO team_members (org, tid, login, present, seq) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (org, tid, login) DO UPDATE SET present = excluded.present, seq = excluded.seq WHERE excluded.seq > team_members.seq`,
        org, t.id, login, present, seq,
      );
    }
  }

  private setBase(org: string, base: string | null, seq: number): void {
    this.sql.exec(
      `INSERT INTO org_base (org, base, seq) VALUES (?, ?, ?)
       ON CONFLICT (org) DO UPDATE SET base = excluded.base, seq = excluded.seq WHERE excluded.seq > org_base.seq`,
      org, base, seq,
    );
  }

  /** A Repo DO's team grant (GitHub's `team` added_to_repository / edited / removed_from_repository). */
  private setTeamGrant(repo: string, rid: number | null, tid: number, role: string | null, seq: number): void {
    this.sql.exec(
      `INSERT INTO team_grants (repo, rid, tid, org, role, seq) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo, tid) DO UPDATE SET rid = excluded.rid, role = excluded.role, seq = excluded.seq WHERE excluded.seq > team_grants.seq`,
      repo, rid, tid, ownerOf(repo), legacyRole(role), seq,
    );
  }

  /**
   * The handle's row, made if new, as of an envelope naming repository `rid` (0/undefined: an
   * id-less envelope, which counts as the current one). A larger id than the row's is a new
   * repository under the name: the old one's rows go (`takeover`). `stale` is an envelope for a
   * repository the handle no longer names, or one deleted (by id; by seq for id-less ones).
   * "Larger is newer" holds because the Registry's repository ids are `INTEGER PRIMARY KEY
   * AUTOINCREMENT` (registry.ts, `repos`): they only grow and are never reused, even after a delete.
   */
  private current(repo: string, rid: number | null | undefined, seq: number | null): { id: number | null; stale: boolean } {
    this.sql.exec("INSERT OR IGNORE INTO repos (repo, owner) VALUES (?, ?)", repo, ownerOf(repo));
    const row = this.sql.exec<{ id: number | null; gone_seq: number; gone_id: number | null }>("SELECT id, gone_seq, gone_id FROM repos WHERE repo = ?", repo).one();
    if (!rid) return { id: row.id, stale: seq !== null && seq <= row.gone_seq };
    if (row.id === null) {
      this.sql.exec("UPDATE repos SET id = ? WHERE repo = ?", rid, repo);
      return { id: rid, stale: rid === row.gone_id };
    }
    if (rid > row.id) {
      this.takeover(repo, rid);
      return { id: rid, stale: false };
    }
    return { id: row.id, stale: rid < row.id || rid === row.gone_id };
  }

  /** A new repository (id `rid`) under `repo`: the old one's grants, reviews and summary go. */
  private takeover(repo: string, rid: number): void {
    this.sql.exec("DELETE FROM access WHERE repo = ?", repo);
    this.sql.exec("DELETE FROM team_grants WHERE repo = ?", repo);
    this.sql.exec("DELETE FROM review_index WHERE repo = ?", repo);
    this.sql.exec(
      `UPDATE repos SET id = ?, created_at = NULL, visibility = 'private', head = NULL, refs = 0, updated_at = NULL, last_push = NULL,
         open_reviews = 0, state_v = 0, seen_seq = 0 WHERE repo = ?`,
      rid,
      repo,
    );
  }

  private setAccess(repo: string, rid: number | null, login: string, rawRole: string | null, refs: string[] | null, seq: number): void {
    const role = legacyRole(rawRole);
    this.sql.exec(
      `INSERT INTO access (repo, rid, login, role, refs, seq) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo, login) DO UPDATE SET rid = excluded.rid, role = excluded.role, refs = excluded.refs, seq = excluded.seq WHERE excluded.seq > access.seq`,
      repo,
      rid,
      login,
      role,
      refs ? JSON.stringify(refs) : null,
      seq,
    );
  }

  /**
   * `repository deleted`: the handle's access, summary and reviews go, guarded by seq. The Repo DO
   * keeps its seq across the wipe (plat-accounts' `githost.wiped` marker), so a repository recreated
   * under the same name repopulates them with later seqs; its state version starts again at 1.
   */
  private applyDeleted(repo: string, rid: number | null, seq: number): void {
    this.sql.exec("DELETE FROM access WHERE repo = ? AND seq < ?", repo, seq);
    this.sql.exec("DELETE FROM team_grants WHERE repo = ? AND seq < ?", repo, seq);
    this.sql.exec("DELETE FROM review_index WHERE repo = ?", repo);
    this.sql.exec(
      `UPDATE repos SET created_at = NULL, visibility = 'private', head = NULL, refs = 0, updated_at = NULL, last_push = NULL,
         open_reviews = 0, state_v = 0, gone_seq = MAX(gone_seq, ?), gone_id = COALESCE(?, gone_id) WHERE repo = ?`,
      seq,
      rid,
      repo,
    );
  }

  private applyEvent(ev: RepoEvent): number {
    const repo = handleOf(ev.repo.full_name);
    const p = ev.payload as Record<string, unknown>;
    const at = Date.parse(ev.at);
    // Events for a repository deleted, or no longer the handle's, change nothing (they still
    // enter the feed, under their own id).
    const { id, stale } = this.current(repo, ev.repo.id, ev.seq);
    const rid = ev.repo.id || (stale ? null : id);
    if (!stale) this.sql.exec("UPDATE repos SET seen_seq = MAX(seen_seq, ?) WHERE repo = ?", ev.seq, repo);
    if (stale) {
      /* nothing to apply */
    } else if (ev.type === "repository") {
      if (ev.action === "created") {
        this.sql.exec("UPDATE repos SET created_at = COALESCE(created_at, ?), visibility = ? WHERE repo = ?", at, ev.repo.visibility, repo);
        for (const c of (p.collaborators ?? []) as { login: string; role: string; refs: string[] | null }[])
          this.setAccess(repo, rid, c.login, c.role, c.refs ?? null, ev.seq);
      } else if (ev.action === "deleted") {
        this.applyDeleted(repo, rid, ev.seq);
      } else if (ev.action === "publicized" || ev.action === "privatized") {
        this.sql.exec("UPDATE repos SET visibility = ? WHERE repo = ?", ev.action === "publicized" ? "public" : "private", repo);
      }
    } else if (ev.type === "team" || ev.type === "team_add") {
      const t = (p.team ?? null) as { id?: number | null; permission?: string } | null;
      if (typeof t?.id === "number") {
        const role = ev.action === "removed_from_repository" ? null : String(p.permission ?? t.permission ?? "read");
        this.setTeamGrant(repo, rid, t.id, role, ev.seq);
      }
    } else if (ev.type === "member") {
      const login = (p.member as { login?: string } | undefined)?.login;
      if (login) this.setAccess(repo, rid, login, ev.action === "removed" ? null : String(p.role ?? "reader"), (p.refs as string[] | null) ?? null, ev.seq);
    }
    const row = feedRow(ev);
    if (!row) return 0;
    return this.sql.exec(
      "INSERT OR IGNORE INTO feed (repo, rid, repo_seq, type, agent, agent_id, kind, at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      repo,
      rid,
      ev.seq,
      row.type,
      ev.actor.login,
      ev.actor.id || null,
      kindOf(ev),
      at,
      JSON.stringify(row.data),
    ).rowsWritten;
  }

  private applyState(m: StateMessage): void {
    const repo = handleOf(m.repo.full_name);
    // A deleted repository's, or an old one's under a reused name: nothing to show.
    const { id, stale } = this.current(repo, m.repo.id, null);
    if (stale) return;
    const s = m.summary as RepoSummaryRow | null;
    if (s)
      this.sql.exec(
        `UPDATE repos SET head = ?, refs = ?, updated_at = ?, last_push = ?, open_reviews = ?, state_v = ? WHERE repo = ? AND state_v < ?`,
        s.head,
        s.refs,
        s.updatedAt,
        s.lastPush ? JSON.stringify(s.lastPush) : null,
        s.openReviews,
        m.v,
        repo,
        m.v,
      );
    for (const r of m.reviews)
      this.sql.exec(
        `INSERT INTO review_index (repo, rid, kind, number, state, updated_at, data, v) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, kind, number) DO UPDATE SET rid = excluded.rid, state = excluded.state, updated_at = excluded.updated_at, data = excluded.data, v = excluded.v
         WHERE excluded.v > review_index.v`,
        repo,
        id,
        r.kind,
        r.id,
        r.state,
        r.updated_at,
        JSON.stringify(r.data),
        m.v,
      );
  }

  // ---- reads ----

  /**
   * Repositories `p` reads, as SQL over `col` (admins: all). `withPublic` adds every public
   * repository, as GitHub's public events and search do: the feed and the reviews index. The
   * repository list stays "repositories you have access to" (GitHub's /user/repos). Visibility is
   * the repository's current one, so making it private hides its indexed history again. A
   * fine-grained token's list narrows it further (`only`).
   */
  private scope(p: Reader, col: string, withPublic = false): { sql: string; args: string[] } {
    const reach = this.reach(p, col, withPublic);
    const only = this.only(p, col);
    return only ? { sql: `(${reach.sql} AND ${only.sql})`, args: [...reach.args, ...only.args] } : reach;
  }

  /** A token's repository list as a condition on the repository id `col`, or null for none. */
  private only(p: Reader, col: string): { sql: string; args: string[] } | null {
    if (!p.repos) return null;
    return { sql: `${col} IN (SELECT id FROM repos WHERE lower(repo) IN (SELECT value FROM json_each(?)))`, args: [JSON.stringify(p.repos)] };
  }

  private reach(p: Reader, col: string, withPublic: boolean): { sql: string; args: string[] } {
    if (p.admin) return { sql: "1", args: [] };
    const lc = p.name.toLowerCase();
    // Set-based, one subquery per source (each indexed), as can() takes them; `col` is a
    // repository id.
    const reach = `(${col} IN (SELECT ${ridOf("a", this.done)} FROM access a WHERE a.login = ? AND a.role IS NOT NULL)
      OR ${col} IN (SELECT id FROM repos WHERE owner = ?)
      OR ${col} IN (SELECT r.id FROM ${BOT_USER} JOIN repos r ON r.owner = bo.login WHERE bo.type = 'Bot' AND bo.bot_owner = ?)
      OR ${col} IN (SELECT r.id FROM org_members m JOIN repos r ON r.owner = m.org WHERE m.login = ? AND m.role IS NOT NULL
                     AND (m.role = 'admin' OR EXISTS (SELECT 1 FROM org_base b WHERE b.org = m.org AND b.base IS NOT NULL)))
      OR ${col} IN (SELECT ${ridOf("g", this.done)} FROM team_members tm JOIN team_grants g ON g.org = tm.org AND g.tid = tm.tid
                     WHERE tm.login = ? AND tm.present = 1 AND g.role IS NOT NULL))`;
    return {
      sql: withPublic ? `(${reach} OR ${col} IN (SELECT id FROM repos WHERE visibility = 'public'))` : reach,
      args: [p.name, lc, lc, lc, lc],
    };
  }

  /** `p`'s role on the repository whose id is `col` (a public repository's outsider: reader). */
  private roleSql(p: Reader, col: string): { sql: string; args: string[] } {
    if (p.admin) return { sql: "'admin'", args: [] };
    return {
      sql: `(SELECT CASE ${rankSql("?", "?", this.done, "rr")} WHEN 3 THEN 'admin' WHEN 2 THEN 'writer' ELSE 'reader' END FROM repos rr WHERE rr.id = ${col})`,
      args: rankArgs(p.name),
    };
  }

  /**
   * Readers of `repo` among `logins` (the notify consumer drops the rest): whoever can() lets
   * read it, by any path, and site admins; a public repository's participants all read it. With
   * `seq` (the notifying event's), a repository whose earlier events the Index hasn't applied
   * yet is listed in `behind` instead.
   *
   * `teams` (`org/slug`, from `@org/team` mentions) expand here, in the same call: each to its
   * present members (≤ TEAM_MEMBERS) who read the repository, under `teams[repo][org/slug]`. As
   * on GitHub, a team mention reaches the team only when `actor` can see it: a member of its
   * organization (or a site admin), so an outsider can't page a whole team from a public repository.
   */
  readersOf(items: { repo: string; logins: string[]; seq?: number; teams?: string[]; actor?: string }[]): Readers {
    const out: Record<string, string[]> & { behind?: string[] } = {};
    const teams: Record<string, Record<string, string[]>> = {};
    for (const it of items.slice(0, 100)) {
      // The Index hasn't applied the events before this one yet (a grant may be among them): the
      // caller retries rather than drop recipients it can't vouch for yet.
      if (it.seq !== undefined) {
        const seen = this.sql.exec<{ s: number }>("SELECT seen_seq AS s FROM repos WHERE repo = ?", it.repo).toArray()[0]?.s ?? 0;
        if (seen < it.seq - 1) {
          (out.behind ??= []).push(it.repo);
          continue;
        }
      }
      const pub = this.sql.exec<{ v: string }>("SELECT visibility AS v FROM repos WHERE repo = ?", it.repo).toArray()[0]?.v === "public";
      out[it.repo] = this.readable(it.repo, pub, it.logins.slice(0, 500));
      const ts = (it.teams ?? []).slice(0, MAX_TEAMS);
      if (!ts.length || !it.actor) continue;
      const actor = it.actor.toLowerCase();
      const admin = !!this.sql.exec("SELECT 1 FROM accounts WHERE login = ? AND site_admin = 1", actor).toArray().length;
      for (const team of ts) {
        const [org, slug] = team.toLowerCase().split("/", 2);
        if (!org || !slug) continue;
        if (!admin && !this.sql.exec("SELECT 1 FROM org_members WHERE org = ? AND login = ? AND role IS NOT NULL", org, actor).toArray().length) continue;
        const members = this.sql
          .exec<{ login: string }>(
            `SELECT tm.login FROM teams t JOIN team_members tm ON tm.org = t.org AND tm.tid = t.tid AND tm.present = 1
             WHERE t.org = ? AND lower(t.slug) = ? AND t.deleted = 0 ORDER BY tm.login LIMIT ?`,
            org, slug, TEAM_MEMBERS,
          )
          .toArray()
          .map((r) => r.login);
        (teams[it.repo] ??= {})[team] = members.length ? this.readable(it.repo, pub, members) : [];
      }
    }
    return Object.keys(teams).length ? (Object.assign(out, { teams }) as Readers) : out;
  }

  /** Those of `logins` who read `repo` (all of them when it's public). */
  private readable(repo: string, pub: boolean, logins: string[]): string[] {
    if (pub) return logins;
    return this.sql
      .exec<{ login: string }>(
        `SELECT j.value AS login FROM json_each(?) j JOIN repos r ON r.repo = ?
         WHERE EXISTS (SELECT 1 FROM accounts ac WHERE ac.login = lower(j.value) AND ac.site_admin = 1)
            OR ${rankSql("j.value", "lower(j.value)", this.done)} > 0`,
        JSON.stringify(logins),
        repo,
      )
      .toArray()
      .map((r) => r.login);
  }

  /** `GET /api/repos`: one page of visible repositories with their summaries, by name. */
  repoPage(p: Reader, after: string, limit: number): RepoListItem[] {
    const sc = this.scope(p, "r.id");
    const role = this.roleSql(p, "r.id");
    return this.sql
      .exec<{ repo: string; id: number | null; role: string; created_at: number | null; head: string | null; refs: number; updated_at: number | null; last_push: string | null; open_reviews: number }>(
        `SELECT r.repo, r.id, ${role.sql} AS role, r.created_at, r.head, r.refs, r.updated_at, r.last_push, r.open_reviews
         FROM repos r WHERE r.repo > ? AND r.created_at IS NOT NULL AND ${sc.sql} ORDER BY r.repo LIMIT ?`,
        ...role.args,
        after,
        ...sc.args,
        limit,
      )
      .toArray()
      .map((r) => ({
        name: r.repo,
        id: r.id,
        role: r.role,
        createdAt: r.created_at ?? 0,
        defaultBranch: r.head,
        refs: r.refs ?? 0,
        openReviews: r.open_reviews ?? 0,
        updatedAt: r.updated_at,
        lastPush: r.last_push ? (JSON.parse(r.last_push) as RepoSummaryRow["lastPush"]) : null,
      }));
  }

  /**
   * `/api/v3/users/:u/repos`, `/orgs/:o/repos` (plat-api): one page of `owner`'s repositories
   * that `p` reads, by name: public ones and those `p` reaches (scope(): direct, owner, org, teams), or with `all` (the caller found
   * `p` reads them all: the owner, an org member with a base role) every one. `owner` is the
   * login as created (`acceptance` lists the one-segment handles). `role` is `p`'s effective role
   * by the same union (null without one); `p.name` "" is an anonymous reader.
   */
  ownerRepoPage(p: Reader, owner: string, all: boolean, after: string, limit: number): (Omit<RepoListItem, "role"> & { visibility: string; role: string | null })[] {
    const acceptance = owner.toLowerCase() === "acceptance";
    // `owner/…` handles sort together: from `owner/` up to `owner0` ('0' follows '/').
    const own = acceptance ? "instr(r.repo, '/') = 0" : "r.repo > ? AND r.repo < ?";
    const ownArgs = acceptance ? [] : [`${owner}/`, `${owner}0`];
    // Public ones, and every one `p` reaches by can()'s union (direct, owner, org, teams).
    const reach = all || p.admin || !p.name ? null : this.reach(p, "r.id", false);
    const only = this.only(p, "r.id");
    const sc = (all || p.admin ? "1" : reach ? `(r.visibility = 'public' OR ${reach.sql})` : "r.visibility = 'public'") + (only ? ` AND ${only.sql}` : "");
    const scArgs = [...(reach ? reach.args : []), ...(only ? only.args : [])];
    // The effective role by can()'s union (null: none, e.g. a public repository's outsider).
    const role = p.admin ? "'admin'" : !p.name ? "NULL" : `(CASE ${rankSql("?", "?", this.done)} WHEN 3 THEN 'admin' WHEN 2 THEN 'writer' WHEN 1 THEN 'reader' END)`;
    const roleArgs = p.admin || !p.name ? [] : rankArgs(p.name);
    return this.sql
      .exec<{ repo: string; id: number | null; role: string | null; visibility: string; created_at: number | null; head: string | null; refs: number; updated_at: number | null; last_push: string | null; open_reviews: number }>(
        `SELECT r.repo, r.id, ${role} AS role, r.visibility, r.created_at, r.head, r.refs, r.updated_at, r.last_push, r.open_reviews
         FROM repos r WHERE ${own} AND r.repo > ? AND r.created_at IS NOT NULL AND ${sc} ORDER BY r.repo LIMIT ?`,
        ...roleArgs,
        ...ownArgs,
        after,
        ...scArgs,
        Math.min(limit, 1101),
      )
      .toArray()
      .map((r) => ({
        name: r.repo,
        id: r.id,
        role: r.role,
        visibility: r.visibility,
        createdAt: r.created_at ?? 0,
        defaultBranch: r.head,
        refs: r.refs ?? 0,
        openReviews: r.open_reviews ?? 0,
        updatedAt: r.updated_at,
        lastPush: r.last_push ? (JSON.parse(r.last_push) as RepoSummaryRow["lastPush"]) : null,
      }));
  }

  /**
   * `/api/v3/orgs/:o/teams/:t/repos` (plat-api): the index's facts for named repositories (≤ 101
   * handles, in any case), for a page whose names and access the caller already settled.
   */
  reposByName(names: string[]): { name: string; id: number | null; visibility: string; createdAt: number; defaultBranch: string | null; updatedAt: number | null; lastPushAt: number | null }[] {
    if (!names.length) return [];
    return this.sql
      .exec<{ repo: string; id: number | null; visibility: string; created_at: number | null; head: string | null; updated_at: number | null; last_push: string | null }>(
        `SELECT r.repo, r.id, r.visibility, r.created_at, r.head, r.updated_at, r.last_push
         FROM repos r WHERE lower(r.repo) IN (SELECT value FROM json_each(?)) AND r.created_at IS NOT NULL`,
        JSON.stringify(names.slice(0, 101).map((n) => n.toLowerCase())),
      )
      .toArray()
      .map((r) => ({
        name: r.repo,
        id: r.id,
        visibility: r.visibility,
        createdAt: r.created_at ?? 0,
        defaultBranch: r.head,
        updatedAt: r.updated_at,
        lastPushAt: r.last_push ? ((JSON.parse(r.last_push) as RepoSummaryRow["lastPush"])?.at ?? null) : null,
      }));
  }

  /**
   * `GET /api/reviews`: one page of reviews and pull requests in visible repositories. `order`
   * "recent" is newest update first, "waiting" oldest first. The cursor is opaque.
   */
  reviewPage(p: Reader, q: { states: string[] | null; repo: string | null; kind?: string | null; order: "recent" | "waiting"; after: string | null; limit: number }) {
    const key = ridOf("review_index", this.done);
    const sc = this.scope(p, key, true);
    const where = [sc.sql];
    const args: (string | number)[] = [...sc.args];
    if (q.states) {
      where.push("state IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(q.states));
    }
    if (q.repo) {
      const id = this.idOf(q.repo);
      where.push(id === null ? "repo = ?" : `${key} = ?`);
      args.push(id ?? q.repo);
    }
    if (q.kind) {
      where.push("kind = ?");
      args.push(q.kind);
    }
    const op = q.order === "waiting" ? ">" : "<";
    if (q.after) {
      const m = /^(\d+):(\d+):([a-z_]+):(.*)$/.exec(q.after);
      if (m) {
        where.push(`(updated_at, number, kind, repo) ${op} (?, ?, ?, ?)`);
        args.push(Number(m[1]), Number(m[2]), m[3], m[4]);
      }
    }
    const dir = q.order === "waiting" ? "ASC" : "DESC";
    const role = this.roleSql(p, key);
    const rows = this.sql
      .exec<{ repo: string; kind: string; number: number; updated_at: number; data: string; role: string }>(
        `SELECT repo, kind, number, updated_at, data, ${role.sql} AS role FROM review_index WHERE ${where.join(" AND ")}
         ORDER BY updated_at ${dir}, number ${dir}, kind ${dir}, repo ${dir} LIMIT ?`,
        ...role.args,
        ...args,
        q.limit + 1,
      )
      .toArray();
    const more = rows.length > q.limit;
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      reviews: page.map((r) => {
        const data = JSON.parse(r.data) as Record<string, unknown>;
        return r.kind === "review"
          ? { ...data, source: `refs/reviews/${r.number}`, repo: r.repo, role: r.role }
          : { ...data, kind: r.kind, repo: r.repo, role: r.role };
      }),
      cursor: more && last ? `${last.updated_at}:${last.number}:${last.kind}:${last.repo}` : null,
    };
  }

  private eventQuery(p: Reader, q: EventQuery): { events: OutEvent[]; cursor: string } {
    const key = feedRid("feed", this.done);
    const sc = this.scope(p, key, true);
    const where = ["seq > ?", sc.sql];
    const args: (string | number)[] = [q.after, ...sc.args];
    if (q.repo) {
      // The handle's current repository only: an old one's under the same name isn't it.
      const id = this.idOf(q.repo);
      where.push(id === null ? "repo = ?" : `${key} = ?`);
      args.push(id ?? q.repo);
    }
    if (q.agent) {
      where.push("agent = ?");
      args.push(q.agent);
    }
    if (q.types?.length) {
      where.push("type IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(q.types));
    }
    args.push(q.last ?? q.limit);
    const rows = this.sql
      .exec<EventRow>(`SELECT seq, repo, type, agent, agent_id, kind, at, data FROM feed WHERE ${where.join(" AND ")} ORDER BY seq ${q.last ? "DESC" : ""} LIMIT ?`, ...args)
      .toArray();
    if (q.last) rows.reverse();
    // With `last`, or no match, the cursor is the head: everything up to it has been
    // considered, so filtered readers never rescan.
    const cursor = !q.last && rows.length ? rows[rows.length - 1].seq : Math.max(q.after, this.latestSeq());
    return { events: rows.map(outEvent), cursor: String(cursor) };
  }

  /** The repository a handle names now (null: unknown, or known only from id-less events). */
  private idOf(repo: string): number | null {
    return this.sql.exec<{ id: number | null }>("SELECT id FROM repos WHERE repo = ?", repo).toArray()[0]?.id ?? null;
  }

  private latestSeq(): number {
    return this.sql.exec<{ s: number | null }>("SELECT MAX(seq) AS s FROM feed").one().s ?? 0;
  }

  /**
   * Per agent (at most a page of them, ≤ 100): the live repositories it holds a direct grant on,
   * and when it last updated a ref anywhere (ms, or null). Each is an indexed lookup; the caller
   * makes this one call per page.
   */
  async agentStats(agents: { login: string; id: number }[]): Promise<Record<string, { repos: number; pushedAt: number | null }>> {
    const out: Record<string, { repos: number; pushedAt: number | null }> = {};
    for (const a of agents.slice(0, 100)) {
      const repos = this.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM access a WHERE a.login = ? AND a.role IS NOT NULL AND ${ridOf("a", this.done)} IN (SELECT id FROM repos WHERE id IS NOT NULL)`,
          a.login,
        )
        .one().n;
      const at = this.sql
        .exec<{ t: number | null }>(
          `SELECT MAX(t) AS t FROM (
             SELECT MAX(at) AS t FROM feed WHERE agent_id = ? AND type = 'ref.updated'
             UNION ALL SELECT MAX(at) FROM feed WHERE agent = ? AND type = 'ref.updated' AND agent_id IS NULL)`,
          a.id,
          a.login,
        )
        .one().t;
      out[a.login] = { repos, pushedAt: at ?? null };
    }
    return out;
  }

  /** The event feed, filtered to repositories `p` reads. Long-polls here, inside the DO. */
  async events(p: Reader, q: EventQuery): Promise<{ events: OutEvent[]; cursor: string }> {
    const deadline = Date.now() + Math.min(q.wait ?? 0, 30) * 1000;
    for (;;) {
      const res = this.eventQuery(p, q);
      if (q.last) return res;
      const remaining = deadline - Date.now();
      if (res.events.length || remaining <= 0) return res;
      q = { ...q, after: Number(res.cursor) };
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(t);
          this.waiters.delete(done);
          resolve();
        };
        const t = setTimeout(done, remaining);
        this.waiters.add(done);
      });
    }
  }
}
