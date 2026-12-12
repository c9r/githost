// The record summary (docs/API.md "Record"): a program repository's status, projects, branches,
// notes, activity and "for you" lines, in one Repo DO read. Only a repository with `.githost/` on
// its default branch has one; its places come from `.githost/config` (crates/engine/src/config.rs),
// and a place without a key is left out. The engine computes it (crates/engine/
// src/record.rs) from the alarm after ref updates, coalesced: the first update arms the pass
// RECORD_DELAY_MS ahead and later ones ride along, so a burst of pushes costs one compute and the
// summary trails a push by seconds. A compute is 1 engine call + ≤1 D1 query (the authors'
// accounts), whatever the repository's size, on an alarm turn of its own (repo.ts alarm()); a read
// is DO SQL only.
//
// Authors are commit authors, never the pusher (on a mirror the pusher is the sync identity).
// An author's login is a claim read from the email, as on GitHub: display only, never access.
import { codeJson } from "../code/engine";
import type { Env } from "../env";
import { emailLogin } from "../pulls/people";
import type { AccountRef } from "../registry";
import { lookupAccounts } from "../registry-client";

/** How long after a ref update the summary is computed (later updates in the window ride along). */
export const RECORD_DELAY_MS = 1500;
/** "For you" lines kept, newest first, and shown to one viewer. */
const FOR_YOU_KEEP = 200;
const FOR_YOU_SHOWN = 20;

export type Who = { login: string | null; name: string; email: string; kind: "agent" | "human" | "unknown"; owner: string | null };
export type Commit = { sha: string; subject: string; date: string; author: Who; merge?: true };
export type Plan = { path: string; heading: string };
export type Project = {
  name: string;
  path: string;
  status_line: string | null;
  /** The first `plan:` file in the project folder, or null. */
  plan: Plan | null;
  last: Commit | null;
  authors: Who[];
  branch: { name: string; sha: string; ahead: number; behind: number; capped: boolean; last: Commit; status_line: string | null } | null;
};
export type ForYou = { path: string; branch: string; project: string | null; line: number; text: string; logins: string[]; phrase: string | null; last: Commit };
/** The places as `.githost/config` gives them (null: no key, or a config that doesn't parse). */
export type Places = { status: string | null; plan: string | null; projects: string[] };
export type RecordSummary = {
  places: Places;
  /** Why the config couldn't be read (its line), or null. */
  config_error: string | null;
  ref: string | null;
  built_from: string | null;
  computed_at: number | null;
  /** True until the first summary is computed (it is on its way): everything else is empty. */
  pending: boolean;
  status: { path: string; markdown: string; truncated: boolean; last: Commit | null } | null;
  /** The first `plan:` file at the root, or null. */
  plan: Plan | null;
  /** Null without a `projects:` key. */
  projects: Project[] | null;
  notes: { path: string; project: string | null; heading: string; last: Commit }[];
  branches: { name: string; sha: string; ahead: number; behind: number; capped: boolean; last: Commit }[];
  branches_total: number;
  branches_truncated: boolean;
  activity: (Commit & { branch: string })[];
  for_you: ForYou[];
};

// ---- the engine's answer (record.rs) ----

type RawAuthor = { name: string; email: string };
type RawCommit = { sha: string; subject: string; at: number; author: RawAuthor; merge?: boolean };
type Parsed = { keys?: Record<string, string | string[]>; builtins?: Record<string, string | string[]>; warnings?: string[]; error?: string };
type Raw = {
  /** False: no .githost/ at the tip (nothing else is set). */
  githost?: boolean;
  config?: { tree: string; parsed: Parsed; status: string[] | null; projects: string[] | null };
  built_from: string | null;
  ref: string | null;
  status: { path: string; markdown: string; truncated: boolean; last: RawCommit | null } | null;
  plan?: Plan | null;
  projects: null | (Omit<Project, "last" | "authors" | "branch"> & { last: RawCommit | null; authors: RawAuthor[]; branch: (Omit<NonNullable<Project["branch"]>, "last"> & { last: RawCommit }) | null })[];
  notes: { path: string; project: string | null; heading: string; last: RawCommit }[];
  branches: { name: string; sha: string; ahead: number; behind: number; capped: boolean; last: RawCommit }[];
  branches_total: number;
  activity: (RawCommit & { branch: string })[];
  for_you: (Omit<ForYou, "last"> & { last: RawCommit })[];
  /** Asks a scanned commit removed, which the branch's tip no longer has: their rows go. */
  for_you_gone?: { path: string; branch: string; text: string }[];
};

/** Every author email in an answer. */
function emailsOf(raw: Raw): string[] {
  const out: string[] = [];
  const c = (x: RawCommit | null | undefined) => x && out.push(x.author.email);
  c(raw.status?.last);
  for (const p of raw.projects ?? []) {
    c(p.last);
    c(p.branch?.last);
    for (const a of p.authors) out.push(a.email);
  }
  for (const n of raw.notes) c(n.last);
  for (const b of raw.branches) c(b.last);
  for (const a of raw.activity) c(a);
  for (const f of raw.for_you) c(f.last);
  return out;
}

