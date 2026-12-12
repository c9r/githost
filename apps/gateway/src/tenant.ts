import { DurableObject } from "cloudflare:workers";
import { applyAspectMigrations, type Migration } from "./migrate";
import type { Env } from "./env";
import { prunePrefix, pruneByTime, retain, retainBy } from "./retention";
import { warnIfLarge } from "./storagewatch";
import retention0001 from "../migrations/retention/0001-due.sql";
import tenant0001 from "../migrations/tenant/0001-index.sql";
import { handleOf, isOrgEvent, type OrgEvent, type QueueBody, type RepoEvent, type StateMessage } from "./events/emit";
import { FEED_KEEP_MS, FEED_PRUNE_PAGE, feedRow, legacyRole, type RepoSummaryRow, slimData } from "./events/index-do";

/**
 * A tenant's own store (program reads.md, "Tenants: complete isolation"): one Durable Object per
 * root project, an organization or a person's own account, `TENANT.idFromName("t<accountId>")`.
 * It holds the tenant's index (feed, repository list, review index, members, teams, team grants),
 * and every read of those is one call here. Nothing global lives in it, and no request for one
 * tenant can reach another's: a request names the object by the tenant's id, which the directory
 * (Registry, DB_ACCOUNTS) gives.
 *
 * Writers: the `index` consumer (ingest, one call per tenant per batch: src/events/queue.ts), and
 * the Index's bounded backfill (absorb). Every write is idempotent, as the Index's are: events by
 * (repository id, seq), state by the repository's state version, membership and grants by seq.
 */

/** What a backfill page carries: rows as the Index holds them, by table (src/events/index-do.ts tenantBackfill). */
export type AbsorbRows = {
  accounts?: { login: string; id: number | null; type: string | null; bot_owner: string | null; seq: number }[];
  org_members?: { login: string; role: string | null; seq: number }[];
  org_base?: { base: string | null; seq: number }[];
  teams?: { tid: number; slug: string | null; deleted: number; seq: number }[];
  team_members?: { tid: number; login: string; present: number; seq: number }[];
  repos?: {
    id: number;
    repo: string;
    created_at: number | null;
    visibility: string;
    head: string | null;
    refs: number;
    updated_at: number | null;
    last_push: string | null;
    open_reviews: number;
    state_v: number;
    seen_seq: number;
  }[];
  access?: { rid: number; login: string; role: string | null; refs: string | null; seq: number }[];
  team_grants?: { rid: number; tid: number; role: string | null; seq: number }[];
  review_index?: { rid: number; repo: string; kind: string; number: number; state: string; updated_at: number; data: string; v: number }[];
  feed?: { rid: number; repo: string; repo_seq: number; type: string; agent: string; agent_id: number | null; kind: string; at: number; data: string }[];
};

/** This class's schema migrations, in the order they apply. Append only (docs/UPGRADING.md). */
export const TENANT_MIGRATIONS: readonly Migration[] = [
  { aspect: "tenant", version: 1, name: "index", sql: tenant0001 },
  // When each retention pass is next due (src/retention.ts).
  { aspect: "retention", version: 1, name: "due", sql: retention0001 },
];

/** A handle's owner, lowercased (`acceptance` for a bare name). */
const ownerOf = (handle: string) => (handle.includes("/") ? handle.slice(0, handle.indexOf("/")).toLowerCase() : "acceptance");
const kindOf = (ev: RepoEvent) => ev.actor.kind ?? (ev.actor.type === "Bot" ? "agent" : "human");
const lc = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : null);
/** An org's base role ("none" is none). */
const baseOf = (v: unknown) => (typeof v === "string" && v !== "none" ? legacyRole(v) : null);

