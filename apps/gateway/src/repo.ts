import { DurableObject } from "cloudflare:workers";
import { type Env, feedStub } from "./env";
import type { Kind } from "./registry";
import { ZERO_ID } from "./wire";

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
export type NewPack = { key: string; objects: number; bytes: number; duplicates: number; agent: string; known: string[] };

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

export const reviewRef = (id: number) => `refs/reviews/${id}`;

/**
 * One per repository (idFromName(repo)): refs, the attributed ref log, accepted packs, reviews,
 * and the repository's append-only event log.
 * Ref updates are compare-and-swap inside one synchronous transaction, so concurrent pushes
 * serialize here and a stale `old` is refused rather than overwritten.
 * Events are written in the same transaction as the change they describe, then forwarded to
 * the Feed (an outbox: `feed_sent` tracks what the Feed has; an alarm retries).
 */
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
    ]) {
      try {
        this.sql.exec(stmt);
      } catch {
        // already there
      }
    }
    this.sql.exec("CREATE INDEX IF NOT EXISTS ref_log_new ON ref_log(new)");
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

  /** Forward unsent events to the Feed. Idempotent; retried by alarm on failure. */
  private async flush(): Promise<void> {
    const repo = this.meta("name");
    if (!repo) return;
    const sent = Number(this.meta("feed_sent") ?? 0);
    const rows = this.sql
      .exec<{ seq: number; type: string; agent: string; kind: Kind; at: number; data: string }>(
        "SELECT seq, type, agent, kind, at, data FROM events WHERE seq > ? ORDER BY seq LIMIT 500",
        sent,
      )
      .toArray();
    if (!rows.length) return;
    try {
      await feedStub(this.env).append(
        repo,
        rows.map((r) => ({ repoSeq: r.seq, type: r.type, agent: r.agent, kind: r.kind, at: r.at, data: JSON.parse(r.data) })),
      );
      const last = rows[rows.length - 1].seq;
      if (last > Number(this.meta("feed_sent") ?? 0)) this.setMeta("feed_sent", String(last));
      if (rows.length === 500) await this.flush();
    } catch (e) {
      console.error(`feed append failed: ${(e as Error).message}`);
      await this.ctx.storage.setAlarm(Date.now() + 2000);
    }
  }

  async alarm(): Promise<void> {
    await this.flush();
  }

  /** This repository's own event log (the Feed merges these across repositories). */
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

  state(): { refs: RefRow[]; head: string | null; packs: string[] } {
    const refs = this.sql.exec<RefRow>("SELECT name, oid, peeled FROM refs ORDER BY name").toArray();
    const names = new Set(refs.map((r) => r.name));
    const head =
      ["refs/heads/main", "refs/heads/master"].find((n) => names.has(n)) ??
      refs.find((r) => r.name.startsWith("refs/heads/"))?.name ??
      null;
    const packs = this.sql.exec<{ key: string }>("SELECT key FROM packs ORDER BY seq").toArray().map((p) => p.key);
    return { refs, head, packs };
  }

  /**
   * Record an accepted pack. `known` lists the packs the engine checked it against: if any
   * other pack was recorded since, the two may share objects, so the new one is marked as
   * possibly holding duplicates (the streamed clone path then stays off until a repack).
   */
  addPack(key: string, objects: number, bytes: number, duplicates: number, agent: string, known?: string[]): void {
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
        this.addPack(pack.key, pack.objects, pack.bytes, pack.duplicates, pack.agent, pack.known);
      }
      updates.forEach((u, i) => {
        if (!results[i].error) this.apply(a, u, "push", now);
      });
      return results;
    });
    await this.flush();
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

  summary(): { updatedAt: number | null; lastPush: { agent: string; ref: string; at: number } | null } {
    const r = this.sql
      .exec<{ agent: string; ref: string; at: number }>("SELECT agent, ref, at FROM ref_log WHERE reason != 'review' ORDER BY seq DESC LIMIT 1")
      .toArray()[0];
    return { updatedAt: r?.at ?? null, lastPush: r ?? null };
  }

  /** For each oid, the first log entry that made a ref point at it. */
  pushedBy(oids: string[]): Record<string, { agent: string; at: number }> {
    const out: Record<string, { agent: string; at: number }> = {};
    for (const oid of oids) {
      const r = this.sql.exec<{ agent: string; at: number }>("SELECT agent, at FROM ref_log WHERE new = ? ORDER BY seq LIMIT 1", oid).toArray()[0];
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
            "UPDATE reviews SET head = ?, base = ?, revision = ?, state = 'open', updated_at = ?, description = COALESCE(?, description) WHERE id = ?",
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

  patchReview(id: number, title: string | null, description: string | null): ReviewRow | null {
    this.sql.exec(
      "UPDATE reviews SET title = COALESCE(?, title), description = COALESCE(?, description), updated_at = ? WHERE id = ?",
      title,
      description,
      Date.now(),
      id,
    );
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
      this.sql.exec("UPDATE reviews SET updated_at = ? WHERE id = ?", now, id);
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
      this.sql.exec("UPDATE reviews SET state = ?, updated_at = ? WHERE id = ?", verdict === "approve" ? "approved" : "rejected", now, id);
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
    m: { head: string; old: string; merged: string; method: "fast-forward" | "merge" | "up-to-date" },
  ): Promise<{ error: "stale" | "not approved" | null; review: ReviewRow | null }> {
    const out = this.ctx.storage.transactionSync(() => {
      const r = this.review(id);
      if (!r || r.state !== "approved" || r.head !== m.head) return { error: "not approved" as const, review: r };
      if (this.cur(r.target) !== m.old) return { error: "stale" as const, review: r };
      const now = Date.now();
      if (m.merged !== m.old) this.apply(a, { ref: r.target, old: m.old, new: m.merged }, "merge", now);
      this.sql.exec("UPDATE reviews SET state = 'merged', merged_oid = ?, merged_by = ?, updated_at = ? WHERE id = ?", m.merged, a.name, now, id);
      this.emit(a, "review.merged", { review: id, mergedOid: m.merged, method: m.method, target: r.target }, now);
      return { error: null, review: this.review(id) };
    });
    await this.flush();
    return out;
  }
}