/** The login an email claims: `<name>@agents.invalid` (an agent's commits), else a noreply or githost address (pulls/people.ts). */
export function claimedLogin(email: string, origin: string | null): string | null {
  const e = email.trim().toLowerCase();
  const agent = /^([a-z0-9](?:[a-z0-9-]{0,38}))@agents\.invalid$/.exec(e);
  if (agent) return agent[1];
  // Without the instance's public origin, a noreply address can't be told from another host's.
  if (!origin) return /^([^@+\s]+)@githost$/.exec(e)?.[1] ?? null;
  return emailLogin(e, origin)?.login ?? null;
}

/** Authors → accounts in one D1 query (none when no email claims a login). */
async function people(env: Env, emails: string[]): Promise<(a: RawAuthor) => Who> {
  const origin = env.PUBLIC_ORIGIN?.replace(/\/+$/, "") || null;
  const claims = new Map<string, string>();
  for (const e of emails) {
    const k = e.trim().toLowerCase();
    if (claims.has(k)) continue;
    const l = claimedLogin(k, origin);
    if (l) claims.set(k, l);
  }
  const logins = [...new Set(claims.values())].slice(0, 1000);
  const accounts = new Map<string, AccountRef>();
  if (logins.length) for (const a of await lookupAccounts(env, logins)) accounts.set(a.login.toLowerCase(), a);
  return (a) => {
    const l = claims.get(a.email.trim().toLowerCase());
    const acct = l ? accounts.get(l) : undefined;
    if (!acct || acct.type === "Organization") return { login: null, name: a.name, email: a.email, kind: "unknown", owner: null };
    return { login: acct.login, name: a.name, email: a.email, kind: acct.type === "Bot" ? "agent" : "human", owner: acct.type === "Bot" ? acct.owner : null };
  };
}

/** A key's value as a list (config.rs `list`). */
function listOf(p: Parsed, key: string): string[] | null {
  const v = p.error ? undefined : p.keys?.[key];
  return v === undefined ? null : typeof v === "string" ? [v] : v;
}

function shape(raw: Raw, who: (a: RawAuthor) => Who): Omit<RecordSummary, "computed_at" | "pending" | "for_you"> & { for_you: ForYou[] } {
  const parsed = raw.config?.parsed ?? {};
  const commit = (c: RawCommit): Commit => ({ sha: c.sha, subject: c.subject, date: new Date(c.at).toISOString(), author: who(c.author), ...(c.merge ? { merge: true as const } : {}) });
  const maybe = (c: RawCommit | null) => (c ? commit(c) : null);
  return {
    places: { status: listOf(parsed, "status")?.[0] ?? null, plan: listOf(parsed, "plan")?.[0] ?? null, projects: listOf(parsed, "projects") ?? [] },
    config_error: parsed.error ?? null,
    ref: raw.ref,
    built_from: raw.built_from,
    status: raw.status && { ...raw.status, last: maybe(raw.status.last) },
    plan: raw.plan ?? null,
    projects: raw.projects && raw.projects.map((p) => ({ ...p, last: maybe(p.last), authors: p.authors.map(who), branch: p.branch && { ...p.branch, last: commit(p.branch.last) } })),
    notes: raw.notes.map((n) => ({ ...n, last: commit(n.last) })),
    branches: raw.branches.map((b) => ({ ...b, last: commit(b.last) })),
    branches_total: raw.branches_total,
    branches_truncated: raw.branches_total > raw.branches.length,
    activity: raw.activity.map((a) => ({ ...commit(a), branch: a.branch })),
    for_you: raw.for_you.map((f) => ({ ...f, last: commit(f.last) })),
  };
}

// ---- storage (migrations/record/0001-summary.sql) ----

type Tips = [string, string][];

