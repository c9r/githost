// The default-checks aspect's ops: whether the default branch passes (Home's answer), kept in the
// transaction of whatever changes it, and sent to the owner's Tenant only when it changes.
//
// - The newest commit the branch has pointed at whose checks have all finished decides. A push still
//   running its checks leaves the last answer standing, with `newer` beside it. A commit inside a push
//   of several doesn't decide, and neither does one whose only failures were cancelled: a run stopped
//   because a newer push replaced it says nothing about the code.
// - A commit passes when none of its checks failed and at least one succeeded. Skipped and neutral ones
//   alone (every job filtered out, githost's own `overlaps`) say nothing of the code, so they don't decide.
// - `since`, the commit and the check are what turned it, and stand while the branch stays as it is. A
//   later failing commit keeps them while that check still fails, and takes its own otherwise, so the
//   check named is always one that fails.
// - Who's on it: while it fails, each issue, pull request and comment written here is read for a commit
//   that failed since the branch turned, or a run on one. GitHub's `referenced` event is the other
//   direction (a commit naming an issue), so nothing else records this. What was written before the
//   branch turned isn't found.
//
// Every function runs inside its caller's transaction and reads only this repository's rows.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import type * as DefaultChecks from "./default-checks.ts";
import * as DefaultChecksSql from "./default-checks-sql.ts";

type Context = Pick<Repo.Context, "sql" | "entity">;

/** The most commits kept waiting for their checks: past it the oldest can no longer decide. */
const MAX_TIPS = 20;
/** The most failed commits a link is matched against: the one that turned it, and the newest. */
const MAX_FAILED = 20;
/** The most commits and runs of one text that are looked up. */
const MAX_NAMED = 20;
/** A longer URL isn't kept: the row stays small in every stream that carries it. */
const MAX_URL = 2_000;

const SHA = /(?<![0-9a-z])[0-9a-f]{7,40}(?![0-9a-z])/gi;
const FULL_SHA = 40;
/** A run's page: `…/<owner>/<name>/actions/runs/<id>`, as a link to one of its jobs starts too. */
const RUN = /\/([\w.-]+)\/actions\/runs\/(\d{1,15})/g;

type Verdict =
  | { readonly kind: "checking" }
  | { readonly kind: "unchecked" }
  | { readonly kind: "passing" }
  | {
      readonly kind: "failing";
      readonly check: DefaultChecks.Check;
      /** When the check finished. */
      readonly at: number | null;
    };

/** What `code`'s checks say; `was`: the check that's failing already, named again if it still is. */
function judge(sql: SqlStorage, code: string, was: string | null): Verdict {
  if (DefaultChecksSql.running(sql, code)) return { kind: "checking" };
  const failed = DefaultChecksSql.failing(sql, code, was);
  if (failed !== undefined) {
    const { name, url, run, at } = failed;
    return {
      kind: "failing",
      check: {
        name,
        url: url !== null && url !== "" && url.length <= MAX_URL ? url : null,
        run,
      },
      at,
    };
  }
  const { passed, cancelled } = DefaultChecksSql.finished(sql, code);
  return { kind: passed && !cancelled ? "passing" : "unchecked" };
}

/** `row` with what the commit at `tips[i]` says now; `now` null: it turned when its checks finished. */
function judged(
  sql: SqlStorage,
  row: DefaultChecksSql.Row,
  i: number,
  now: number | null,
): DefaultChecksSql.Row {
  const code = row.tips[i];
  if (code === undefined) return row;
  const verdict = judge(sql, code, row.check?.name ?? null);
  if (verdict.kind === "checking" || verdict.kind === "unchecked")
    // The commit that decided, checked again: its answer stands until it has another.
    return i === 0 && code !== row.decided
      ? { ...row, newer: verdict.kind }
      : row;
  const at = {
    ...row,
    tips: row.tips.slice(0, i + 1),
    decided: code,
    newer: i === 0 ? null : row.newer,
  };
  if (verdict.kind === "passing") {
    // Who was on the failure stays: the next failing stretch reads only links since it turned, and
    // putLink's cap ages the old ones out. So a turn writes no link, however many there were.
    if (row.state === "passing") return at;
    return {
      ...at,
      state: "passing",
      since: now ?? DefaultChecksSql.passedAt(sql, code),
      commit: code,
      check: null,
      failed: [],
    };
  }
  if (row.state !== "failing")
    return {
      ...at,
      state: "failing",
      since: now ?? verdict.at,
      commit: code,
      check: verdict.check,
      failed: [code],
    };
  const [first = code, ...rest] = row.failed;
  const failed = row.failed.includes(code)
    ? row.failed
    : [first, ...rest.slice(-(MAX_FAILED - 2)), code];
  return verdict.check.name === row.check?.name
    ? { ...at, failed }
    : { ...at, failed, commit: code, check: verdict.check };
}

function valueOf(
  sql: SqlStorage,
  row: DefaultChecksSql.Row,
): DefaultChecks.Val {
  return {
    state: row.state,
    since: row.since,
    commit: row.commit,
    check: row.check,
    // A branch nothing has ever finished on has no older answer for a commit to be newer than.
    newer: row.state === "none" && row.newer === "unchecked" ? null : row.newer,
    on:
      row.state === "failing"
        ? DefaultChecksSql.selectOn(sql, row.since ?? 0)
        : null,
  };
}

