// Provenance in the Repo DO (program projects/platform/notebooks/provenance.md, D1–D7): who
// pushed each commit (the authenticated principal, by id), for whom (its owner, by id), and the
// sessions stored for it (push option, API, or copied by a server rewrite). Trailer sessions are
// not stored: the engine reads them from the commit at read time.
//
// Everything here runs inside the Repo DO call the route already makes: no subrequests.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Actor } from "../repo";
import { githostSessionUrl } from "./session";

export type Via = "trailer" | "push" | "api" | "rebase" | "squash";

/**
 * The session an actor's write records. A push option is already a URL; an agent acting with a
 * session token (gha_) carries its githost session's bare id, which becomes that session's run
 * page, `<origin>/agents/<agent>/sessions/<id>`, as git.ts makes it for a push. Without an origin
 * to build it on, nothing is recorded rather than a bare id that links nowhere.
 */
export function actorSession(
  a: Actor,
  origin: string | undefined,
): string | null {
  const s = a.session ?? null;
  if (s === null || s.includes("://")) return s;
  return origin === undefined ? null : githostSessionUrl(origin, a.name, s);
}

/** One commit's stored provenance (commit_pushes, else the first ref update to it). */
export type ProvRow = {
  agent: string;
  agent_id: number | null;
  kind: string;
  owner: string | null;
  owner_id: number | null;
  session: string | null;
  session_via: Via | null;
  origin: string | null;
  at: number;
  seq: number | null;
  /** V2: the agent's chain as stored (JSON [{id, login, type}]), or null. */
  chain: string | null;
  /** The ref that carried it in (refs/heads/main), where it's certain (pushedRef); else null. */
  ref: string | null;
};

/** Refs one push writes at most (the engine answers ≤ 21 refs a push): its ref_log rows' span. */
const PUSH_ROWS = 21;

/**
 * The ref that carried a commit in, read from what's stored, never guessed (commit-push-ref, with no
 * migration on main). `seq`: its commit_pushes row's, the last ref_log row of the push that
 * recorded it; a push writes all its rows at one time, by one agent, so when no other row of that
 * push is among the PUSH_ROWS before it, the push moved one ref, which carried all its commits.
 * Else the pull request it landed as (reviews.merged_oid, indexed): a merge's, a squash's or a
 * rebase's tip commit, on the pull's target. Else null. Two indexed reads at most.
 */
export function pushedRef(
  sql: SqlStorage,
  oid: string,
  seq: number | null,
): string | null {
  if (seq !== null) {
    const row = sql
      .exec<{ ref: string; at: number; agent: string }>(
        "SELECT ref, at, agent FROM ref_log WHERE seq = ?",
        seq,
      )
      .toArray()[0];
    if (row !== undefined) {
      const rows = sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM ref_log WHERE seq > ? AND seq <= ? AND at = ? AND agent = ?",
          seq - PUSH_ROWS,
          seq,
          row.at,
          row.agent,
        )
        .one().n;
      if (rows === 1 && row.ref.startsWith("refs/")) return row.ref;
    }
  }
  const landed = sql
    .exec<{ target: string }>(
      "SELECT target FROM reviews WHERE merged_oid = ? LIMIT 1",
      oid,
    )
    .toArray()[0];
  return landed?.target ?? null;
}

/** What a push carries for provenance (git.ts): its `-o session=`, and its trailer sessions. */
export type PushProvenance = {
  session: string | null;
  trailers: string[];
  truncated: boolean;
};

/** Most rows one provenance() read returns (the blame join: one per distinct commit shown). */
export const MAX_JOIN = 2000;
/** Most commits one attach names. */
export const MAX_ATTACH = 100;
/** Most sessions kept per pull request; past it, `truncated`. */
export const MAX_PULL_SESSIONS = 20;
/** Most agents a pull's summary lists. */
export const MAX_PULL_AGENTS = 20;

export const PROVENANCE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS pull_sessions (
    pull INTEGER NOT NULL,
    url TEXT NOT NULL,
    agent TEXT NOT NULL,
    agent_id INTEGER,
    owner TEXT,
    owner_id INTEGER,
    via TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (pull, url)
  );