/** The ref generation: bumped by every ref update (repo.ts apply), compared after a compute. */
export function recordGen(sql: SqlStorage): number {
  return Number(sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'record_gen'").toArray()[0]?.v ?? 0);
}
export function bumpRecordGen(sql: SqlStorage): void {
  sql.exec("INSERT INTO meta (k, v) VALUES ('record_gen', '1') ON CONFLICT (k) DO UPDATE SET v = CAST(v AS INTEGER) + 1");
}
/** True when the stored summary is older than the refs (or there is none). */
export function recordStale(sql: SqlStorage): boolean {
  const row = sql.exec<{ gen: number }>("SELECT gen FROM record_summary WHERE id = 1").toArray()[0];
  return !row || row.gen !== recordGen(sql);
}

/**
 * One compute: the engine's answer for these refs, authors resolved, stored with `gen`. Returns
 * whether the refs moved meanwhile (the caller comes back). Subrequests: engine 1, D1 ≤ 1.
 */
export async function computeRecord(
  env: Env,
  sql: SqlStorage,
  transaction: <T>(fn: () => T) => T,
  st: { key: string; packs: string[]; head: string | null; refs: { name: string; oid: string }[] },
): Promise<boolean> {
  const gen = recordGen(sql);
  const tips: Tips = st.refs.filter((r) => r.name.startsWith("refs/heads/")).map((r) => [r.name, r.oid]);
  const prevRow = sql.exec<{ tips: string }>("SELECT tips FROM record_summary WHERE id = 1").toArray()[0];
  const prev: Tips = prevRow ? (JSON.parse(prevRow.tips) as Tips) : [];
  const raw = tips.length ? await codeJson<Raw>(env, st.key, "record", st.packs, { head: st.head, tips, prev }) : ({ githost: false } as Raw);
  if (!raw.githost) {
    // No .githost/ (or no branches): no record. Kept as a row, so the next compute is after the next ref update.
    sql.exec("INSERT OR REPLACE INTO record_summary (id, githost, body, tips, gen, computed_at) VALUES (1, 0, '{}', '[]', ?, ?)", gen, Date.now());
    return recordGen(sql) !== gen;
  }
  const who = await people(env, emailsOf(raw));
  const { for_you, ...body } = shape(raw, who);
  const now = Date.now();
  transaction(() => {
    sql.exec(
      "INSERT OR REPLACE INTO record_summary (id, githost, config_tree, config, body, tips, gen, computed_at) VALUES (1, 1, ?, ?, ?, ?, ?, ?)",
      raw.config?.tree ?? null,
      JSON.stringify(raw.config?.parsed ?? {}),
      JSON.stringify(body),
      JSON.stringify(tips),
      gen,
      now,
    );
    // Oldest first, so the newest line gets the highest seq.
    for (const f of [...for_you].reverse())
      sql.exec(
        "INSERT OR IGNORE INTO record_for_you (sha, path, line, branch, text, logins, phrase, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        f.last.sha,
        f.path,
        f.line,
        f.branch,
        f.text,
        ` ${f.logins.join(" ")} `,
        f.phrase,
        JSON.stringify(f),
      );
    // Settled asks: the line was removed on its branch. Removed on the default branch, it goes
    // wherever it was found (an ask written on project/x and merged is answered on main).
    const head = st.head?.replace(/^refs\/heads\//, "") ?? null;
    for (const g of raw.for_you_gone ?? [])
      if (g.branch === head) sql.exec("DELETE FROM record_for_you WHERE path = ? AND text = ?", g.path, g.text);
      else sql.exec("DELETE FROM record_for_you WHERE path = ? AND branch = ? AND text = ?", g.path, g.branch, g.text);
    sql.exec("DELETE FROM record_for_you WHERE seq <= (SELECT seq FROM record_for_you ORDER BY seq DESC LIMIT 1 OFFSET ?)", FOR_YOU_KEEP);
  });
  return recordGen(sql) !== gen;
}

/** Whether the repository has a record (its last compute found .githost/): GET /api/repos/:repo's `record`. */
export function hasRecord(sql: SqlStorage): boolean {
  return !!sql.exec<{ githost: number }>("SELECT githost FROM record_summary WHERE id = 1").toArray()[0]?.githost;
}

/**
 * The stored summary for a viewer (null: the repository has no .githost/, so no record): its for_you lines are those naming `login`, and the owner
 * phrases for the repository's administrators (`owner`), newest first, ≤ FOR_YOU_SHOWN.
 */
export function readRecord(sql: SqlStorage, viewer: { login: string | null; owner: boolean }): RecordSummary | null {
  const row = sql.exec<{ githost: number; body: string; computed_at: number }>("SELECT githost, body, computed_at FROM record_summary WHERE id = 1").toArray()[0];
  if (row && !row.githost) return null;
  const who = viewer.login ? ` ${viewer.login.toLowerCase()} ` : null;
  const lines =
    who || viewer.owner
      ? sql
          .exec<{ body: string }>(
            `SELECT body FROM record_for_you WHERE ${[who ? "instr(logins, ?) > 0" : null, viewer.owner ? "phrase IS NOT NULL" : null].filter(Boolean).join(" OR ")} ORDER BY seq DESC LIMIT ?`,
            ...(who ? [who] : []),
            FOR_YOU_SHOWN,
          )
          .toArray()
          .map((r) => JSON.parse(r.body) as ForYou)
      : [];
  if (!row)
    return { places: { status: null, plan: null, projects: [] }, config_error: null, ref: null, built_from: null, computed_at: null, pending: true, status: null, plan: null, projects: null, notes: [], branches: [], branches_total: 0, branches_truncated: false, activity: [], for_you: lines };
  return { ...(JSON.parse(row.body) as Omit<RecordSummary, "computed_at" | "pending" | "for_you">), computed_at: row.computed_at, pending: false, for_you: lines };
}