export class Tenant extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    applyAspectMigrations(ctx.storage, TENANT_MIGRATIONS);
  }

  private meta(k: string): string | null {
    return this.sql.exec<{ v: string }>("SELECT v FROM tenant_meta WHERE k = ?", k).toArray()[0]?.v ?? null;
  }

  private setMeta(k: string, v: string): void {
    this.sql.exec("INSERT INTO tenant_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }

  /** This object's tenant id: set by its first write, which names it (reads never need it). */
  private tenantId(t: number): number {
    const had = Number(this.meta("tenant") ?? 0);
    if (had && had !== t) throw new Error(`tenant ${t} written to t${had}`);
    if (!had) this.setMeta("tenant", String(t));
    return t;
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    await retain(this.ctx.storage, "feed", now, (n) => this.pruneFeed(n));
    await retain(this.ctx.storage, "reviews", now, (n) =>
      pruneByTime(this.sql, { table: "review_index", time: "updated_at", where: "state IN ('closed', 'merged')", cutoff: n - FEED_KEEP_MS, keepMs: FEED_KEEP_MS, page: FEED_PRUNE_PAGE, now: n }),
    );
    await warnIfLarge(this.ctx.storage, "a Tenant DO");
  }

  /** One page of the feed's rows past FEED_KEEP_MS, and the window's new start (a cursor below it answers 410). */
  private pruneFeed(now: number): number | null {
    return prunePrefix(this.sql, {
      table: "feed", key: "seq", time: "at", cutoff: now - FEED_KEEP_MS, keepMs: FEED_KEEP_MS, page: FEED_PRUNE_PAGE, now,
      before: (through) =>
        this.sql.exec("INSERT INTO feed_window (id, through, at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET through = max(through, excluded.through), at = excluded.at", through, now),
    }).next;
  }

  /** The retention passes are due by when what was just written can expire. */
  private async schedule(addedFeed: boolean): Promise<void> {
    if (addedFeed) await retainBy(this.ctx.storage, "feed", Date.now() + FEED_KEEP_MS);
    await retainBy(this.ctx.storage, "reviews", Date.now() + FEED_KEEP_MS);
  }

  // ---- writes: the `index` consumer, one call per tenant per batch ----

  /**
   * Apply this tenant's messages from one batch (the consumer routed them here by their tenant).
   * Idempotent; order across repositories doesn't matter. Messages without a repository id (from
   * Repo DOs older than ids) aren't the tenant's: the Index alone had them.
   */
  async ingest(tenant: number, bodies: QueueBody[]): Promise<{ added: number }> {
    let added = 0;
    this.ctx.storage.transactionSync(() => {
      const t = this.tenantId(tenant);
      for (const b of bodies) {
        if (b.type === "githost.state") this.applyState(b as StateMessage);
        else if (isOrgEvent(b)) this.applyOrgEvent(b);
        else added += this.applyEvent(t, b as RepoEvent);
      }
    });
    await this.schedule(added > 0);
    return { added };
  }

  /**
   * One page of the Index's rows for this tenant (the backfill: src/events/index-do.ts
   * tenantBackfill), through the same guarded writes as ingest, so a row older than what the
   * consumer already wrote changes nothing. Bounded by the page the Index sends.
   */
  async absorb(tenant: number, rows: AbsorbRows): Promise<void> {
    let feed = false;
    this.ctx.storage.transactionSync(() => {
      const t = this.tenantId(tenant);
      for (const a of rows.accounts ?? []) this.setAccount(a.login, a.id, a.type, a.bot_owner, a.seq);
      for (const m of rows.org_members ?? []) this.setMember(m.login, m.role, m.seq);
      for (const b of rows.org_base ?? []) this.setBase(b.base, b.seq);
      for (const x of rows.teams ?? []) this.setTeam(x.tid, x.slug, x.deleted, x.seq);
      for (const m of rows.team_members ?? []) this.setTeamMember(m.tid, m.login, m.present, m.seq);
      for (const r of rows.repos ?? []) {
        if (r.created_at === null) continue;
        this.sql.exec(
          `INSERT INTO repos (id, repo, owner, created_at, visibility, head, refs, updated_at, last_push, open_reviews, state_v, seen_seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET created_at = COALESCE(repos.created_at, excluded.created_at), seen_seq = MAX(repos.seen_seq, excluded.seen_seq),
             head = CASE WHEN excluded.state_v > repos.state_v THEN excluded.head ELSE repos.head END,
             refs = CASE WHEN excluded.state_v > repos.state_v THEN excluded.refs ELSE repos.refs END,
             updated_at = CASE WHEN excluded.state_v > repos.state_v THEN excluded.updated_at ELSE repos.updated_at END,
             last_push = CASE WHEN excluded.state_v > repos.state_v THEN excluded.last_push ELSE repos.last_push END,
             open_reviews = CASE WHEN excluded.state_v > repos.state_v THEN excluded.open_reviews ELSE repos.open_reviews END,
             state_v = MAX(repos.state_v, excluded.state_v)
           WHERE repos.deleted = 0`,
          r.id, r.repo, ownerOf(r.repo), r.created_at, r.visibility, r.head, r.refs, r.updated_at, r.last_push, r.open_reviews, r.state_v, r.seen_seq,
        );
      }
      for (const a of rows.access ?? []) this.setAccess(a.rid, a.login, a.role, a.refs, a.seq);
      for (const g of rows.team_grants ?? []) this.setTeamGrant(g.rid, g.tid, g.role, g.seq);
      for (const r of rows.review_index ?? []) this.setReview(t, r.rid, r.repo, r.kind, r.number, r.state, r.updated_at, r.data, r.v);
      for (const f of rows.feed ?? []) {
        feed = true;
        this.sql.exec(
          "INSERT OR IGNORE INTO feed (tenant, rid, repo, repo_seq, type, agent, agent_id, kind, at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          t, f.rid, f.repo, f.repo_seq, f.type, f.agent, f.agent_id, f.kind, f.at, f.data,
        );
      }
    });
    await this.schedule(feed);
  }

  // ---- the guarded writes ----

  private setAccount(login: string, id: number | null, type: string | null, botOwner: string | null, seq: number): void {
    this.sql.exec(
      `INSERT INTO accounts (login, id, type, bot_owner, seq) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (login) DO UPDATE SET id = excluded.id, type = excluded.type, bot_owner = COALESCE(excluded.bot_owner, accounts.bot_owner), seq = excluded.seq
       WHERE excluded.seq > accounts.seq`,
      login, id, type, botOwner, seq,
    );
  }

  private setMember(login: string, role: string | null, seq: number): void {
    this.sql.exec(
      `INSERT INTO org_members (login, role, seq) VALUES (?, ?, ?)
       ON CONFLICT (login) DO UPDATE SET role = excluded.role, seq = excluded.seq WHERE excluded.seq > org_members.seq`,
      login, role, seq,
    );
    // Leaving the org leaves its teams (no per-team events are sent for that).
    if (!role) this.sql.exec("UPDATE team_members SET present = 0, seq = ? WHERE login = ? AND seq < ?", seq, login, seq);
  }

  private setBase(base: string | null, seq: number): void {
    this.sql.exec(
      `INSERT INTO org_base (id, base, seq) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET base = excluded.base, seq = excluded.seq WHERE excluded.seq > org_base.seq`,
      base, seq,
    );
  }

  private setTeam(tid: number, slug: string | null, deleted: number, seq: number): void {
    this.sql.exec(
      `INSERT INTO teams (tid, slug, deleted, seq) VALUES (?, ?, ?, ?)
       ON CONFLICT (tid) DO UPDATE SET slug = excluded.slug, deleted = excluded.deleted, seq = excluded.seq WHERE excluded.seq > teams.seq`,
      tid, slug, deleted, seq,
    );
    // A deleted team's members go; its grants then reach no one (a new team of the slug has a new id).
    if (deleted) this.sql.exec("UPDATE team_members SET present = 0, seq = ? WHERE tid = ? AND seq < ?", seq, tid, seq);
  }

  private setTeamMember(tid: number, login: string, present: number, seq: number): void {
    // Nothing from before the team was deleted, or before the member left the org, comes back.
    if (present) {
      const gone = this.sql.exec<{ n: number }>(
        `SELECT (SELECT COUNT(*) FROM teams WHERE tid = ? AND deleted = 1 AND seq > ?)
              + (SELECT COUNT(*) FROM org_members WHERE login = ? AND role IS NULL AND seq > ?) AS n`,
        tid, seq, login, seq,
      ).one().n;
      if (gone) return;
    }
    this.sql.exec(
      `INSERT INTO team_members (tid, login, present, seq) VALUES (?, ?, ?, ?)
       ON CONFLICT (tid, login) DO UPDATE SET present = excluded.present, seq = excluded.seq WHERE excluded.seq > team_members.seq`,
      tid, login, present, seq,
    );
  }

  private setTeamGrant(rid: number, tid: number, role: string | null, seq: number): void {
    this.sql.exec(
      `INSERT INTO team_grants (rid, tid, role, seq) VALUES (?, ?, ?, ?)
       ON CONFLICT (rid, tid) DO UPDATE SET role = excluded.role, seq = excluded.seq WHERE excluded.seq > team_grants.seq`,
      rid, tid, legacyRole(role), seq,
    );
  }

  private setAccess(rid: number, login: string, rawRole: string | null, refs: string | null, seq: number): void {
    this.sql.exec(
      `INSERT INTO access (rid, login, role, refs, seq) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (rid, login) DO UPDATE SET role = excluded.role, refs = excluded.refs, seq = excluded.seq WHERE excluded.seq > access.seq`,
      rid, login, legacyRole(rawRole), refs, seq,
    );
  }

  private setReview(t: number, rid: number, repo: string, kind: string, number: number, state: string, updatedAt: number, data: string, v: number): void {
    this.sql.exec(
      `INSERT INTO review_index (rid, tenant, repo, kind, number, state, updated_at, data, v) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (rid, kind, number) DO UPDATE SET repo = excluded.repo, state = excluded.state, updated_at = excluded.updated_at, data = excluded.data, v = excluded.v
       WHERE excluded.v > review_index.v`,
      rid, t, repo, kind, number, state, updatedAt, data, v,
    );
  }

  /** Membership, teams and base role from an organization's Account DO; an account's own `account` events. */
  private applyOrgEvent(ev: OrgEvent): void {
    const p = ev.payload as Record<string, unknown>;
    const seq = ev.seq;
    if (ev.type === "account") {
      const a = (p.account ?? {}) as { id?: number; login?: string; type?: string; owner?: string | null };
      const login = lc(a.login) ?? ev.organization.login.toLowerCase();
      this.setAccount(login, a.id ?? null, a.type ?? null, a.type === "Bot" ? lc(a.owner) : null, seq);
      // An organization starts with the base role it was made with (the Account DO's default: read).
      if (a.type === "Organization") this.setBase("default_repository_permission" in p ? baseOf(p.default_repository_permission) : "reader", seq);
    } else if (ev.type === "organization") {
      if (ev.action === "edited" && "default_repository_permission" in p) this.setBase(baseOf(p.default_repository_permission), seq);
      const m = (p.membership ?? null) as { user?: { login?: string }; role?: string } | null;
      const login = lc(m?.user?.login);
      if (login && (ev.action === "member_added" || ev.action === "member_removed"))
        this.setMember(login, ev.action === "member_added" ? (m!.role === "admin" ? "admin" : "member") : null, seq);
    } else if (ev.type === "team") {
      const t = (p.team ?? null) as { id?: number; slug?: string } | null;
      if (typeof t?.id === "number") this.setTeam(t.id, t.slug ?? null, ev.action === "deleted" ? 1 : 0, seq);
    } else if (ev.type === "membership" && p.scope === "team") {
      const t = (p.team ?? null) as { id?: number } | null;
      const login = lc((p.member as { login?: string } | undefined)?.login);
      if (typeof t?.id === "number" && login) this.setTeamMember(t.id, login, ev.action === "added" ? 1 : 0, seq);
    }
  }

  /**
   * The repository's row, made if new. A repository deleted is `stale`: late events for it change
   * nothing (ids are never reused, so a recreated one is another row).
   */
  private current(rid: number, repo: string): { stale: boolean } {
    this.sql.exec("INSERT OR IGNORE INTO repos (id, repo, owner) VALUES (?, ?, ?)", rid, repo, ownerOf(repo));
    return { stale: this.sql.exec<{ deleted: number }>("SELECT deleted FROM repos WHERE id = ?", rid).one().deleted === 1 };
  }

  /** `repository deleted`: the repository's grants and reviews go, its summary empties, and its feed hides (reads skip deleted rows). */
  private applyDeleted(rid: number): void {
    this.sql.exec("DELETE FROM access WHERE rid = ?", rid);
    this.sql.exec("DELETE FROM team_grants WHERE rid = ?", rid);
    this.sql.exec("DELETE FROM review_index WHERE rid = ?", rid);
    this.sql.exec(
      `UPDATE repos SET deleted = 1, created_at = NULL, visibility = 'private', head = NULL, refs = 0, updated_at = NULL, last_push = NULL, open_reviews = 0 WHERE id = ?`,
      rid,
    );
  }

  private applyEvent(t: number, ev: RepoEvent): number {
    const rid = ev.repo.id;
    if (!rid) return 0;
    const repo = handleOf(ev.repo.full_name);
    const p = ev.payload as Record<string, unknown>;
    const at = Date.parse(ev.at);
    if (this.current(rid, repo).stale) return 0;
    this.sql.exec("UPDATE repos SET seen_seq = MAX(seen_seq, ?), repo = ? WHERE id = ?", ev.seq, repo, rid);
    if (ev.type === "repository") {
      if (ev.action === "created") {
        this.sql.exec("UPDATE repos SET created_at = COALESCE(created_at, ?), visibility = ? WHERE id = ?", at, ev.repo.visibility, rid);
        for (const c of (p.collaborators ?? []) as { login: string; role: string; refs: string[] | null }[])
          this.setAccess(rid, c.login, c.role, c.refs ? JSON.stringify(c.refs) : null, ev.seq);
      } else if (ev.action === "deleted") {
        this.applyDeleted(rid);
        return 0;
      } else if (ev.action === "publicized" || ev.action === "privatized") {
        this.sql.exec("UPDATE repos SET visibility = ? WHERE id = ?", ev.action === "publicized" ? "public" : "private", rid);
      }
    } else if (ev.type === "team" || ev.type === "team_add") {
      const tm = (p.team ?? null) as { id?: number | null; permission?: string } | null;
      if (typeof tm?.id === "number") this.setTeamGrant(rid, tm.id, ev.action === "removed_from_repository" ? null : String(p.permission ?? tm.permission ?? "read"), ev.seq);
    } else if (ev.type === "member") {
      const login = (p.member as { login?: string } | undefined)?.login;
      const refs = (p.refs as string[] | null) ?? null;
      if (login) this.setAccess(rid, login, ev.action === "removed" ? null : String(p.role ?? "reader"), refs ? JSON.stringify(refs) : null, ev.seq);
    }
    const row = feedRow(ev);
    if (!row) return 0;
    return this.sql.exec(
      "INSERT OR IGNORE INTO feed (tenant, rid, repo, repo_seq, type, agent, agent_id, kind, at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      t, rid, repo, ev.seq, row.type, ev.actor.login, ev.actor.id || null, kindOf(ev), at, JSON.stringify(slimData(row.data)),
    ).rowsWritten;
  }

  private applyState(m: StateMessage): void {
    const rid = m.repo.id;
    if (!rid) return;
    const repo = handleOf(m.repo.full_name);
    if (this.current(rid, repo).stale) return;
    const t = Number(this.meta("tenant"));
    const s = m.summary as RepoSummaryRow | null;
    if (s)
      this.sql.exec(
        `UPDATE repos SET head = ?, refs = ?, updated_at = ?, last_push = ?, open_reviews = ?, state_v = ? WHERE id = ? AND state_v < ?`,
        s.head, s.refs, s.updatedAt, s.lastPush ? JSON.stringify(s.lastPush) : null, s.openReviews, m.v, rid, m.v,
      );
    for (const r of m.reviews) this.setReview(t, rid, repo, r.kind, r.id, r.state, r.updated_at, JSON.stringify(r.data), m.v);
  }
}