`;

// Frozen: version 1 of the Repo DO's "provenance" migrations (repo/schema.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
/** Additive columns, null by default: rows from before provenance read as unknown. */
export function migrateProvenance(sql: SqlStorage): void {
  sql.exec(PROVENANCE_SCHEMA);
  // A pull's agent list reads its head branch's updates in order (pullProvenance).
  sql.exec("CREATE INDEX IF NOT EXISTS ref_log_ref ON ref_log(ref, seq)");
  for (const stmt of [
    "ALTER TABLE ref_log ADD COLUMN agent_id INTEGER",
    "ALTER TABLE ref_log ADD COLUMN owner TEXT",
    "ALTER TABLE ref_log ADD COLUMN owner_id INTEGER",
    "ALTER TABLE ref_log ADD COLUMN session TEXT",
    "ALTER TABLE commit_pushes ADD COLUMN agent_id INTEGER",
    "ALTER TABLE commit_pushes ADD COLUMN kind TEXT",
    "ALTER TABLE commit_pushes ADD COLUMN owner TEXT",
    "ALTER TABLE commit_pushes ADD COLUMN owner_id INTEGER",
    "ALTER TABLE commit_pushes ADD COLUMN session TEXT",
    "ALTER TABLE commit_pushes ADD COLUMN session_via TEXT",
    "ALTER TABLE commit_pushes ADD COLUMN origin TEXT",
    "ALTER TABLE reviews ADD COLUMN sessions_truncated INTEGER NOT NULL DEFAULT 0",
  ]) {
    try {
      sql.exec(stmt);
    } catch {
      // already there
    }
  }
}

/** A stored chain column back to links; [] when absent or unreadable. */
export function parseChain(
  s: string | null,
): { id: number; login: string; type: string }[] {
  if (s === null || s === "") return [];
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.filter(isLink) : [];
  } catch {
    return [];
  }
}

const isLink = (l: unknown): l is { id: number; login: string; type: string } =>
  typeof l === "object" &&
  l !== null &&
  "id" in l &&
  typeof l.id === "number" &&
  "login" in l &&
  typeof l.login === "string" &&
  "type" in l &&
  typeof l.type === "string";

/** An agent's chain as the API shows it: [{login, id, type}], creator first. */
export const chainJson = (
  c: { id: number; login: string; type: string }[] | undefined,
) => (c ?? []).map((l) => ({ login: l.login, id: l.id, type: l.type }));

/** A Bot's owner, from the actor (authorize's account): login and id, or nulls. */
const ownerOf = (a: Actor) => ({
  owner: a.owner ?? null,
  owner_id:
    a.owner !== undefined && a.owner !== null ? (a.ownerId ?? null) : null,
  chain:
    a.chain !== undefined && a.chain.length > 0
      ? JSON.stringify(a.chain)
      : null,
});

/**
 * Attribute commits to the push or merge that brought them in: the first one keeps them
 * (pushed_by), and a session is write-once (set by the first push that carried one).
 * A pack may carry commits githost already has (pushed earlier, then unreachable), so a push's
 * session lands only on rows this push inserts, or on rows its own pusher (same account id)
 * recorded: another writer can't attach "why" to someone else's commit (D7's identity rule).
 */
export function recordCommits(
  sql: SqlStorage,
  oids: string[],
  a: Actor,
  seq: number | null,
  at: number,
  session: string | null = null,
  via: Via = "push",
): void {
  const o = ownerOf(a);
  for (const oid of oids) {
    const had = sql
      .exec<{ agent_id: number | null; session: string | null }>(
        "SELECT agent_id, session FROM commit_pushes WHERE oid = ?",
        oid,
      )
      .toArray()[0];
    if (had === undefined) {
      sql.exec(
        "INSERT INTO commit_pushes (oid, agent, seq, at, agent_id, kind, owner, owner_id, session, session_via, chain) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        oid,
        a.name,
        seq,
        at,
        a.id ?? null,
        a.kind,
        o.owner,
        o.owner_id,
        session,
        session !== null ? via : null,
        o.chain,
      );
    } else if (
      session !== null &&
      had.session === null &&
      had.agent_id !== null &&
      had.agent_id === (a.id ?? null)
    ) {
      sql.exec(
        "UPDATE commit_pushes SET session = ?, session_via = ? WHERE oid = ? AND session IS NULL",
        session,
        via,
        oid,
      );
    }
  }
}

/**
 * A server rewrite (rebase merge): each new commit carries its original's stored session, with
 * `origin` the original's oid; the merger is its pusher. Bounded by the engine's REBASE_LIMIT.
 */
export function recordRewrites(
  sql: SqlStorage,
  pairs: [string, string][],
  a: Actor,
  seq: number | null,
  at: number,
): void {
  const o = ownerOf(a);
  for (const [old, neu] of pairs) {
    const src = sql
      .exec<{ session: string | null }>(
        "SELECT session FROM commit_pushes WHERE oid = ?",
        old,
      )
      .toArray()[0];
    const session = src?.session ?? null;
    sql.exec(
      "INSERT OR IGNORE INTO commit_pushes (oid, agent, seq, at, agent_id, kind, owner, owner_id, session, session_via, origin, chain) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      neu,
      a.name,
      seq,
      at,
      a.id ?? null,
      a.kind,
      o.owner,
      o.owner_id,
      session,
      session !== null ? "rebase" : null,
      old,
      o.chain,
    );
  }
}

/** The columns ref_log rows gain: who (by id), for whom, the push's session option, and the agent's chain (V2). */
export function refLogProvenance(
  a: Actor,
  origin: string | undefined,
): [number | null, string | null, number | null, string | null, string | null] {
  const o = ownerOf(a);
  return [a.id ?? null, o.owner, o.owner_id, actorSession(a, origin), o.chain];
}

/** A squash commit made by a merge: its trailer sessions show `via: "squash"`. */
export function markSquash(sql: SqlStorage, oid: string): void {
  sql.exec(
    "UPDATE commit_pushes SET session_via = 'squash' WHERE oid = ? AND session IS NULL",
    oid,
  );
}

/** The push event's (and webhook's) `provenance`: from the principal and the push being applied. */
export function pushEventProvenance(
  a: Actor,
  p: PushProvenance | null,
  origin: string | undefined,
) {
  const o = ownerOf(a);
  return {
    pushed_by: {
      login: a.name,
      id: a.id ?? null,
      type: a.kind === "agent" ? "Bot" : "User",
      kind: a.kind,
    },
    on_behalf_of: o.owner !== null ? { login: o.owner, id: o.owner_id } : null,
    // V2: from its creator up to a person ([] for a person or a root agent).
    chain: chainJson(a.chain),
    session: actorSession(a, origin),
    sessions: p?.trailers ?? [],
    sessions_truncated: p?.truncated === true,
  };
}

/** Stored provenance per oid (at most MAX_JOIN oids read; the caller says the rest were cut). */
export function provenanceRows(
  sql: SqlStorage,
  oids: string[],
): Record<string, ProvRow> {
  const out: Record<string, ProvRow> = {};
  for (const oid of oids.slice(0, MAX_JOIN)) {
    const stored = sql
      .exec<Omit<ProvRow, "ref">>(
        "SELECT agent, agent_id, coalesce(kind, 'agent') AS kind, owner, owner_id, session, session_via, origin, at, seq, chain FROM commit_pushes WHERE oid = ?",
        oid,
      )
      .toArray()[0];
    if (stored !== undefined) {
      out[oid] = { ...stored, ref: pushedRef(sql, oid, stored.seq) };
      continue;
    }
    // No row: the first ref update to it, whose ref pointed at it.
    const r = sql
      .exec<ProvRow>(
        "SELECT agent, agent_id, kind, owner, owner_id, session, CASE WHEN session IS NULL THEN NULL ELSE 'push' END AS session_via, NULL AS origin, at, seq, chain, ref FROM ref_log WHERE new = ? ORDER BY seq LIMIT 1",
        oid,
      )
      .toArray()[0];
    if (r !== undefined) out[oid] = r;
  }
  return out;
}

/**
 * A push to a branch that open pull requests follow: their summary keeps the push's sessions
 * (option and trailers), at most MAX_PULL_SESSIONS each (then `truncated`).
 */
export function recordPullSessions(
  sql: SqlStorage,
  ref: string,
  a: Actor,
  p: PushProvenance,
  at: number,
): void {
  const urls: [string, Via][] = [
    ...(p.session !== null ? [[p.session, "push"] as [string, Via]] : []),
    ...p.trailers.map((u) => [u, "trailer"] as [string, Via]),
  ];
  if (urls.length === 0 && !p.truncated) return;
  if (!ref.startsWith("refs/heads/")) return;
  const pulls = sql
    .exec<{ id: number }>(
      // Every one: a head has one open pull per base, and each takes a few local rows.
      "SELECT r.id FROM reviews r JOIN issues i ON i.number = r.id WHERE r.head_ref = ? AND r.head_repo IS NULL AND i.state = 'open'",
      ref,
    )
    .toArray();
  for (const { id } of pulls)
    addPullSessions(sql, id, urls, a, at, p.truncated);
}

export function addPullSessions(
  sql: SqlStorage,
  pull: number,
  urls: [string, Via][],
  a: Actor,
  at: number,
  truncated = false,
): void {
  const o = ownerOf(a);
  let over = truncated;
  for (const [url, via] of urls) {
    if (
      sql
        .exec(
          "SELECT 1 FROM pull_sessions WHERE pull = ? AND url = ?",
          pull,
          url,
        )
        .toArray().length > 0
    )
      continue;
    const n = sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM pull_sessions WHERE pull = ?",
        pull,
      )
      .one().n;
    if (n >= MAX_PULL_SESSIONS) {
      over = true;
      break;
    }
    sql.exec(
      "INSERT INTO pull_sessions (pull, url, agent, agent_id, owner, owner_id, via, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      pull,
      url,
      a.name,
      a.id ?? null,
      o.owner,
      o.owner_id,
      via,
      at,
    );
  }
  if (over)
    sql.exec("UPDATE reviews SET sessions_truncated = 1 WHERE id = ?", pull);
}

/** The pull's stored sessions (for the squash's trailers): at most MAX_PULL_SESSIONS. */
export function pullSessionUrls(sql: SqlStorage, pull: number): string[] {
  return sql
    .exec<{ url: string }>(
      "SELECT url FROM pull_sessions WHERE pull = ? ORDER BY at, url LIMIT ?",
      pull,
      MAX_PULL_SESSIONS,
    )
    .toArray()
    .map((r) => r.url);
}

/** Most ref_log rows a pull's agent list reads. */
export const PULL_AGENTS_SCAN = 200;
const AGENTS = (inner: string) =>
  `SELECT agent, max(agent_id) AS agent_id, max(owner) AS owner, max(owner_id) AS owner_id FROM (${inner}) GROUP BY agent ORDER BY min(seq) LIMIT ?`;
const LIVE = "new != '0000000000000000000000000000000000000000'";
/** (ref, from seq, limit): through the ref_log(ref, seq) index, ≤ PULL_AGENTS_SCAN rows. */
export const PULL_AGENTS_FROM = AGENTS(
  `SELECT agent, agent_id, owner, owner_id, seq FROM ref_log WHERE ref = ? AND seq >= ? AND ${LIVE} ORDER BY seq LIMIT ${PULL_AGENTS_SCAN}`,
);
/** (ref, limit): the branch's latest pushes. */
export const PULL_AGENTS_LATEST = AGENTS(
  `SELECT agent, agent_id, owner, owner_id, seq FROM ref_log WHERE ref = ? AND ${LIVE} ORDER BY seq DESC LIMIT ${PULL_AGENTS_SCAN}`,
);

export type PullProvenance = {
  sessions: {
    url: string;
    via: Via;
    pushed_by: { login: string; id: number | null };
  }[];
  agents: {
    login: string;
    id: number | null;
    on_behalf_of: { login: string; id: number | null } | null;
  }[];
  truncated: boolean;
  /**
   * More agents pushed it than `agents` lists: past MAX_PULL_AGENTS, or before the
   * PULL_AGENTS_SCAN pushes read.
   */
  agents_truncated: boolean;
};

/** A pull's summary: its sessions and the agents that pushed its head branch (since it opened). */
export function pullProvenance(
  sql: SqlStorage,
  pull: {
    id: number;
    headRef: string | null;
    author: string;
    createdAt: number;
  },
): PullProvenance {
  const sessions = sql
    .exec<{ url: string; via: Via; agent: string; agent_id: number | null }>(
      "SELECT url, via, agent, agent_id FROM pull_sessions WHERE pull = ? ORDER BY at, url LIMIT ?",
      pull.id,
      MAX_PULL_SESSIONS,
    )
    .toArray()
    .map((r) => ({
      url: r.url,
      via: r.via,
      pushed_by: { login: r.agent, id: r.agent_id },
    }));
  type A = {
    agent: string;
    agent_id: number | null;
    owner: string | null;
    owner_id: number | null;
  };
  // The agents that pushed its head branch from the push that made its first head on (that
  // update's seq, found by `new`); a pull whose first head no update made (an older row): its
  // branch's latest pushes. Either way at most PULL_AGENTS_SCAN rows, through ref_log(ref, seq).
  const from =
    pull.headRef !== null
      ? (sql
          .exec<{ seq: number | null }>(
            "SELECT min(seq) AS seq FROM ref_log WHERE new = (SELECT head FROM revisions WHERE review = ? ORDER BY revision LIMIT 1) AND ref = ?",
            pull.id,
            pull.headRef,
          )
          .toArray()[0]?.seq ?? null)
      : null;
  const rows =
    pull.headRef !== null
      ? sql
          .exec<A>(
            from === null ? PULL_AGENTS_LATEST : PULL_AGENTS_FROM,
            pull.headRef,
            ...(from === null ? [] : [from]),
            MAX_PULL_AGENTS + 1,
          )
          .toArray()
      : [];
  // The scan stopped at PULL_AGENTS_SCAN pushes with more behind it.
  const scanFull =
    pull.headRef !== null &&
    sql
      .exec(
        from === null
          ? `SELECT 1 FROM ref_log WHERE ref = ? AND ${LIVE} LIMIT 1 OFFSET ${PULL_AGENTS_SCAN}`
          : `SELECT 1 FROM ref_log WHERE ref = ? AND seq >= ? AND ${LIVE} LIMIT 1 OFFSET ${PULL_AGENTS_SCAN}`,
        pull.headRef,
        ...(from === null ? [] : [from]),
      )
      .toArray().length > 0;
  const truncated =
    (sql
      .exec<{ t: number }>(
        "SELECT sessions_truncated AS t FROM reviews WHERE id = ?",
        pull.id,
      )
      .toArray()[0]?.t ?? 0) > 0;
  return {
    sessions,
    agents: rows.slice(0, MAX_PULL_AGENTS).map((r) => ({
      login: r.agent,
      id: r.agent_id,
      on_behalf_of:
        r.owner !== null ? { login: r.owner, id: r.owner_id } : null,
    })),
    truncated,
    agents_truncated: rows.length > MAX_PULL_AGENTS || scanFull,
  };
}

export type AttachResult =
  | { ok: true; commits: string[] }
  | { ok: false; status: 403 | 422; message: string; commits: string[] };

/**
 * Attach a session to commits by API (D7): all or nothing. For every oid the caller must be its
 * recorded pusher, that pusher's owner (by id), or a repo admin; its session must still be null.
 */
export function attachSessions(
  sql: SqlStorage,
  who: { id: number | null; admin: boolean },
  oids: string[],
  session: string,
): AttachResult {
  const rows = provenanceRows(sql, oids);
  const known: [string, ProvRow][] = [];
  const unknown: string[] = [];
  for (const o of oids) {
    const r = rows[o];
    if (r !== undefined) known.push([o, r]);
    else unknown.push(o);
  }
  if (unknown.length > 0)
    return {
      ok: false,
      status: 422,
      message: "no recorded push for these commits",
      commits: unknown,
    };
  const mine = (r: ProvRow) =>
    who.admin ||
    (who.id !== null && (r.agent_id === who.id || r.owner_id === who.id));
  const forbidden = known.filter(([, r]) => !mine(r)).map(([o]) => o);
  if (forbidden.length > 0)
    return {
      ok: false,
      status: 403,
      message:
        "only the commit's pusher, its owner or a repository admin may attach a session",
      commits: forbidden,
    };
  const taken = known.filter(([, r]) => r.session !== null).map(([o]) => o);
  if (taken.length > 0)
    return {
      ok: false,
      status: 422,
      message: "these commits already have a session (sessions are write-once)",
      commits: taken,
    };
  for (const [oid, r] of known) {
    // A commit known only from the ref log gets its own row, as its first push recorded it.
    sql.exec(
      "INSERT OR IGNORE INTO commit_pushes (oid, agent, seq, at, agent_id, kind, owner, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      oid,
      r.agent,
      r.seq,
      r.at,
      r.agent_id,
      r.kind,
      r.owner,
      r.owner_id,
    );
    sql.exec(
      "UPDATE commit_pushes SET session = ?, session_via = 'api' WHERE oid = ? AND session IS NULL",
      session,
      oid,
    );
  }
  return { ok: true, commits: oids };
}
