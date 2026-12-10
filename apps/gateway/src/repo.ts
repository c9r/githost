import { DurableObject } from "cloudflare:workers";
import { type Env, registry } from "./env";
import type { IndexedReview, Kind, RepoSummaryRow } from "./registry";
import { ZERO_ID } from "./wire";
import { deletePacks, repackPlan } from "./packstore";
import { engineFetch } from "./budget";
import { ciAlarm, ciOp } from "./ci/store";
import {
  ACCESS_SCHEMA,
  type AccessInfo,
  accessInfo,
  type Collaborator,
  initAccess,
  policyFor,
  removeCollaborator,
  type RepoMeta,
  type RepoPolicyPart,
  setCollaborator,
  setProtected,
  setTeamGrant,
  setVisibility,
} from "./repo/access";
import type { Role } from "./auth/actions";
import { storageKey } from "./accounts/names";

export type RefRow = {
  name: string;
  oid: string;
  peeled: string | null;
};

export interface Update {
  ref: string;
  old: string;
  new: string;
  /** For annotated tags: the object the tag points to, finally. */
  peeled?: string | null;
}

/** A pushed pack waiting to be recorded with the ref updates that need it. */
export type NewPack = {
  key: string;
  objects: number;
  bytes: number;
  duplicates: number;
  agent: string;
  known: string[];
  /** Commits the pack brings in, attributed to the push that brought them (first one wins). */
  commits?: string[];
};

export type PackRow = {
  key: string;
  objects: number;
  bytes: number;
  /** Objects earlier packs already hold; packs with none can be streamed back to back. */
  duplicates: number;
};

export type LogEntry = {
  agent: string;
  ref: string;
  old: string;
  new: string;
};

/** Who did something, and in which repository (the DO doesn't otherwise know its name). */
export interface Actor {
  repo: string;
  name: string;
  kind: Kind;
}

export type Reason = "push" | "merge" | "review";
export type ReviewState = "open" | "approved" | "rejected" | "merged";
/** How a review reached its target: the engine's answer for the method asked for. */
export type MergeMethod = "fast-forward" | "merge" | "squash" | "rebase" | "up-to-date";

export type ReviewRow = {
  id: number;
  title: string;
  description: string;
  target: string;
  topic: string;
  author: string;
  authorKind: Kind;
  state: ReviewState;
  head: string;
  base: string | null;
  revision: number;
  mergedOid: string | null;
  mergedBy: string | null;
  createdAt: number;
  updatedAt: number;
};

export interface FeedEvent {
  repoSeq: number;
  type: string;
  agent: string;
  kind: Kind;
  at: number;
  data: Record<string, unknown>;
}

const REVIEW_COLS = `id, title, description, target, topic, author, author_kind AS authorKind, state, head, base, revision,
  merged_oid AS mergedOid, merged_by AS mergedBy, created_at AS createdAt, updated_at AS updatedAt`;

export type Check = {
  head: string;
  tip: string;
  mergeable: string;
  conflicts: string[] | null;
  size: { files: number; additions: number; deletions: number } | null;
};

export const reviewRef = (id: number) => `refs/reviews/${id}`;

/**
 * One per repository (idFromName(repo)): refs, the attributed ref log, accepted packs, reviews,
 * and the repository's append-only event log.
 * Ref updates are compare-and-swap inside one synchronous transaction, so concurrent pushes
 * serialize here and a stale `old` is refused rather than overwritten.
 * Events are written in the same transaction as the change they describe, then written to the
 * Registry's cross-repository index in one call, with the repository's summary and any changed
 * reviews (an outbox: `index_sent` tracks the events the index has, `reviews.dirty` the reviews;
 * an alarm retries).
 */
/** How long a merged pack stays in R2 after a repack, for fetches that listed it. */
const PACK_GRACE_MS = 15 * 60_000;