/** Keep `row`, and send its value if it isn't the one the Tenant has. `was`: the row as stored. */
function keep(
  context: Context,
  was: DefaultChecksSql.Row | undefined,
  row: DefaultChecksSql.Row,
  now: number,
): void {
  const value = valueOf(context.sql, row);
  const sent = JSON.stringify(value);
  const next = { ...row, sent };
  // Most checks change nothing here: they write nothing.
  if (JSON.stringify(next) === JSON.stringify(was)) return;
  DefaultChecksSql.put(context.sql, next);
  if (sent !== was?.sent) ReplicationOps.recordChecks(context, value, now);
}

/**
 * The row of a branch there's none for yet: a repository from before this aspect, a first push, or
 * another default branch. It starts from the checks already held, at the newest of the commits the
 * branch last pointed at whose checks have finished, and it turned when they did. Undefined: no tip.
 */
function begun(context: Context): DefaultChecksSql.Row | undefined {
  const { sql, entity } = context;
  const ref = "refs/heads/" + entity.defaultBranch;
  const tip = RefsSql.select(sql, ref)?.oid;
  if (tip === undefined) return undefined;
  const oids = [tip, ...DefaultChecksSql.selectTips(sql, ref, MAX_TIPS)];
  const tips = [
    ...new Set(oids.map((oid) => ProvenanceSql.codeOf(sql, oid))),
  ].slice(0, MAX_TIPS);
  let row: DefaultChecksSql.Row = {
    branch: entity.defaultBranch,
    tips,
    decided: null,
    newer: null,
    state: "none",
    since: null,
    commit: null,
    check: null,
    failed: [],
    sent: null,
  };
  for (let i = 0; i < tips.length && row.decided === null; i++)
    row = judged(sql, row, i, null);
  return row;
}

/** The default branch moved, or is another one. Its new tip often has its checks: a queue's landing does. */
function tipMoved(context: Context, now: number): void {
  const { sql, entity } = context;
  // A wiki is part of its repository: it has no checks, and its owner's Tenant doesn't list it.
  if (entity.wikiOf !== null) return;
  const was = DefaultChecksSql.select(sql);
  if (was?.branch !== entity.defaultBranch) {
    const row = begun(context);
    if (row === undefined) return;
    // Another branch's failure, and who was on it, say nothing of this one.
    if (was !== undefined) DefaultChecksSql.clearLinks(sql);
    keep(context, was, { ...row, sent: was?.sent ?? null }, now);
    return;
  }
  const tip = RefsSql.select(sql, "refs/heads/" + was.branch)?.oid;
  if (tip === undefined) return;
  const code = ProvenanceSql.codeOf(sql, tip);
  if (was.tips[0] === code) return;
  const row = { ...was, tips: [code, ...was.tips].slice(0, MAX_TIPS) };
  keep(context, was, judged(sql, row, 0, now), now);
}

/** The Tenant's one-time pass (directory-archived-ops.ts): a repository with no answer yet works it out. */
function begin(context: Context, now: number): void {
  if (DefaultChecksSql.select(context.sql) === undefined)
    tipMoved(context, now);
}

/** A check or a status changed at `oid`. */
function checksChanged(context: Context, oid: Repo.Oid, now: number): void {
  const was = DefaultChecksSql.select(context.sql);
  // A repository from before this aspect: it starts from all it holds, this check too.
  if (was === undefined) {
    tipMoved(context, now);
    return;
  }
  const i = was.tips.indexOf(ProvenanceSql.codeOf(context.sql, oid));
  if (i !== -1) keep(context, was, judged(context.sql, was, i, now), now);
}

/** Whether `text` names a commit in `failed`, or a run of this repository's on one. */
function names(
  context: Context,
  text: string,
  failed: readonly string[],
): boolean {
  const { sql, entity } = context;
  const shas = new Set<string>();
  for (const [sha] of text.matchAll(SHA)) {
    if (shas.size === MAX_NAMED) break;
    shas.add(sha.toLowerCase());
  }
  for (const sha of shas) {
    if (failed.some((oid) => oid.startsWith(sha))) return true;
    // An issue's own commit, on top of the code that failed.
    if (
      sha.length === FULL_SHA &&
      failed.includes(ProvenanceSql.codeOf(sql, sha))
    )
      return true;
  }
  const runs = new Set<number>();
  for (const [, name = "", id = ""] of text.matchAll(RUN)) {
    if (runs.size === MAX_NAMED) break;
    if (name.toLowerCase() === entity.name.toLowerCase()) runs.add(Number(id));
  }
  for (const run of runs) {
    const head = DefaultChecksSql.selectRunHead(sql, run);
    if (head !== undefined && failed.includes(ProvenanceSql.codeOf(sql, head)))
      return true;
  }
  return false;
}

/** Issue or pull request `number` was opened, edited or commented on with `text`. */
function written(
  context: Context,
  number: number,
  text: string,
  now: number,
): void {
  const row = DefaultChecksSql.select(context.sql);
  if (row?.state !== "failing" || !names(context, text, row.failed)) return;
  DefaultChecksSql.putLink(context.sql, number, now);
  keep(context, row, row, now);
}

/** Issue or pull request `number` was closed, reopened or retitled: who's on it may be another, or read otherwise. */
function itemChanged(context: Context, number: number, now: number): void {
  if (!DefaultChecksSql.hasLink(context.sql, number)) return;
  const row = DefaultChecksSql.select(context.sql);
  if (row !== undefined) keep(context, row, row, now);
}

export { begin, checksChanged, itemChanged, tipMoved, written };