export class Repo extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS refs (
        name TEXT PRIMARY KEY,
        oid TEXT NOT NULL,
        peeled TEXT
      );
      CREATE TABLE IF NOT EXISTS ref_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        agent TEXT NOT NULL,
        ref TEXT NOT NULL,
        old TEXT NOT NULL,
        new TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS packs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        objects INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        duplicates INTEGER NOT NULL DEFAULT 1,
        agent TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commit_pushes (
        oid TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        seq INTEGER,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pack_garbage (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        agent TEXT NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        target TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL,
        author_kind TEXT NOT NULL,
        state TEXT NOT NULL,
        head TEXT NOT NULL,
        base TEXT,
        revision INTEGER NOT NULL,
        merged_oid TEXT,
        merged_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revisions (
        review INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        head TEXT NOT NULL,
        base TEXT,
        by TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (review, revision)
      );
      CREATE TABLE IF NOT EXISTS comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review INTEGER NOT NULL,
        author TEXT NOT NULL,
        author_kind TEXT NOT NULL,
        body TEXT NOT NULL,
        path TEXT,
        line INTEGER,
        revision INTEGER NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS verdicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review INTEGER NOT NULL,
        by TEXT NOT NULL,
        by_kind TEXT NOT NULL,
        verdict TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL,
        at INTEGER NOT NULL
      );
    `);
    for (const stmt of [
      "ALTER TABLE ref_log ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent'",
      "ALTER TABLE ref_log ADD COLUMN reason TEXT NOT NULL DEFAULT 'push'",
      // Nonzero (a change count) while the Registry's index lacks this review's latest state.
      "ALTER TABLE reviews ADD COLUMN dirty INTEGER NOT NULL DEFAULT 1",
      // Last computed mergeability and size: {head, tip, mergeable, conflicts, size}.
      "ALTER TABLE reviews ADD COLUMN checked TEXT",
    ]) {
      try {
        this.sql.exec(stmt);
      } catch {
        // already there
      }
    }
    this.sql.exec("CREATE INDEX IF NOT EXISTS ref_log_new ON ref_log(new)");
    this.sql.exec(ACCESS_SCHEMA);
  }

  // ---- access (platform: repo/access.ts) ----

  /** Create the repository: its access table, and the names it goes by. False if it exists. */
  initRepo(m: RepoMeta, handle: string, collaborators: Collaborator[]): boolean {
    return this.ctx.storage.transactionSync(() => {
      if (!initAccess(this.sql, m, collaborators)) return false;
      this.setMeta("name", handle);
      this.setMeta("key", storageKey(m.id));
      return true;
    });
  }

  /** The access table as `login` needs it for can() (null: no such repository). */
  policy(login: string | null): RepoPolicyPart | null {
    return policyFor(this.sql, login);
  }

  accessInfo(): AccessInfo | null {
    return accessInfo(this.sql);
  }

  setCollaborator(c: Collaborator): Role | null {
    return setCollaborator(this.sql, c);
  }

  removeCollaborator(login: string): Role | null {
    return removeCollaborator(this.sql, login);
  }

  setTeamGrant(slug: string, role: Role | null): void {
    setTeamGrant(this.sql, slug, role);
  }

  setProtected(patterns: string[]): void {
    setProtected(this.sql, patterns);
  }

  setVisibility(v: "private" | "public"): void {
    setVisibility(this.sql, v);
  }

  /** The acceptance log, or null if the repository doesn't exist. */
  logIfExists(): LogEntry[] | null {
    return this.sql.exec("SELECT 1 FROM access_meta").toArray().length ? this.log() : null;
  }

  // ---- events ----

  private meta(k: string): string | null {
    return this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v ?? null;
  }

  private setMeta(k: string, v: string): void {
    this.sql.exec("INSERT OR REPLACE INTO meta VALUES (?, ?)", k, v);
  }

  private emit(a: Actor, type: string, data: Record<string, unknown>, at = Date.now()): void {
    if (a.repo) this.setMeta("name", a.repo);
    this.sql.exec("INSERT INTO events (type, agent, kind, at, data) VALUES (?, ?, ?, ?, ?)", type, a.name, a.kind, at, JSON.stringify(data));
  }

  /** Write unsent events, the summary and dirty reviews to the Registry index, in one call. */
  private async flush(): Promise<void> {
    const repo = this.meta("name");
    if (!repo) return;
    const sent = Number(this.meta("index_sent") ?? 0);
    const rows = this.sql
      .exec<{ seq: number; type: string; agent: string; kind: Kind; at: number; data: string }>(
        "SELECT seq, type, agent, kind, at, data FROM events WHERE seq > ? ORDER BY seq LIMIT 500",
        sent,
      )
      .toArray();
    const dirty = this.sql.exec<{ id: number; dirty: number }>("SELECT id, dirty FROM reviews WHERE dirty > 0 ORDER BY id LIMIT 100").toArray();
    const reviews = dirty.map((d) => this.indexed(d.id)!);
    try {
      await registry(this.env).index(repo, {
        events: rows.map((r) => ({ repoSeq: r.seq, type: r.type, agent: r.agent, kind: r.kind, at: r.at, data: JSON.parse(r.data) })),
        summary: this.summary(),
        reviews,
      });
      if (rows.length) {
        const last = rows[rows.length - 1].seq;
        if (last > Number(this.meta("index_sent") ?? 0)) this.setMeta("index_sent", String(last));
      }
      // Only clear what we sent, and only if it hasn't changed since.
      for (const d of dirty) this.sql.exec("UPDATE reviews SET dirty = 0 WHERE id = ? AND dirty = ?", d.id, d.dirty);
      if (rows.length === 500 || dirty.length === 100) await this.ctx.storage.setAlarm(Date.now());
    } catch (e) {
      console.error(`index write failed: ${(e as Error).message}`);
      await this.ctx.storage.setAlarm(Date.now() + 2000);
    }
  }

  /** A review as the Registry indexes it. */
  private indexed(id: number): IndexedReview | null {
    const r = this.review(id);
    if (!r) return null;
    const verdicts = this.sql
      .exec<{ by: string; byKind: string; verdict: "approve" | "reject"; revision: number; at: number }>(
        `SELECT by, by_kind AS byKind, verdict, revision, at FROM verdicts v WHERE review = ? AND revision = ?
         AND id = (SELECT MAX(id) FROM verdicts w WHERE w.review = v.review AND w.by = v.by AND w.revision = v.revision) ORDER BY id`,
        id,
        r.revision,
      )
      .toArray();
    const raw = this.sql.exec<{ checked: string | null }>("SELECT checked FROM reviews WHERE id = ?", id).one().checked;
    const c = raw ? (JSON.parse(raw) as Check) : null;
    const tip = this.cur(r.target);
    const fresh = c && c.head === r.head && c.tip === tip && r.state !== "merged";
    const commentCount = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM comments WHERE review = ?", id).one().n;
    return {
      ...r,
      verdicts,
      commentCount,
      mergeable: fresh ? c.mergeable : "unknown",
      conflicts: fresh ? c.conflicts : null,
      size: c && c.head === r.head && c.tip === tip ? c.size : null,
    };
  }

  /** Record a review's mergeability and size, computed for (head, tip) by the review page. */
  async noteCheck(id: number, c: Check): Promise<void> {
    const r = this.review(id);
    if (!r || r.head !== c.head || this.cur(r.target) !== c.tip) return;
    const raw = JSON.stringify(c);
    const n = this.sql.exec("UPDATE reviews SET checked = ?, dirty = dirty + 1 WHERE id = ? AND (checked IS NULL OR checked != ?)", raw, id, raw).rowsWritten;
    if (n) await this.flush();
  }

  /** CI's state (runs, jobs, checks, statuses, secrets): one delegating method into ci/store.ts. */
  async ci(op: string, args: Record<string, unknown>): Promise<unknown> {
    return ciOp(this.ctx.storage, this.env, op, args);
  }

  async alarm(): Promise<void> {
    await ciAlarm(this.ctx.storage, this.env).catch((e) => console.error(`ci watchdog: ${(e as Error).message}`));
    await this.flush();
    await this.repack();
    await this.collectPacks();
  }

  // ---- packs: geometric repack (charter: bounded subrequests; PLAN.md "Bounded subrequests") ----

  private async scheduleRepack(): Promise<void> {
    if (repackPlan(this.packList()) === null) return;
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > Date.now()) await this.ctx.storage.setAlarm(Date.now());
  }

  /**
   * One geometric step: the engine merges the newest packs into one (objects held by kept packs
   * left out), stores it in R2, and the pack list swaps in one transaction. The merged packs'
   * R2 objects are deleted later (collectPacks), so a clone already streaming them finishes.
   * A failure throws, and the alarm retries.
   */
  private async repack(): Promise<void> {
    const packs = this.packList();
    const from = repackPlan(packs);
    const repo = this.meta("key");
    if (from === null || !repo) return;
    const merge = packs.slice(from).map((p) => p.key);
    const key = `${repo}/${Date.now()}-${crypto.randomUUID()}.pack`;
    const res = await engineFetch(this.env, `${this.env.ENGINE_URL}/repos/${repo}/repack`, {
      method: "POST",
      headers: { "x-githost-secret": this.env.INTERNAL_SECRET ?? "", "content-type": "application/json" },
      body: JSON.stringify({ packs: packs.map((p) => p.key), merge, key }),
    });
    if (!res.ok) throw new Error(`repack: engine ${res.status}: ${await res.text()}`);
    const out = (await res.json()) as { objects: number; bytes: number };
    const now = Date.now();
    const swapped = this.ctx.storage.transactionSync(() => {
      const live = new Set(this.packList().map((p) => p.key));
      if (!merge.every((k) => live.has(k))) return false;
      for (const k of merge) {
        this.sql.exec("DELETE FROM packs WHERE key = ?", k);
        this.sql.exec("INSERT OR REPLACE INTO pack_garbage (key, at) VALUES (?, ?)", k, now);
      }
      // Objects kept packs hold were left out, so it overlaps none of them.
      if (out.objects) this.insertPack(key, out.objects, out.bytes, 0, "githost");
      return true;
    });
    if (!swapped || !out.objects) this.sql.exec("INSERT OR REPLACE INTO pack_garbage (key, at) VALUES (?, ?)", key, now);
    await this.scheduleRepack();
    const at = await this.ctx.storage.getAlarm();
    if (at === null) await this.ctx.storage.setAlarm(now + PACK_GRACE_MS);
  }

  /** Delete merged packs from R2 once no fetch can still be reading them: one batched call. */
  private async collectPacks(): Promise<void> {
    const due = this.sql
      .exec<{ key: string }>("SELECT key FROM pack_garbage WHERE at <= ? ORDER BY at LIMIT 1000", Date.now() - PACK_GRACE_MS)
      .toArray()
      .map((r) => r.key);
    if (due.length) {
      await deletePacks(this.env, due);
      for (const k of due) this.sql.exec("DELETE FROM pack_garbage WHERE key = ?", k);
    }
    const next = this.sql.exec<{ at: number }>("SELECT min(at) AS at FROM pack_garbage").toArray()[0]?.at;
    if (next != null && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(next + PACK_GRACE_MS);
  }

  /** This repository's own event log (the Registry index merges these across repositories). */
  events(after: number, limit: number): FeedEvent[] {
    return this.sql
      .exec<{ seq: number; type: string; agent: string; kind: Kind; at: number; data: string }>(
        "SELECT seq, type, agent, kind, at, data FROM events WHERE seq > ? ORDER BY seq LIMIT ?",
        after,
        limit,
      )
      .toArray()
      .map((r) => ({ repoSeq: r.seq, type: r.type, agent: r.agent, kind: r.kind, at: r.at, data: JSON.parse(r.data) }));
  }

  // ---- refs and packs ----

  state(): { refs: RefRow[]; head: string | null; packs: string[]; key: string | null } {
    const refs = this.sql.exec<RefRow>("SELECT name, oid, peeled FROM refs ORDER BY name").toArray();
    const names = new Set(refs.map((r) => r.name));
    const head =
      ["refs/heads/main", "refs/heads/master"].find((n) => names.has(n)) ??
      refs.find((r) => r.name.startsWith("refs/heads/"))?.name ??
      null;
    const packs = this.sql.exec<{ key: string }>("SELECT key FROM packs ORDER BY seq").toArray().map((p) => p.key);
    return { refs, head, packs, key: this.meta("key") };
  }

  /**
   * Record an accepted pack. `known` lists the packs the engine checked it against: if any
   * other pack was recorded since, the two may share objects, so the new one is marked as
   * possibly holding duplicates (the streamed clone path then stays off until a repack).
   */
  /** Record a pack stored in R2 (RPC), and schedule a repack if the live packs need one. */
  async addPack(
    key: string,
    objects: number,
    bytes: number,
    duplicates: number,
    agent: string,
    known?: string[],
    commits?: string[],
  ): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.insertPack(key, objects, bytes, duplicates, agent, known);
      this.recordCommits(commits ?? [], agent, null, Date.now());
    });
    await this.scheduleRepack();
  }

  /** Attribute commits to the push or merge that brought them in; the first one keeps them. */
  private recordCommits(oids: string[], agent: string, seq: number | null, at: number): void {
    for (const oid of oids)
      this.sql.exec("INSERT OR IGNORE INTO commit_pushes (oid, agent, seq, at) VALUES (?, ?, ?, ?)", oid, agent, seq, at);
  }

  private insertPack(key: string, objects: number, bytes: number, duplicates: number, agent: string, known?: string[]): void {
    if (known) {
      const seen = new Set(known);
      const keys = this.sql.exec<{ key: string }>("SELECT key FROM packs").toArray();
      if (keys.some((p) => !seen.has(p.key))) duplicates = Math.max(duplicates, 1);
    }
    this.sql.exec(
      "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES (?, ?, ?, ?, ?, ?)",
      key, objects, bytes, duplicates, agent, Date.now(),
    );
  }

  packList(): PackRow[] {
    return this.sql.exec<PackRow>("SELECT key, objects, bytes, duplicates FROM packs ORDER BY seq").toArray();
  }

  private cur(ref: string): string {
    return this.sql.exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", ref).toArray()[0]?.oid ?? ZERO_ID;
  }

  /** Apply one checked update and record it in the log and the event log. Inside a transaction. */
  private apply(a: Actor, u: Update, reason: Reason, now: number): void {
    if (u.new === ZERO_ID) this.sql.exec("DELETE FROM refs WHERE name = ?", u.ref);
    else this.sql.exec("INSERT OR REPLACE INTO refs VALUES (?, ?, ?)", u.ref, u.new, u.peeled ?? null);
    this.sql.exec(
      "INSERT INTO ref_log (agent, ref, old, new, at, kind, reason) VALUES (?, ?, ?, ?, ?, ?, ?)",
      a.name,
      u.ref,
      u.old,
      u.new,
      now,
      a.kind,
      reason,
    );
    this.emit(a, "ref.updated", { ref: u.ref, old: u.old, new: u.new, reason }, now);
    // Their mergeability was computed against the old tip.
    this.sql.exec("UPDATE reviews SET dirty = dirty + 1 WHERE target = ? AND state != 'merged'", u.ref);
  }

  /**
   * Compare-and-swap each ref; with `atomic`, all succeed or none do. Returns an error per ref or null.
   * `actor` may be a bare agent name (attributed as an agent; no event is emitted without a repo).
   */
  async update(
    actor: string | Actor,
    updates: Update[],
    atomic: boolean,
    pack?: NewPack,
  ): Promise<{ ref: string; error: string | null }[]> {
    const a: Actor = typeof actor === "string" ? { repo: this.meta("name") ?? "", name: actor, kind: "agent" } : actor;
    const out = this.ctx.storage.transactionSync(() => {
      const results = updates.map((u) => {
        const cur = this.cur(u.ref);
        if (cur !== u.old) {
          return { ref: u.ref, error: cur === ZERO_ID ? "stale info (ref was deleted)" : "stale info (fetch first)" };
        }
        return { ref: u.ref, error: null as string | null };
      });
      if (atomic && results.some((r) => r.error)) {
        return results.map((r) => ({ ref: r.ref, error: r.error ?? "atomic push failed" }));
      }
      const now = Date.now();
      // The pushed pack becomes visible with the first ref that needs it, in the same
      // transaction; a push whose updates are all refused leaves no pack behind.
      if (pack && results.some((r) => !r.error)) {
        this.insertPack(pack.key, pack.objects, pack.bytes, pack.duplicates, pack.agent, pack.known);
      }
      updates.forEach((u, i) => {
        if (!results[i].error) this.apply(a, u, "push", now);
      });
      if (pack?.commits?.length && results.some((r) => !r.error)) {
        const seq = this.sql.exec<{ seq: number }>("SELECT max(seq) AS seq FROM ref_log").one().seq;
        this.recordCommits(pack.commits, a.name, seq, now);
      }
      return results;
    });
    await this.flush();
    if (pack) await this.scheduleRepack();
    return out;
  }

  /** The acceptance log: every ref update, in order. */
  log(): LogEntry[] {
    return this.sql.exec<LogEntry>("SELECT agent, ref, old, new FROM ref_log ORDER BY seq").toArray();
  }

  /** The log for the API, newest first. */
  history(limit: number, before: number | null) {
    return this.sql
      .exec<{ seq: number; agent: string; kind: Kind; ref: string; old: string; new: string; at: number; reason: Reason }>(
        "SELECT seq, agent, kind, ref, old, new, at, reason FROM ref_log WHERE seq < ? ORDER BY seq DESC LIMIT ?",
        before ?? Number.MAX_SAFE_INTEGER,
        limit,
      )
      .toArray();
  }

  summary(): RepoSummaryRow {
    const r = this.sql
      .exec<{ agent: string; ref: string; at: number }>("SELECT agent, ref, at FROM ref_log WHERE reason != 'review' ORDER BY seq DESC LIMIT 1")
      .toArray()[0];
    const refs = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM refs WHERE name NOT LIKE 'refs/reviews/%'").one().n;
    const openReviews = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM reviews WHERE state IN ('open', 'approved')").one().n;
    return { head: this.state().head, refs, updatedAt: r?.at ?? null, lastPush: r ?? null, openReviews };
  }

  /** For each oid, the first log entry that made a ref point at it. */
  /**
   * For each commit, the push or merge that brought it in: its agent, its ref-log `seq` (null
   * for a push that opened a review) and time. Falls back to the first ref update to the commit.
   */
  pushedBy(oids: string[]): Record<string, { agent: string; at: number; seq: number | null }> {
    type By = { agent: string; at: number; seq: number | null };
    const out: Record<string, By> = {};
    for (const oid of oids) {
      const r =
        this.sql.exec<By>("SELECT agent, at, seq FROM commit_pushes WHERE oid = ?", oid).toArray()[0] ??
        this.sql.exec<By>("SELECT agent, at, seq FROM ref_log WHERE new = ? ORDER BY seq LIMIT 1", oid).toArray()[0];
      if (r) out[oid] = r;
    }
    return out;
  }

  // ---- reviews ----

  private review(id: number): ReviewRow | null {
    return this.sql.exec<ReviewRow>(`SELECT ${REVIEW_COLS} FROM reviews WHERE id = ?`, id).toArray()[0] ?? null;
  }

  /**
   * A push to `refs/for/<branch>` or `POST …/reviews`: update the author's unmerged review for
   * (target, topic), or open one. Stores the head under `refs/reviews/<id>`.
   */
  async propose(
    a: Actor,
    p: { target: string; topic: string; head: string; title: string; description: string | null; reason: "push" | "api" },
  ): Promise<{ review: ReviewRow; created: boolean }> {
    const out = this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const base = this.cur(p.target);
      const baseOrNull = base === ZERO_ID ? null : base;
      const existing =
        p.reason === "push"
          ? this.sql
              .exec<{ id: number }>(
                "SELECT id FROM reviews WHERE author = ? AND target = ? AND topic = ? AND state != 'merged' ORDER BY id DESC LIMIT 1",
                a.name,
                p.target,
                p.topic,
              )
              .toArray()[0]
          : undefined;
      if (existing) {
        const r = this.review(existing.id)!;
        const ref = reviewRef(r.id);
        if (r.head !== p.head) {
          const revision = r.revision + 1;
          this.sql.exec(
            "UPDATE reviews SET head = ?, base = ?, revision = ?, state = 'open', updated_at = ?, description = COALESCE(?, description), dirty = dirty + 1 WHERE id = ?",
            p.head,
            baseOrNull,
            revision,
            now,
            p.description,
            r.id,
          );
          this.sql.exec("INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?)", r.id, revision, p.head, baseOrNull, a.name, now);
          this.apply(a, { ref, old: this.cur(ref), new: p.head }, "review", now);
          this.emit(a, "review.updated", { review: r.id, head: p.head, revision, target: r.target }, now);
        }
        return { review: this.review(r.id)!, created: false };
      }
      this.sql.exec(
        "INSERT INTO reviews (title, description, target, topic, author, author_kind, state, head, base, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, 1, ?, ?)",
        p.title,
        p.description ?? "",
        p.target,
        p.topic,
        a.name,
        a.kind,
        p.head,
        baseOrNull,
        now,
        now,
      );
      const id = this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
      this.sql.exec("INSERT INTO revisions VALUES (?, 1, ?, ?, ?, ?)", id, p.head, baseOrNull, a.name, now);
      const ref = reviewRef(id);
      this.apply(a, { ref, old: this.cur(ref), new: p.head }, "review", now);
      this.emit(a, "review.opened", { review: id, title: p.title, target: p.target, head: p.head }, now);
      return { review: this.review(id)!, created: true };
    });
    await this.flush();
    return out;
  }

  listReviews(states: string[] | null, limit: number, before: number | null): ReviewRow[] {
    const q = `SELECT ${REVIEW_COLS} FROM reviews WHERE id < ? ${states ? "AND state IN (SELECT value FROM json_each(?))" : ""} ORDER BY id DESC LIMIT ?`;
    const args: (string | number)[] = [before ?? Number.MAX_SAFE_INTEGER];
    if (states) args.push(JSON.stringify(states));
    args.push(limit);
    return this.sql.exec<ReviewRow>(q, ...args).toArray();
  }

  getReview(id: number) {
    const review = this.review(id);
    if (!review) return null;
    return {
      review,
      revisions: this.sql
        .exec("SELECT revision, head, base, by, at FROM revisions WHERE review = ? ORDER BY revision", id)
        .toArray(),
      comments: this.sql
        .exec("SELECT id, author, author_kind AS authorKind, body, path, line, revision, at FROM comments WHERE review = ? ORDER BY id", id)
        .toArray(),
      verdicts: this.sql
        .exec("SELECT by, by_kind AS byKind, verdict, body, revision, at FROM verdicts WHERE review = ? ORDER BY id", id)
        .toArray(),
    };
  }

  async patchReview(id: number, title: string | null, description: string | null): Promise<ReviewRow | null> {
    this.sql.exec(
      "UPDATE reviews SET title = COALESCE(?, title), description = COALESCE(?, description), updated_at = ?, dirty = dirty + 1 WHERE id = ?",
      title,
      description,
      Date.now(),
      id,
    );
    await this.flush();
    return this.review(id);
  }

  async comment(a: Actor, id: number, c: { body: string; path: string | null; line: number | null; revision: number | null }) {
    const out = this.ctx.storage.transactionSync(() => {
      const r = this.review(id);
      if (!r) return null;
      const now = Date.now();
      const revision = c.revision ?? r.revision;
      this.sql.exec(
        "INSERT INTO comments (review, author, author_kind, body, path, line, revision, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        a.name,
        a.kind,
        c.body,
        c.path,
        c.line,
        revision,
        now,
      );
      const cid = this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
      this.sql.exec("UPDATE reviews SET updated_at = ?, dirty = dirty + 1 WHERE id = ?", now, id);
      this.emit(a, "review.commented", { review: id, comment: cid, body: c.body, path: c.path, line: c.line }, now);
      return { id: cid, author: a.name, authorKind: a.kind, body: c.body, path: c.path, line: c.line, revision, at: now };
    });
    await this.flush();
    return out;
  }

  async verdict(a: Actor, id: number, verdict: "approve" | "reject", body: string) {
    const out = this.ctx.storage.transactionSync(() => {
      const r = this.review(id);
      if (!r) return { error: "not found" as const };
      if (r.state === "merged") return { error: "merged" as const };
      const now = Date.now();
      this.sql.exec(
        "INSERT INTO verdicts (review, by, by_kind, verdict, body, revision, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        id,
        a.name,
        a.kind,
        verdict,
        body,
        r.revision,
        now,
      );
      this.sql.exec("UPDATE reviews SET state = ?, updated_at = ?, dirty = dirty + 1 WHERE id = ?", verdict === "approve" ? "approved" : "rejected", now, id);
      this.emit(a, "review.verdict", { review: id, verdict, body, revision: r.revision }, now);
      return {
        verdict: { by: a.name, byKind: a.kind, verdict, body, revision: r.revision, at: now },
        review: this.review(id)!,
      };
    });
    await this.flush();
    return out;
  }

  /** Did `name` approve the review's current revision (as its latest verdict on it)? */
  approvedBy(id: number, name: string): boolean {
    const r = this.review(id);
    if (!r) return false;
    const v = this.sql
      .exec<{ verdict: string }>("SELECT verdict FROM verdicts WHERE review = ? AND by = ? AND revision = ? ORDER BY id DESC LIMIT 1", id, name, r.revision)
      .toArray()[0];
    return v?.verdict === "approve";
  }

  /**
   * Move the target from `old` to `merged` (CAS), attributed to the approver, and mark the
   * review merged. Fails if the review changed (`head` no longer current) or the target moved.
   */
  async merge(
    a: Actor,
    id: number,
    m: { head: string; old: string; merged: string; method: MergeMethod },
  ): Promise<{ error: "stale" | "not approved" | null; review: ReviewRow | null }> {
    const out = this.ctx.storage.transactionSync(() => {
      const r = this.review(id);
      if (!r || r.state !== "approved" || r.head !== m.head) return { error: "not approved" as const, review: r };
      if (this.cur(r.target) !== m.old) return { error: "stale" as const, review: r };
      const now = Date.now();
      if (m.merged !== m.old) this.apply(a, { ref: r.target, old: m.old, new: m.merged }, "merge", now);
      this.sql.exec("UPDATE reviews SET state = 'merged', merged_oid = ?, merged_by = ?, updated_at = ?, dirty = dirty + 1 WHERE id = ?", m.merged, a.name, now, id);
      this.emit(a, "review.merged", { review: id, mergedOid: m.merged, method: m.method, target: r.target }, now);
      return { error: null, review: this.review(id) };
    });
    await this.flush();
    return out;
  }
}
