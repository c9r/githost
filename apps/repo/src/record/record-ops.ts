// The record aspect's work: keeping the index of the repository's Markdown record current with
// its branches, and reading it.
//
// A branch update (RefsOps' one door) bumps the ref generation and arms record/compute
// COMPUTE_DELAY_MS later, coalesced by a mark. A compute makes one engine call (the record pass:
// the summary and the index's part), and at most two directory reads (the owner's login for the
// status documents' links, then authors' logins), and stores both in one transaction: cost 3,
// whatever the repository's size. The index is a diff from its
// last tip, or a rebuild one page per compute (a rebuild tells no one, but of an answer it finds changed:
// AnswersOps.rebuilt).
//
// A repository's first build is taken at the tips of the push that armed it, not at whatever the
// branches hold when it runs: an issue file committed in between (an open_issue right after the
// first push) is then the next pass's diff, told of like any other, never absorbed into the
// build. The engine answers a repository without record parts with an empty, finished index, so its
// first issue file is a diff too.
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  CodeActions,
  CodeRecordAnswer,
  CodeRecordCommit,
  CodeRecordFile,
  CodeRecordIssues,
  CodeRecordIssuesAsk,
  CodeRecordPlaces,
  CodeRecordProject,
} from "@githost/engine/contract";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as AnswersOps from "../answers/answers-ops.ts";
import * as NotifyState from "../notify/notify-state.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import * as RecordEvent from "../events/record.ts";
import type * as Inbox from "../inbox/inbox.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as IssuesImportSql from "../issues/issues-import-sql.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PushHooksOps from "../pushhooks/pushhooks-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as RecordBoard from "./record-board.ts";
import {
  configOf,
  rolesOf,
  settingWarnings,
  transcriptDaysOf,
} from "./record-config.ts";
import * as RecordEvents from "./record-events.ts";
import * as RecordFeed from "./record-feed.ts";
import * as RecordList from "./record-list.ts";
import * as RecordPeople from "./record-people.ts";
import * as RecordProjects from "./record-projects.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as RecordSchema from "./record-schema.ts";
import { rank, type Role } from "../repo/actions.ts";
import * as RecordSql from "./record-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as Record_ from "./record.ts";

const HEADS = "refs/heads/";
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";
/** An armed mark older than this may have lost its message: arming again looks for it. */
const ARM_STALE_MS = 60_000;

type Tips = [string, string][];
type Who = (a: RecordPeople.GitAuthor) => Record_.Who;
type PresentFile = Exclude<CodeRecordFile, { deleted: true }>;

// ---- keeping it current ----

/**
 * Arm record/compute at `due` unless one is armed. Past ARM_STALE_MS its message was lost, or waits
 * in a queue that's behind: ensure tells which, and queues another only for one that's gone.
 */
function arm(sql: SqlStorage, due: number, now: number): void {
  const armed = RecordSql.metaGet(sql, "armed");
  if (armed !== undefined && Number(armed) > now - ARM_STALE_MS) return;
  RecordSql.metaSet(sql, "armed", String(due));
  QueueSql.ensure(
    sql,
    { type: "record/compute" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

/**
 * A read finds the index owing a rebuild (record migration 7 forgot its tip, so rows written before
 * it get their parents) with nothing armed to do it, as in a repository no one has pushed to since:
 * arm the pass. A local mark that dedupes itself; nothing when the index is empty or a pass is due.
 */
function armOwed(sql: SqlStorage): void {
  if (
    RecordSql.metaGet(sql, "issues_cursor") !== undefined ||
    RecordSql.selectSummary(sql) === undefined
  )
    return;
  const indexed = RecordSql.metaGet(sql, "issues_from") !== undefined;
  const owed = indexed
    ? // Files with no author yet in a repository no one pushes to: the passes that seek them.
      seeking(sql) && RecordSql.metaGet(sql, "armed") === undefined
    : sql.exec("SELECT 1 FROM record_files LIMIT 1").toArray().length > 0;
  if (!owed) return;
  const now = Date.now();
  arm(sql, now, now);
}

/** Whether passes still seek files' adding commits: some have none, and a sweep last found some. */
function seeking(sql: SqlStorage): boolean {
  return (
    RecordSql.metaGet(sql, "seek_idle") === undefined &&
    RecordSql.selectUnfound(sql, "", 1).length > 0
  );
}

/** The branch tips a pass reads: at most MAX_TIPS, the merge queue's refs left out. */
function currentTips(sql: SqlStorage): Tips {
  return sql
    .exec<{ name: string; oid: string }>(
      "SELECT name, oid FROM refs WHERE name >= ? AND name < ? AND substr(name, 1, ?) <> ? ORDER BY name LIMIT ?",
      HEADS,
      "refs/heads0",
      QUEUE_REFS.length,
      QUEUE_REFS,
      Record_.MAX_TIPS,
    )
    .toArray()
    .map((r) => [r.name, r.oid]);
}

/**
 * A branch moved (RefsOps.applyRefs, inside its transaction). Bumps the generation and arms a
 * compute; before the index's first build, keeps the tips this update left, which the build reads.
 */
function refsMoved(access: Repo.ContextAccess, now: number): void {
  const { sql } = access.context;
  RecordSql.bumpGen(sql);
  // Before the index's first build (or after it was dropped, as when the default branch arrives
  // after another), the tips this update left are what the build reads.
  if (
    RecordSql.metaGet(sql, "issues_from") === undefined &&
    RecordSql.metaGet(sql, "issues_cursor") === undefined &&
    RecordSql.metaGet(sql, "build_tips") === undefined
  )
    RecordSql.metaSet(sql, "build_tips", JSON.stringify(currentTips(sql)));
  arm(sql, now + Record_.COMPUTE_DELAY_MS, now);
}

/**
 * Where a status document's relative links go, as a README's (web's readmeLinks): the blob, tree
 * and raw pages at `{ref}` (the engine fills it with the document's branch) and `{path}`. Paths
 * from the site's root, so no origin is stored. The owner's login is read once per pass; a later
 * rename still resolves (an old name redirects). Null when the owner isn't found: rendered without
 * links resolved rather than with wrong ones.
 */
async function statusLinks(
  directory: Repo.Ports["directory"],
  entity: Repo.Val,
): Promise<{ blob: string; tree: string; raw: string } | null> {
  const owner = (await directory.logins([entity.ownerId])).get(entity.ownerId);
  if (owner === undefined) return null;
  const page =
    "/" + encodeURIComponent(owner) + "/" + encodeURIComponent(entity.name);
  const at = "?ref={ref}&path={path}";
  return {
    blob: page + "/blob" + at,
    tree: page + "/tree" + at,
    raw: page + "/raw" + at,
  };
}

/** The places the last pass found, sent back so the engine detects again only when they changed. */
function placesKept(sql: SqlStorage): CodeRecordPlaces | null {
  if (RecordSql.selectSummary(sql) === undefined) return null;
  const v = RecordSql.metaGet(sql, "places");
  return v === undefined ? null : (JSON.parse(v) as CodeRecordPlaces);
}

/** A rebuild's next page while it runs at this tip, else a diff from the index's tip, else a rebuild. */
/** Files a pass asks the engine to find the commits of, at most (issues.rs SEEK_FILES). */
const SEEK_FILES = 50;

/**
 * What the engine found of the files sought (`found`): each one's adding commit and its version's,
 * where the row has none. The next pass seeks the ones after the last sought, from the start again
 * past the end, so every file the record can't name an author for is sought in turn. A sweep to the
 * end that found none leaves the rest to a rebuild (`seek_idle`); until then compute arms the next
 * pass itself, so a repository no one pushes to fills in too.
 */
function applyFound(
  sql: SqlStorage,
  ask: CodeRecordIssuesAsk,
  found: NonNullable<CodeRecordIssues["found"]>,
  who: Who,
): void {
  const sought = "seek" in ask ? (ask.seek ?? []) : [];
  if (sought.length === 0) return;
  const filled = Object.values(found).some((f) => f.added_by !== null);
  if (filled) RecordSql.metaSet(sql, "seek_found", "1");
  if (sought.length < SEEK_FILES) {
    // The end of a sweep: another only if this one found some.
    if (RecordSql.metaGet(sql, "seek_found") === undefined)
      RecordSql.metaSet(sql, "seek_idle", "1");
    RecordSql.metaSet(sql, "seek_found", undefined);
  }
  for (const [path, f] of Object.entries(found)) {
    if (f.added_by !== null) {
      const a = signed(f.added_by, who);
      RecordSql.fillAdded(sql, path, a.sha, a.at, a.by);
    }
    if (f.changed_by !== null) {
      const c = signed(f.changed_by, who);
      RecordSql.fillChanged(sql, path, c.sha, c.at, c.by);
    }
  }
  RecordSql.metaSet(
    sql,
    "seek_after",
    sought.length < SEEK_FILES ? undefined : sought.at(-1)?.path,
  );
}

function issuesAsk(
  sql: SqlStorage,
  tips: Tips,
  head: string,
): CodeRecordIssuesAsk {
  if (RecordSql.selectSummary(sql) === undefined) return {};
  const cursor = RecordSql.metaGet(sql, "issues_cursor");
  if (cursor !== undefined) {
    const tip = tips.find((t) => t[0] === head)?.[1];
    return tip !== undefined && RecordSql.metaGet(sql, "issues_build") === tip
      ? { cursor }
      : {};
  }
  const from = RecordSql.metaGet(sql, "issues_from");
  const sig = RecordSql.metaGet(sql, "issues_sig");
  const sources = RecordSql.metaGet(sql, "issues_sources");
  if (from === undefined || sig === undefined) return {};
  const seek =
    RecordSql.metaGet(sql, "seek_idle") === undefined
      ? RecordSql.selectUnfound(
          sql,
          RecordSql.metaGet(sql, "seek_after") ?? "",
          SEEK_FILES,
        )
      : [];
  return {
    from,
    sig,
    sources:
      sources === undefined
        ? {}
        : (JSON.parse(sources) as Record<string, string>),
    ...(seek.length === 0
      ? {}
      : {
          seek: seek.map((r) =>
            r.oid === null ? { path: r.path } : { path: r.path, oid: r.oid },
          ),
        }),
  };
}

function clearIndexMeta(sql: SqlStorage): void {
  for (const k of [
    "issues_from",
    "issues_sig",
    "issues_sources",
    "issues_cursor",
    "issues_build",
    "issues_build_sources",
    "issues_build_truncated",
  ] as const)
    RecordSql.metaSet(sql, k, undefined);
}

/** Every author email in an answer. */
function emailsOf(raw: CodeRecordAnswer): string[] {
  const out: string[] = [];
  const c = (x: CodeRecordCommit | null | undefined): void => {
    if (x !== null && x !== undefined) out.push(x.author.email);
  };
  if (raw.githost !== true) return out;
  if ("config" in raw) {
    c(raw.status?.last);
    for (const p of raw.projects) {
      c(p.last);
      c(p.branch?.last);
      c(p.status?.last);
      for (const a of p.authors) out.push(a.email);
      for (const a of p.activity) c(a);
    }
    for (const n of raw.notes) c(n.last);
    for (const b of raw.branches) c(b.last);
    for (const a of raw.activity) c(a);
  }
  for (const f of raw.issues?.files ?? []) {
    if ("deleted" in f) continue;
    if (f.kind === "decision") {
      c(f.decided_by);
      c(f.asked_by);
      c(f.feedback_by);
      c(f.changed_by);
    } else {
      c(f.added_by);
      c(f.changed_by);
    }
  }
  if (raw.issues?.mode === "diff")
    for (const e of raw.issues.history?.entries ?? []) out.push(e.author.email);
  for (const f of Object.values(raw.issues?.found ?? {})) {
    c(f.added_by);
    c(f.changed_by);
  }
  return out;
}

function commitOf(c: CodeRecordCommit, who: Who): Record_.Commit {
  return {
    sha: c.sha,
    subject: c.subject,
    at: c.at,
    author: who(c.author),
    ...(c.merge === true ? { merge: true as const } : {}),
  };
}

function docOf(
  d: NonNullable<CodeRecordProject["status"]>,
  who: Who,
): Record_.Doc {
  return {
    path: d.path,
    branch: d.branch,
    markdown: d.markdown,
    html: d.html ?? null,
    truncated: d.truncated,
    tooLarge: d.too_large ?? null,
    last: d.last === null ? null : commitOf(d.last, who),
  };
}

/** The summary and projects one full answer stores. */
function shape(
  raw: Extract<CodeRecordAnswer, { config: unknown }>,
  who: Who,
): { body: Record_.Stored; projects: RecordSql.StoredProject[] } {
  const parsed = raw.config.parsed;
  const commit = (c: CodeRecordCommit): Record_.Commit => commitOf(c, who);
  const activity = (
    a: CodeRecordCommit & { branch: string; project: string },
  ): Record_.Activity => ({
    ...commit(a),
    branch: a.branch,
    project: a.project,
  });
  const top = (p: string | null): string | null => (p === "" ? null : p);
  return {
    body: {
      config: configOf(parsed),
      transcriptDays: transcriptDaysOf(parsed),
      roles: rolesOf(parsed),
      marked: raw.config.tree !== null,
      ref: raw.ref,
      builtFrom: raw.built_from,
      configError: "error" in parsed ? parsed.error : null,
      configWarnings:
        "error" in parsed
          ? []
          : [...parsed.warnings, ...settingWarnings(parsed)],
      status: raw.status === null ? null : docOf(raw.status, who),
      plan: raw.plan,
      projectsTruncated: raw.projects_truncated,
      notes: raw.notes.map((n) => ({
        path: n.path,
        project: top(n.project),
        heading: n.heading,
        last: commit(n.last),
      })),
      branches: raw.branches.map((b) => ({
        name: b.name,
        sha: b.sha,
        ahead: b.ahead,
        behind: b.behind,
        capped: b.capped,
        aheadCapped: b.ahead_capped,
        behindCapped: b.behind_capped,
        last: commit(b.last),
      })),
      branchesTotal: raw.branches_total,
      activity: raw.activity.map(activity),
    },
    projects: raw.projects.map((p) => ({
      project: {
        path: p.path,
        name: p.name,
        title: RecordProjects.titleOf(p.name, p.heading),
        // Null for the root only, "" for a top project.
        parent: p.path === "" ? null : (p.parent ?? ""),
        statusPath: p.status_path,
        statusLine: p.status_line,
        plan: p.plan,
        last: p.last === null ? null : commit(p.last),
        authors: p.authors.map(who),
        branch:
          p.branch === null
            ? null
            : {
                name: p.branch.name,
                sha: p.branch.sha,
                ahead: p.branch.ahead,
                behind: p.branch.behind,
                capped: p.branch.capped,
                aheadCapped: p.branch.ahead_capped,
                behindCapped: p.branch.behind_capped,
                last: commit(p.branch.last),
                statusLine: p.branch.status_line,
              },
      },
      doc: p.status === null ? null : docOf(p.status, who),
      activity: p.activity.map(activity),
    })),
  };
}

/** A commit as a row keeps it: sha, time, and its author as JSON. */
function signed(
  c: CodeRecordCommit | null | undefined,
  who: Who,
): {
  sha: string | null;
  at: number | null;
  by: string | null;
} {
  return c === null || c === undefined
    ? { sha: null, at: null, by: null }
    : { sha: c.sha, at: c.at, by: JSON.stringify(who(c.author)) };
}

/** Whether two stored authors are one person: their accounts, or without one on either side, their names. */
function samePerson(a: string, b: string): boolean {
  const x = JSON.parse(a) as Record_.Who;
  const y = JSON.parse(b) as Record_.Who;
  if (x.accountId !== null && y.accountId !== null)
    return x.accountId === y.accountId;
  return x.name.trim().toLowerCase() === y.name.trim().toLowerCase();
}

/**
 * One file's row. Who added it comes with a diff's new files and every file of a rebuild; else the
 * live row's is kept. Who last changed it comes from the engine's walk; where the walk didn't reach
 * it, the live row's is kept while the content is the same, else it's unknown (null). "Edited" is
 * then the two commits differing: never a time, which git keeps in whole seconds.
 */
/**
 * The values a change touched (FileRow.changed_keys), as JSON: the front-matter keys whose values
 * differ, "#title" and "#body" for the rest. Null with nothing to compare with.
 */
function changedKeysOf(
  kept: RecordSql.FileRow | undefined,
  f: PresentFile,
  same: boolean,
): string | null {
  if (kept === undefined) return null;
  // The same values: a new blob changed nothing read (front matter reformatted); the same blob
  // (read again, or noted first) is still its last change.
  if (same)
    return "oid" in f && kept.oid !== null && f.oid !== kept.oid
      ? "[]"
      : kept.changed_keys;
  const parsed: unknown = JSON.parse(kept.front);
  const was = new Map<string, unknown>(
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? Object.entries(parsed)
      : [],
  );
  const now = new Map<string, unknown>(Object.entries(f.front));
  const keys = [...new Set([...was.keys(), ...now.keys()])]
    .filter((k) => JSON.stringify(was.get(k)) !== JSON.stringify(now.get(k)))
    .toSorted();
  if (kept.title !== f.title) keys.push("#title");
  if (kept.body !== f.body || (kept.body_truncated !== 0) !== f.body_truncated)
    keys.push("#body");
  return JSON.stringify(keys);
}

function rowOf(
  sql: SqlStorage,
  table: RecordSql.Table,
  f: PresentFile,
  builtFrom: string,
  who: Who,
): RecordSql.FileInput {
  const kept = RecordSql.selectFileRow(sql, "record_files", f.path);
  const body = f.body;
  const front = JSON.stringify(f.front);
  const same =
    kept !== undefined &&
    kept.title === f.title &&
    kept.front === front &&
    kept.body === body &&
    (kept.body_truncated !== 0) === f.body_truncated;
  const addedBy = f.kind === "decision" ? f.asked_by : f.added_by;
  const added =
    addedBy === undefined || addedBy === null
      ? {
          sha: kept?.added_sha ?? null,
          at: kept?.added_at ?? null,
          by: kept?.added_by ?? null,
        }
      : signed(addedBy, who);
  const changedBy = f.changed_by;
  const changed =
    changedBy !== undefined && changedBy !== null
      ? signed(changedBy, who)
      : same
        ? {
            sha: kept.changed_sha,
            at: kept.changed_at,
            by: kept.changed_by,
          }
        : { sha: null, at: null, by: null };
  const state = f.front["state"];
  const decision = f.kind === "decision" ? f : undefined;
  const decided = signed(decision?.decided_by, who);
  // Feedback on a decision: the newest growth of "## Feedback" by someone other than the asker;
  // the asker changing the file after it answers it.
  let feedback = {
    sha: kept?.feedback_sha ?? null,
    at: kept?.feedback_at ?? null,
    by: kept?.feedback_by ?? null,
  };
  if (decision !== undefined) {
    const grew = signed(decision.feedback_by, who);
    if (
      grew.by !== null &&
      (added.by === null || !samePerson(grew.by, added.by))
    )
      feedback = grew;
    if (
      changed.by !== null &&
      added.by !== null &&
      changedBy !== undefined &&
      changedBy !== null &&
      samePerson(changed.by, added.by)
    )
      feedback = { sha: null, at: null, by: null };
  }
  return {
    path: f.path,
    project: f.project,
    kind: f.kind,
    issue: f.kind === "comment" ? (f.issue ?? null) : null,
    title: f.title,
    front,
    state: typeof state === "string" ? state : null,
    body,
    body_truncated: f.body_truncated ? 1 : 0,
    branch: f.kind === "decision" ? null : (f.branch ?? null),
    diverged: f.kind === "issue" && f.diverged === true ? 1 : 0,
    oid: "oid" in f ? f.oid : null,
    added_sha: added.sha,
    added_at: added.at,
    added_by: added.by,
    changed_sha: changed.sha,
    changed_at: changed.at,
    changed_by: changed.by,
    decided_sha: decided.sha,
    decided_at: decided.at,
    decided_by: decided.by,
    known: decision?.known === false ? 0 : 1,
    feedback_sha: feedback.sha,
    feedback_at: feedback.at,
    feedback_by: feedback.by,
    built_from: builtFrom,
    ...parentColumns(sql, f),
    // A rebuild's row has no change to describe: never quiet.
    changed_keys:
      table === "record_files" ? changedKeysOf(kept, f, same) : null,
  };
}

/**
 * The parent an issue file's value names, as the index will settle it: the link from the file
 * where an issue is, else the path from the top where one is, else the link. Read before the diff
 * is applied: the index as it was. At most two indexed reads.
 */
function parentIn(sql: SqlStorage, from: string, value: string): string | null {
  const n = RecordBoard.parentNamed(from, value);
  return n === null
    ? null
    : RecordBoard.pickParent(
        n,
        (p) =>
          RecordSql.selectFileRow(sql, "record_files", p)?.kind === "issue",
      );
}

/** Whoever a decision's answer goes to first: who asked, or whose assumption it answers. */
function askerOf(
  f: Extract<CodeRecordFile, { kind: "decision" }>,
  was: RecordSql.FileRow | undefined,
  people: RecordPeople.People,
): Repo.AccountId | null {
  const assumer = AnswersOps.assumerIn(f.front);
  if (assumer !== null) return people.account(assumer);
  const who =
    f.asked_by === undefined || f.asked_by === null
      ? parseWho(was?.added_by ?? null)
      : people.who(f.asked_by.author);
  return who?.accountId ?? null;
}

/** Who asked, for each question a diff answers: the ones to check are still at work. */
function askersOf(
  sql: SqlStorage,
  i: CodeRecordIssues | null,
  people: RecordPeople.People,
): Repo.AccountId[] {
  if (i === null || i.mode !== "diff") return [];
  return i.files.flatMap((f) => {
    if ("deleted" in f || f.kind !== "decision") return [];
    const was = priorOf(sql, f.path);
    const same = AnswersOps.sameAnswer(f.front, frontOf(was?.front));
    const asker = same ? null : askerOf(f, was, people);
    return asker === null ? [] : [asker];
  });
}

/** Each project's parent key (its schema's), per pass: cleared as applyIssues starts. */
const parentKeys = new WeakMap<SqlStorage, Map<string, string>>();

/** An issue file's parent columns (RecordBoard.parentNamed), by its project's schema's parent key. */
function parentColumns(
  sql: SqlStorage,
  f: PresentFile,
): Pick<
  RecordSql.FileRow,
  "parent" | "parent_written" | "parent_rel" | "parent_top"
> {
  const none = {
    parent: null,
    parent_written: null,
    parent_rel: null,
    parent_top: null,
  };
  if (f.kind !== "issue") return none;
  let keys = parentKeys.get(sql);
  if (keys === undefined)
    parentKeys.set(sql, (keys = new Map<string, string>()));
  let key = keys.get(f.project);
  if (key === undefined) {
    key = issueKeysOf(sql, f.project, issuesFolderOf(sql)).parent;
    keys.set(f.project, key);
  }
  const v = f.front[key];
  const value = typeof v === "string" ? v : v?.[0];
  const n = value === undefined ? null : RecordBoard.parentNamed(f.path, value);
  return n === null
    ? none
    : {
        parent: n.parent,
        parent_written: n.written,
        parent_rel: n.rel,
        parent_top: n.top,
      };
}

/**
 * The issue files a diff moved: each one it deletes is paired with one it adds (new to the index)
 * that has the same title and whole body, which is what a move keeps; a body cut short isn't
 * matched, since two issues can share the stored part. Read before the rows change; the diff's
 * files are bounded by the engine's page, so this is too, and the added files are found by title.
 * A file added where one was moved from takes the path back: the move no longer makes its links
 * stale. Not recognized: a move whose delete and add fall in different pages of a cut diff, and
 * any move inside a rebuild, which applies no diff.
 */
function renamesOf(
  sql: SqlStorage,
  files: readonly CodeRecordFile[],
  sha: string,
  now: number,
): Map<string, string> {
  const moved = new Map<string, string>();
  const byTitle = new Map<string, PresentFile[]>();
  for (const f of files) {
    if (
      "deleted" in f ||
      f.kind !== "issue" ||
      RecordSql.selectFileRow(sql, "record_files", f.path) !== undefined
    )
      continue;
    RecordSql.deleteRenamesFrom(sql, f.path);
    if (f.body_truncated) continue;
    const same = byTitle.get(f.title);
    if (same === undefined) byTitle.set(f.title, [f]);
    else same.push(f);
  }
  if (byTitle.size === 0) return moved;
  const taken = new Set<string>();
  for (const f of files) {
    if (!("deleted" in f) || f.kind !== "issue") continue;
    const was = RecordSql.selectFileRow(sql, "record_files", f.path);
    if (was === undefined || was.kind !== "issue" || was.body_truncated !== 0)
      continue;
    const to = byTitle
      .get(was.title)
      ?.find((a) => !taken.has(a.path) && a.body === was.body);
    if (to === undefined) continue;
    taken.add(to.path);
    RecordSql.insertRename(sql, f.path, to.path, sha, now);
    moved.set(to.path, f.path);
  }
  return moved;
}

/** Write a file's row, numbering an issue file (the repository's one sequence) and a comment file. */
function put(
  sql: SqlStorage,
  table: RecordSql.Table,
  f: PresentFile,
  builtFrom: string,
  who: Who,
  now: number,
): void {
  RecordSql.putFile(sql, table, rowOf(sql, table, f, builtFrom, who));
  // A path whose file was imported keeps its row (kind 'issue'): it's never numbered again.
  if (
    f.kind === "issue" &&
    IssuesImportSql.selectPathNumber(sql, f.path) === undefined
  )
    IssuesSql.allocateNumber(sql, "file", f.path, now);
  else if (f.kind === "comment") RecordSql.commentId(sql, f.path);
}

// ---- who a diff tells (R2) ----

/** @names a text mentions, GitHub's way: not inside a word, an email or code. At most MAX_NAMED. */
const MENTION =
  /(?<![\w@/.`])@([a-z0-9][a-z0-9-]{0,38}(?:\/[a-z0-9][a-z0-9._-]{0,38})?)(?![\w-])/gi;
const MAX_NAMED = 50;

function mentionsOf(text: string): string[] {
  const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  const out = new Set<string>();
  for (const m of prose.matchAll(MENTION)) {
    const name = m[1];
    if (name !== undefined) out.add(name.toLowerCase());
    if (out.size >= MAX_NAMED) break;
  }
  return [...out];
}

/** A front matter's assignees: a list or a string of names, `@` optional. */
function assigneesOf(front: Record_.Front | undefined): string[] {
  const v = front?.["assignees"] ?? front?.["assignee"];
  const list = v === undefined ? [] : typeof v === "string" ? v.split(",") : v;
  return [
    ...new Set(
      list
        .map((n) => n.trim().replace(/^@/, "").toLowerCase())
        .filter((n) => n !== ""),
    ),
  ].slice(0, MAX_NAMED);
}

/** Whom a decision file asks: its `for:` names, `@` optional. */
function forOf(front: Record_.Front | undefined): string[] {
  const v = front?.["for"];
  const list = v === undefined ? [] : typeof v === "string" ? v.split(",") : v;
  return [
    ...new Set(
      list
        .map((n) => n.trim().replace(/^@/, "").toLowerCase())
        .filter((n) => n !== ""),
    ),
  ].slice(0, MAX_NAMED);
}

/** Whether a decision file says it's decided (`decided: <value>`). */
function decidedOf(front: Record_.Front | undefined): boolean {
  const v = front?.["decided"];
  return typeof v === "string"
    ? v.trim() !== ""
    : v !== undefined && v.length > 0;
}

function frontOf(json: string | undefined): Record_.Front | undefined {
  return json === undefined ? undefined : (JSON.parse(json) as Record_.Front);
}

/**
 * For watches (watches-ops ringPage): which of `paths`, changed on the default branch at `after`,
 * are issue files whose change touched only their board's order key (a reorder) or no value at all
 * (front matter reformatted): neither rings a watch. "unread" while some are issue files and the
 * index hasn't read `after`, nor the branch's newer tip `tip`. A rebuild's row, a new file, a title
 * or text change: not quiet. One meta read, one row read, and each project's schema once.
 */
function quietPaths(
  sql: SqlStorage,
  after: string,
  tip: string | null,
  paths: readonly string[],
): Set<string> | "unread" {
  const rows = RecordSql.selectIssueChanges(sql, paths);
  if (rows.length === 0) return new Set();
  const from = RecordSql.metaGet(sql, "issues_from");
  if (from === undefined || (from !== after && from !== tip)) return "unread";
  const schemas = schemasOf(sql);
  const quiet = new Set<string>();
  for (const r of rows) {
    if (r.changed_keys === null) continue;
    const v: unknown = JSON.parse(r.changed_keys);
    if (!Array.isArray(v)) continue;
    const rank = schemas(r.project).rank;
    if (v.every((k) => k === rank)) quiet.add(r.path);
  }
  return quiet;
}

/** Projects one pass compares column tops in, for `next`, at most (each one bounded board query). */
const NEXT_PROJECTS = 20;
/** Cards per column whose assignees are looked up before a pass: the top and those that may rise. */
const NEXT_NAMES = 3;

/** The keys of a project's schema a pass reads: state, its closed value, parent, rank and due. */
interface PassKeys {
  readonly key: string;
  readonly closed: string | null;
  readonly parent: string;
  readonly rank: string;
  readonly due: string;
}

/** A pass's schema reader: the issues folder read once, each project's schema once. */
function schemasOf(sql: SqlStorage): (project: string) => PassKeys {
  const folder = issuesFolderOf(sql);
  const kept = new Map<string, PassKeys>();
  return (project) => {
    let s = kept.get(project);
    if (s === undefined) {
      const e =
        folder === null
          ? null
          : RecordSchema.effectiveSchema(sql, project, folder);
      s =
        e === null
          ? {
              key: "state",
              closed: null,
              parent: "parent",
              rank: "rank",
              due: "due",
            }
          : {
              key: e.state.key,
              closed: e.state.closed,
              parent: e.parent,
              rank: e.rank,
              due: e.due,
            };
      kept.set(project, s);
    }
    return s;
  };
}

/**
 * What a file was before this change: githost's own commit put its row in at once (noted), so the
 * row it replaced is what the change is compared with.
 */
function priorOf(sql: SqlStorage, path: string): RecordSql.FileRow | undefined {
  const noted = RecordSql.selectNotedWas(sql, path);
  return noted === undefined
    ? RecordSql.selectFileRow(sql, "record_files", path)
    : (noted ?? undefined);
}

/**
 * The projects whose column tops a diff can move, ≤ NEXT_PROJECTS: an issue added or deleted, or
 * one whose state, rank or due value changed (what columnTops filters and orders by). A diff that
 * only edits bodies, labels or comments reads no board.
 */
function boardsOf(
  sql: SqlStorage,
  files: readonly CodeRecordFile[],
  schemaOf: (project: string) => PassKeys,
): string[] {
  const out = new Set<string>();
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const f of files) {
    if (out.size >= NEXT_PROJECTS) break;
    if ("deleted" in f) {
      const was = RecordSql.selectFileRow(sql, "record_files", f.path);
      if (was !== undefined && was.kind === "issue") out.add(was.project);
      continue;
    }
    if (f.kind !== "issue" || out.has(f.project)) continue;
    const was = frontOf(priorOf(sql, f.path)?.front);
    const k = schemaOf(f.project);
    if (
      was === undefined ||
      !same(was[k.key], f.front[k.key]) ||
      !same(was[k.rank], f.front[k.rank]) ||
      !same(was[k.due], f.front[k.due])
    )
      out.add(f.project);
  }
  return [...out];
}

/** Column tops keyed `project|value`, each its first cards in board order. */
type Tops = Map<string, { readonly path: string; readonly front: string }[]>;

/** Each board's column tops (≤ `n` cards each): one bounded query per board. */
function topsOf(sql: SqlStorage, projects: readonly string[], n: number): Tops {
  const folder = issuesFolderOf(sql);
  const out: Tops = new Map();
  if (folder === null) return out;
  for (const p of projects)
    for (const [value, cards] of RecordBoard.columnTops(sql, p, folder, n))
      out.set(p + "|" + value, cards);
  return out;
}

/**
 * `next`, before a diff: the boards it can move and their tops (≤ NEXT_NAMES cards each, for the
 * names the pass looks up; the first is the top). Read once, before the directory batch.
 */
interface NextBefore {
  readonly boards: readonly string[];
  readonly tops: Tops;
}

function nextBefore(
  sql: SqlStorage,
  i: CodeRecordIssues | null,
  schemaOf: (project: string) => PassKeys,
): NextBefore {
  if (i === null || i.mode !== "diff") return { boards: [], tops: new Map() };
  const boards = boardsOf(sql, i.files, schemaOf);
  return { boards, tops: topsOf(sql, boards, NEXT_NAMES) };
}

/** Every name a diff's issue and comment files mention or assign, for the directory batch. */
function namesOf(
  sql: SqlStorage,
  i: CodeRecordIssues | null,
  next: NextBefore,
  schemaOf: (project: string) => PassKeys,
): string[] {
  if (i === null || i.mode !== "diff") return [];
  // Whom a commit of it named that the file doesn't now: last, so they crowd no one out.
  const passing = (i.history?.entries ?? []).flatMap((e) =>
    [e.changed["assignees"]?.old, e.changed["assignees"]?.new].flatMap((v) =>
      v === undefined || v === null ? [] : assigneesOf({ assignees: v }),
    ),
  );
  const out = new Set<string>();
  // `next`: the assignees of the cards at or near each touched column's top.
  for (const cards of next.tops.values())
    for (const c of cards)
      for (const n of assigneesOf(frontOf(c.front))) out.add(n);
  for (const f of i.files) {
    if (!("deleted" in f) && f.kind === "decision")
      for (const n of [
        ...forOf(f.front),
        // And whom it asked before, who may be asked no longer.
        ...forOf(frontOf(priorOf(sql, f.path)?.front)),
        ...[AnswersOps.assumerIn(f.front)].flatMap((n) =>
          n === null ? [] : [n],
        ),
      ])
        out.add(n);
    if ("deleted" in f) {
      // A comment taken back tells its issue's assignees.
      const was = priorOf(sql, f.path);
      if (was?.kind === "comment" && was.issue !== null)
        for (const n of assigneesOf(
          frontOf(
            RecordSql.selectFileRow(sql, "record_files", was.issue)?.front,
          ),
        ))
          out.add(n);
      continue;
    }
    if (f.kind !== "issue" && f.kind !== "comment") continue;
    for (const n of mentionsOf(f.body)) out.add(n);
    for (const n of assigneesOf(f.front)) out.add(n);
    // A closed or reopened issue may tell its parent's first assignee (its confirmer): a state
    // changed reads the parent's row, one indexed read.
    if (f.kind === "issue") {
      const k = schemaOf(f.project);
      const was = frontOf(priorOf(sql, f.path)?.front);
      // Whom it no longer names: told they're off it.
      for (const n of assigneesOf(was)) out.add(n);
      const written = f.front[k.parent];
      const parent =
        typeof written === "string"
          ? written
          : Array.isArray(written)
            ? written[0]
            : undefined;
      if (
        typeof parent === "string" &&
        JSON.stringify(was?.[k.key]) !== JSON.stringify(f.front[k.key])
      ) {
        const path = parentIn(sql, f.path, parent);
        if (path !== null)
          for (const n of assigneesOf(
            frontOf(RecordSql.selectFileRow(sql, "record_files", path)?.front),
          ))
            out.add(n);
      }
    }
    // A new comment tells its issue's assignees.
    if (f.kind === "comment" && f.issue !== undefined)
      for (const n of assigneesOf(
        frontOf(RecordSql.selectFileRow(sql, "record_files", f.issue)?.front),
      ))
        out.add(n);
  }
  for (const n of passing) out.add(n);
  return [...out];
}

/**
 * Who assigned each name a diff adds to an issue file's assignees: the pusher of the commit that
 * changed it (provenance's commit_pushes, the first push), else its author. Names it drops are
 * forgotten, and a deleted file's all. Before the rows change: the prior row is what it named.
 */
function assignedByOf(
  sql: SqlStorage,
  files: readonly CodeRecordFile[],
  /** Issue files the diff moved (renamesOf): new path → old. */
  moved: ReadonlyMap<string, string>,
  who: Who,
): void {
  // A moved file keeps who assigned whom: its rows follow it, and only names the move itself adds
  // are the mover's.
  for (const [to, from] of moved) RecordSql.moveAssignedBy(sql, from, to);
  const pushes = ProvenanceSql.selectCommitPushes(
    sql,
    files.flatMap((f) => {
      const by = "deleted" in f || f.kind !== "issue" ? null : f.changed_by;
      return by === null || by === undefined ? [] : [by.sha];
    }),
  );
  for (const f of files) {
    if ("deleted" in f) {
      RecordSql.keepAssignedBy(sql, f.path, []);
      continue;
    }
    if (f.kind !== "issue") continue;
    const now = assigneesOf(f.front);
    RecordSql.keepAssignedBy(sql, f.path, now);
    const by = f.changed_by ?? null;
    if (by === null) continue;
    const push = pushes.get(by.sha);
    const assigner = push?.agentId ?? who(by.author).accountId ?? null;
    if (assigner === null) continue;
    // The push's act; an author line anyone can write is nobody's.
    const act =
      push !== undefined &&
      push.agentId !== null &&
      (push.act.hook !== null || !RecordEvents.isForeign(push))
        ? push.act.id
        : Acts.NOBODY;
    const had = new Set(
      assigneesOf(frontOf(priorOf(sql, moved.get(f.path) ?? f.path)?.front)),
    );
    for (const n of now)
      if (!had.has(n))
        RecordSql.putAssignedBy(sql, f.path, n, {
          accountId: assigner,
          act,
        });
  }
}

interface Told {
  readonly accountId: Repo.AccountId;
  readonly reason: Inbox.Reason;
  /** How a mentioned agent hears it, when a comment githost wrote chose (issues-reach.ts). */
  readonly reach?: Issues.ReachChoice;
  /** The actor, told of an act a connected app made as them. */
  readonly mine?: true;
}

/** A person's answer a connected app recorded: the app, and who it answered as. */
interface AppAnswer {
  readonly app: string;
  readonly as: Repo.AccountId;
}

/**
 * How the commit `sha` came, when it was through a connected app: provenance's record of the
 * caller, never the commit message. One read by key.
 */
function appAnswerOf(
  sql: SqlStorage,
  sha: string | null | undefined,
): AppAnswer | undefined {
  if (sha == null) return undefined;
  const push = ProvenanceSql.selectCommitPushes(sql, [sha]).get(sha);
  return push === undefined || push.app === null || push.agentId === null
    ? undefined
    : { app: push.app, as: push.agentId };
}

/** Whom one file's event tells, and what it changed, as facets (notify-state.ts). */
interface FileTells {
  readonly actor: Repo.AccountId | null;
  readonly tell: readonly Told[];
  /** Comments added less those deleted: its count before is the count after, less this. */
  readonly comments: number;
  /** The file's own changes, for everyone told: its body, open or closed, decided, feedback. */
  readonly change: NotifyState.Change;
  /** Each account's own: assigned, asked to decide, at the top of its column. */
  readonly own: ReadonlyMap<Repo.AccountId, NotifyState.Change>;
  /** The actor was among them: never told, but it saw what it did, so its thread moves past it. */
  readonly look: boolean;
  /** A decision's answer changed: kept for its page once the rows are in (AnswersOps.answered). */
  readonly answer: Omit<AnswersOps.Answered, "path" | "toldIds"> | null;
  /**
   * The agents each of its comments told of a mention, by the comment file's path: kept on the
   * comment, by this event's seq, until their Inboxes say they heard it (program#379).
   */
  readonly mentioned: ReadonlyMap<string, readonly Repo.AccountId[]>;
}

/** The most accounts one file's event tells (notify reads no more of a `tell`). */
const TELL_MAX = 20;
/** Of them, accounts told an earlier answer that hear a changed one: the rest go to whoever it asks. */
const ANSWER_TOLD = 15;

/**
 * Whom a diff tells, by issue file: each @name its body or a comment's names that it didn't before
 * (mention: an edit tells only whom it adds), each assignee added (assign), and a new comment's
 * issue's assignees and filer (comment). A close or a reopen (by the issue's project's schema's
 * closed value) tells:
 * - each assignee's confirmer, the first of whoever assigned them (record_assigned), the filer, and
 *   the parent's assignees in order that isn't that assignee: whoever handed out the work is the
 *   one waiting on it, and an assignee doesn't confirm their own work (goal_closed on a close,
 *   state_change on a reopen; one tell an account, however many assignees it confirms);
 * - on a close nobody holds, the filer (goal_closed): the goal was theirs, and with no assignee no
 *   confirmer would hear it;
 * - on a reopen, each assignee (state_change): the work is back with them.
 * A description edited tells its assignees, whose work it describes; an assignee taken off, or a
 * decision no longer asked, tells that account, so one undone before it's read is never heard of.
 * The first reason given an account is its own; the commit's author (the actor) is never told, so
 * whoever closed or reopened it hears nothing of their own act. Read before the diff is applied:
 * the live rows are what the files were.
 */
function tellsOf(
  sql: SqlStorage,
  files: readonly CodeRecordFile[],
  /** Issue files the diff moved (renamesOf): new path → old, compared with what the old was. */
  moved: ReadonlyMap<string, string>,
  people: RecordPeople.People,
  schemaOf: (project: string) => PassKeys,
): Map<string, FileTells> {
  interface Entry {
    readonly actor: Repo.AccountId | null;
    readonly tell: Map<number, Inbox.Reason>;
    readonly reach: Map<number, Issues.ReachChoice>;
    readonly own: Map<number, NotifyState.Change>;
    /** Told only by hooks' comments, which wait (IssuesReach.WAITS), so far. */
    readonly waiting: Set<number>;
    comments: number;
    change: NotifyState.Change;
    answer: FileTells["answer"];
    /** The actor is told too: a connected app acted as them. */
    mine: boolean;
    /** Whom a connected app answered as: told, though the answer is theirs. */
    through: Repo.AccountId | null;
    /** The agents a comment of it told of a mention, by the comment's path. */
    readonly mentioned: Map<string, Repo.AccountId[]>;
  }
  const out = new Map<string, Entry>();
  const entryOf = (path: string, actor: Repo.AccountId | null): Entry => {
    const had = out.get(path);
    if (had !== undefined) return had;
    const entry: Entry = {
      actor,
      tell: new Map(),
      reach: new Map(),
      own: new Map(),
      waiting: new Set(),
      comments: 0,
      change: NotifyState.UNCHANGED,
      answer: null,
      mine: false,
      through: null,
      mentioned: new Map(),
    };
    out.set(path, entry);
    return entry;
  };
  const gone = new Set(files.flatMap((f) => ("deleted" in f ? [f.path] : [])));
  const live = (path: string) =>
    RecordSql.selectFileRow(sql, "record_files", path);
  const prior = (path: string) => priorOf(sql, moved.get(path) ?? path);
  const accounts = (names: readonly string[]) =>
    names.flatMap((n) => {
      const a = people.account(n);
      return a === null ? [] : [a];
    });
  const firstOf = (v: unknown): string | null =>
    typeof v === "string"
      ? v
      : Array.isArray(v) && typeof v[0] === "string"
        ? v[0]
        : null;
  for (const f of files) {
    if (!("deleted" in f) && f.kind === "decision") {
      // A decision file: whom `for:` newly names (decision); its asker, and everyone told the answer
      // it had, when the answer or its reason changes or is taken back (answer); its asker when
      // someone else's feedback grew (comment). Never the one who did it.
      const was = prior(f.path);
      const by = f.changed_by ?? f.asked_by ?? null;
      const entry = entryOf(
        f.path,
        by === null ? null : people.who(by.author).accountId,
      );
      const { tell, own } = entry;
      const named = forOf(f.front);
      const had = new Set(forOf(frontOf(was?.front)));
      const [isDecided, wasDecided] = [
        decidedOf(f.front),
        decidedOf(frontOf(was?.front)),
      ];
      const asker = askerOf(f, was, people);
      // Compared by what the file says, not by whether the walk found the commit: one it didn't
      // (known: false) and finds later isn't a new answer.
      const given = AnswersOps.givenIn(f.front);
      const before = AnswersOps.givenIn(frontOf(was?.front));
      if (!AnswersOps.sameAnswer(f.front, frontOf(was?.front))) {
        const byId = AnswersOps.giverOf(sql, (f.decided_by ?? by)?.sha);
        const belief = AnswersOps.beliefIn(f.front);
        const askerGone = asker !== null && people.ended.has(asker);
        entry.answer = { given, byId, askerId: asker, askerGone, belief };
        const change = NotifyState.facet(
          "answer",
          AnswersOps.answerFacet(
            before,
            AnswersOps.giverOf(sql, was?.decided_sha),
            belief !== null,
          ),
          AnswersOps.answerFacet(given, byId, belief !== null),
        );
        for (const id of [
          ...(asker === null || askerGone ? [] : [asker]),
          ...AnswersOps.toldOf(sql, f, ANSWER_TOLD),
        ]) {
          tell.set(id, "answer");
          own.set(id, change);
          // It's what they're waiting for, or building on: an agent that's asleep is woken for it.
          entry.reach.set(id, "now");
        }
      }
      for (const name of new Set([...named, ...had])) {
        const id = people.account(name);
        if (id === null) continue;
        const asked = named.includes(name) && !isDecided;
        const wasAsked = had.has(name) && !wasDecided;
        if (asked !== wasAsked)
          own.set(
            id,
            NotifyState.both(
              own.get(id) ?? NotifyState.UNCHANGED,
              NotifyState.flag("asked", wasAsked, asked),
            ),
          );
        if ((asked !== wasAsked || !had.has(name)) && !tell.has(id))
          tell.set(id, "decision");
      }
      if (was !== undefined && isDecided !== wasDecided)
        entry.change = NotifyState.facet(
          "state",
          wasDecided ? "decided" : "open",
          isDecided ? "decided" : "open",
        );
      // Answered from a connected app: said to everyone told, and to the one it answered as, who is
      // otherwise never told of their own act, so an answer they didn't give is noticed. One taken
      // back, or given again on the page, takes both facets with it.
      const through = isDecided
        ? appAnswerOf(sql, f.decided_by?.sha)
        : undefined;
      const throughBefore = wasDecided
        ? appAnswerOf(sql, was?.decided_sha)
        : undefined;
      if (through?.app !== throughBefore?.app)
        entry.change = NotifyState.both(
          entry.change,
          NotifyState.facet(
            "through",
            throughBefore?.app ?? "",
            through?.app ?? "",
          ),
        );
      const as = through?.as ?? throughBefore?.as;
      if (as !== undefined) {
        const said =
          through === undefined ? "" : (firstOf(f.front["decided"]) ?? "");
        const prior =
          throughBefore?.as !== as
            ? ""
            : (firstOf(frontOf(was?.front)?.["decided"]) ?? "");
        if (said !== prior) {
          own.set(
            as,
            NotifyState.both(
              own.get(as) ?? NotifyState.UNCHANGED,
              NotifyState.facet("answered", prior, said),
            ),
          );
          if (said !== "") {
            tell.set(as, "decision");
            entry.mine = as === entry.actor;
            entry.through = as;
          }
        }
      }
      if (f.feedback_added === true)
        entry.change = NotifyState.both(
          entry.change,
          NotifyState.facet("feedback", "", f.changed_by?.sha ?? "added"),
        );
      if (asker !== null && !tell.has(asker) && f.feedback_added === true)
        tell.set(asker, "comment");
      continue;
    }
    if ("deleted" in f) {
      // A comment taken back: its issue's people hear nothing of one they hadn't heard.
      const was = prior(f.path);
      const on = was?.kind === "comment" ? was.issue : null;
      if (on === null || gone.has(on)) continue;
      const row = live(on);
      if (row === undefined) continue;
      const entry = entryOf(on, null);
      entry.comments -= 1;
      const filer = parseWho(row.added_by)?.accountId ?? null;
      for (const id of [
        ...accounts(assigneesOf(frontOf(row.front))),
        ...(filer === null ? [] : [filer]),
      ])
        if (!entry.tell.has(id)) entry.tell.set(id, "comment");
      continue;
    }
    if (f.kind !== "issue" && f.kind !== "comment") continue;
    const subject = f.kind === "issue" ? f.path : f.issue;
    if (subject === undefined) continue;
    const actor =
      f.changed_by === undefined || f.changed_by === null
        ? null
        : people.who(f.changed_by.author).accountId;
    const entry = entryOf(subject, actor);
    // A hook's comment waits for each agent's next pause, until something else is told with it.
    const waits =
      f.kind === "comment" &&
      IssuesReach.waitsFor(RecordSql.selectCommentReach(sql, f.path));
    const tell = (ids: readonly number[], reason: Inbox.Reason) => {
      for (const id of ids) {
        if (!waits && entry.waiting.delete(id)) entry.reach.delete(id);
        if (entry.tell.has(id)) continue;
        entry.tell.set(id, reason);
        if (!waits) continue;
        entry.waiting.add(id);
        entry.reach.set(id, "send");
      }
    };
    const was = prior(f.path);
    const before = new Set(mentionsOf(was?.body ?? ""));
    const named = accounts(mentionsOf(f.body).filter((n) => !before.has(n)));
    tell(named, "mention");
    if (f.kind === "comment") {
      const agents = named.filter(
        (id) => isAgentId(id) && entry.tell.get(id) === "mention",
      );
      if (agents.length > 0) entry.mentioned.set(f.path, agents);
    }
    const issueRow = f.kind === "issue" ? was : live(subject);
    const issueFront = f.kind === "issue" ? f.front : frontOf(issueRow?.front);
    const filer = parseWho(issueRow?.added_by ?? null)?.accountId ?? null;
    const holders = accounts(assigneesOf(issueFront));
    if (f.kind === "issue") {
      const had = new Set(assigneesOf(frontOf(was?.front)));
      const assigned = accounts(
        assigneesOf(f.front).filter((n) => !had.has(n)),
      );
      const dropped = accounts([...had]).filter((id) => !holders.includes(id));
      tell([...assigned, ...dropped], "assign");
      for (const id of assigned)
        entry.own.set(id, NotifyState.flag("assigned", false, true));
      for (const id of dropped)
        entry.own.set(id, NotifyState.flag("assigned", true, false));
      if (was !== undefined && was.body !== f.body) {
        entry.change = NotifyState.both(
          entry.change,
          NotifyState.textFacet("body", was.body, f.body),
        );
        tell(holders, "assign");
      }
      const k = schemaOf(f.project);
      const closedOf = (front: Record_.Front | undefined) =>
        k.closed !== null &&
        front !== undefined &&
        firstOf(front[k.key]) === k.closed;
      const [isClosed, wasClosed] = [
        closedOf(f.front),
        closedOf(frontOf(was?.front)),
      ];
      if (was !== undefined && isClosed !== wasClosed) {
        entry.change = NotifyState.both(
          entry.change,
          NotifyState.facet(
            "state",
            wasClosed ? "closed" : "open",
            isClosed ? "closed" : "open",
          ),
        );
        const written = firstOf(f.front[k.parent]);
        const parentPath =
          written === null ? null : parentIn(sql, f.path, written);
        const parentAssignees =
          parentPath === null
            ? []
            : accounts(assigneesOf(frontOf(live(parentPath)?.front)));
        const assignedBy = RecordSql.selectAssignedBy(sql, f.path);
        const reason = isClosed ? "goal_closed" : "state_change";
        for (const name of assigneesOf(f.front)) {
          const a = people.account(name);
          if (a === null) continue;
          const by = assignedBy.get(name);
          const confirmer = [
            ...(by === undefined ? [] : [by]),
            ...(filer === null ? [] : [filer]),
            ...parentAssignees,
          ].find((c) => c !== a);
          if (confirmer !== undefined) tell([confirmer], reason);
        }
        // Nobody holds it: a close tells its filer, whose goal it was.
        if (isClosed && holders.length === 0 && filer !== null)
          tell([filer], "goal_closed");
        // A reopen hands the work back: each assignee hears it.
        if (!isClosed) tell(holders, "state_change");
      }
    } else if (was === undefined) {
      // A moved issue's comments come with it: no one wrote them now.
      if (!moved.has(subject)) entry.comments += 1;
      tell([...holders, ...(filer === null ? [] : [filer])], "comment");
      // A comment githost wrote: how each agent it mentions hears it, as judged then.
      for (const [id, c] of IssuesReach.choicesOf(
        RecordSql.selectCommentReach(sql, f.path),
      ))
        entry.reach.set(id, c);
    }
  }
  const result = new Map<string, FileTells>();
  for (const [path, e] of out) {
    // An answer goes to whoever asked even when its commit names them as its author, if someone else
    // pushed it: the author is only what the commit says.
    const giver = e.answer?.byId ?? null;
    const forged =
      e.actor !== null &&
      giver !== null &&
      giver !== e.actor &&
      e.tell.get(e.actor) === "answer";
    if (giver !== null && giver !== e.through) e.tell.delete(giver);
    const look =
      e.actor !== null && !forged && !e.mine && e.tell.delete(e.actor);
    const tell = [...e.tell].slice(0, TELL_MAX).map(([accountId, reason]) => {
      const reach = e.reach.get(accountId);
      return {
        accountId,
        reason,
        ...(reach === undefined ? {} : { reach }),
        ...(e.mine && accountId === e.actor ? { mine: true as const } : {}),
      };
    });
    if (tell.length > 0 || look || e.answer !== null)
      result.set(path, {
        actor: e.actor,
        tell,
        comments: e.comments,
        change: e.change,
        own: e.own,
        look,
        answer: e.answer,
        mentioned: e.mentioned,
      });
  }
  return result;
}

/**
 * `next`: a column whose top card changed tells the new top's assignees and the old top's (if it's
 * still an issue), each under that card's own subject, after whatever else its event tells. A top
 * the diff only moved to a new path is the same card: it tells no one. The
 * actor is the diff's first author; never told. Bounded by NEXT_PROJECTS boards.
 */
function nextTells(
  sql: SqlStorage,
  tells: Map<string, FileTells>,
  before: ReadonlyMap<string, readonly { readonly path: string }[]>,
  after: ReadonlyMap<
    string,
    readonly { readonly path: string; readonly front: string }[]
  >,
  files: readonly CodeRecordFile[],
  people: RecordPeople.People,
  /** Issue files the diff moved (renamesOf): new path → old. */
  moved: ReadonlyMap<string, string>,
): void {
  let actor: Repo.AccountId | null = null;
  for (const f of files)
    if (
      !("deleted" in f) &&
      f.changed_by !== undefined &&
      f.changed_by !== null
    ) {
      actor = people.who(f.changed_by.author).accountId;
      break;
    }
  const add = (path: string, top: boolean) => {
    const row = RecordSql.selectFileRow(sql, "record_files", path);
    if (row === undefined || row.kind !== "issue") return;
    const ids = assigneesOf(frontOf(row.front)).flatMap((n) => {
      const a = people.account(n);
      return a === null ? [] : [a];
    });
    if (ids.length === 0) return;
    const e: FileTells = tells.get(path) ?? {
      actor,
      tell: [],
      comments: 0,
      change: NotifyState.UNCHANGED,
      own: new Map(),
      look: false,
      answer: null,
      mentioned: new Map(),
    };
    const own = new Map(e.own);
    // A card that led one column and leads another now led all along.
    for (const id of ids) {
      const mine = own.get(id) ?? NotifyState.UNCHANGED;
      own.set(
        id,
        NotifyState.both(
          mine,
          NotifyState.flag(
            "top",
            !top || mine.was.top === "1",
            top || mine.now.top === "1",
          ),
        ),
      );
    }
    const had = new Set(e.tell.map((t) => t.accountId));
    const more = ids
      .filter((id) => !had.has(id) && id !== e.actor && id !== actor)
      .map((accountId) => ({ accountId, reason: "next" as const }));
    tells.set(path, {
      ...e,
      own,
      look: e.look || (e.actor !== null && ids.includes(e.actor)),
      // Their turn doesn't wait, though a hook's comment on the same card would have.
      tell: [
        ...e.tell.map((t) =>
          t.reach === "send" && ids.includes(t.accountId)
            ? { accountId: t.accountId, reason: t.reason }
            : t,
        ),
        ...more,
      ].slice(0, TELL_MAX),
    });
  };
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(key)?.[0]?.path;
    const is = after.get(key)?.[0]?.path;
    if (was === is) continue;
    // The top moved to a new path: the same card, not a new top. Whom the move assigned, tellsOf
    // already tells.
    if (is !== undefined && was !== undefined && moved.get(is) === was)
      continue;
    if (is !== undefined) add(is, true);
    if (was !== undefined) add(was, false);
  }
}

function finishIndex(sql: SqlStorage, i: CodeRecordIssues): void {
  RecordSql.metaSet(sql, "issues_cursor", undefined);
  RecordSql.metaSet(sql, "issues_build", undefined);
  RecordSql.metaSet(sql, "issues_build_sources", undefined);
  RecordSql.metaSet(sql, "issues_from", i.built_from);
  RecordSql.metaSet(sql, "issues_sig", i.sig);
  RecordSql.metaSet(sql, "issues_sources", JSON.stringify(i.sources));
}

/**
 * Fold the index's part of an answer in: a diff applied to the live files (and their history), or a
 * rebuild's page staged, the last page replacing the live files whole. Inside the pass's transaction.
 */
function applyIssues(
  context: Repo.Context,
  ask: CodeRecordIssuesAsk,
  i: CodeRecordIssues | null,
  people: RecordPeople.People,
  now: number,
  /** `next`'s boards and tops as the pass read them before its directory batch; else read here. */
  before?: NextBefore,
): void {
  const { sql } = context;
  const who = people.who;
  // Schemas may have changed since the last pass: parent keys are read again.
  parentKeys.delete(sql);
  if (i === null) {
    RecordSql.clearFiles(sql);
    clearIndexMeta(sql);
    RecordFeed.markedAll(sql, false, now);
    return;
  }
  if (i.mode === "diff") {
    // Read in the transaction: the pass may have just replaced the config (its issues folder).
    const schemaOf = schemasOf(sql);
    const next = before ?? nextBefore(sql, i, schemaOf);
    // Who is told, read before the rows change: what each file names that it didn't.
    // Moves first: a moved file is compared with what its old path was, for whom it tells and who
    // assigned whom. Reads record_files only, which nothing has changed yet.
    const moved = renamesOf(sql, i.files, i.built_from, now);
    const tells = tellsOf(sql, i.files, moved, people, schemaOf);
    // What happened to each issue, for webhooks and hooks: as each commit's pusher did it.
    const happened = RecordEvents.eventsOf(
      sql,
      i,
      moved,
      people,
      (path) => priorOf(sql, path),
      context.entity.defaultBranch,
      RecordSql.metaGet(sql, "issues_from") ?? null,
    );
    assignedByOf(sql, i.files, moved, who);
    // Read-your-writes across a diff that's behind: githost's own commit (record-writes note) may
    // have moved the branch past the tip this diff read, its row already in. Where that row differs
    // from what the diff read, it's newer: it stays, and stays noted, for the pass that reaches the
    // tip (as swapNext keeps one across a rebuild). A diff at the tip has read every commit: it wins.
    const tip = RefsSql.select(
      sql,
      "refs/heads/" + context.entity.defaultBranch,
    )?.oid;
    const newer = (f: CodeRecordFile): boolean =>
      tip !== i.built_from &&
      RecordSql.selectNotedWas(sql, f.path) !== undefined &&
      RecordSql.selectFileRow(sql, "record_files", f.path)?.oid !==
        ("deleted" in f ? undefined : "oid" in f ? f.oid : null);
    const kept = new Set(i.files.filter(newer).map((f) => f.path));
    // The decision feed's marks: each decision file the diff added, changed or deleted.
    const decisions: string[] = [];
    for (const f of i.files) {
      if (kept.has(f.path)) {
        RecordSql.setNotedWas(
          sql,
          f.path,
          "deleted" in f
            ? null
            : rowOf(sql, "record_files", f, i.built_from, who),
        );
        continue;
      }
      if ("deleted" in f) {
        if (
          RecordSql.selectFileRow(sql, "record_files", f.path)?.kind ===
          "decision"
        )
          decisions.push(f.path);
        RecordSql.deleteFile(sql, f.path);
      } else {
        if (f.kind === "decision") decisions.push(f.path);
        put(sql, "record_files", f, i.built_from, who, now);
      }
    }
    RecordFeed.marked(sql, decisions, now);
    RecordSql.settleParents(sql);
    // `next`: each board the diff can move, its tops before and after (one query a board).
    nextTells(
      sql,
      tells,
      next.tops,
      topsOf(sql, next.boards, 1),
      i.files,
      people,
      moved,
    );
    // The engine walks newest first; history is kept in the order it happened.
    for (const e of [...(i.history?.entries ?? [])].reverse())
      RecordSql.insertHistory(sql, e.subject, {
        sha: e.sha,
        at: e.at,
        author: who(e.author),
        changed: e.changed,
        body: e.body,
        comments: e.comments,
        created: e.created,
      });
    for (const f of i.files)
      if ("deleted" in f) AnswersOps.forgotten(sql, f, now);
    for (const [path, t] of tells) {
      const number = IssuesSql.selectFileNumber(sql, path) ?? null;
      const title =
        RecordSql.selectFileRow(sql, "record_files", path)?.title ?? path;
      const count = t.comments === 0 ? 0 : RecordSql.countComments(sql, path);
      const change =
        t.comments === 0
          ? t.change
          : NotifyState.both(
              t.change,
              NotifyState.facet(
                "comments",
                String(count - t.comments),
                String(count),
              ),
            );
      const told = new Set(t.tell.map((x) => x.accountId));
      if (t.answer !== null) {
        AnswersOps.answered(
          sql,
          { path, ...t.answer, toldIds: new Set(told) },
          now,
        );
        if (told.size === 0 && !t.look) continue;
      }
      const seq = RecordEvent.event(
        context,
        {
          type: "record.file_changed",
          // The commit's author, by id: an agent's owner isn't known here (inbox/actor-ref.ts).
          actor:
            t.actor === null ? null : { accountId: t.actor, ownerId: null },
          subject: { kind: "file", id: path },
          payload: {
            path,
            number,
            title,
            tell: t.tell.map((x) => ({
              accountId: x.accountId,
              reason: x.reason,
              ...(x.reach === undefined ? {} : { reach: x.reach }),
              ...(x.mine === undefined ? {} : { mine: true }),
            })),
            // What it changed, for notify's lines (notify-state.ts changesOf).
            change: NotifyState.payloadOf(change),
            own: Object.fromEntries(
              [...t.own]
                .filter(([id]) => told.has(id) || id === t.actor)
                .map(([id, c]) => [String(id), NotifyState.payloadOf(c)]),
            ),
            look: t.look,
            // A new comment: notify tells who commented before, a page at a time (notify-record.ts).
            commented: t.comments > 0,
          },
        },
        now,
        { act: Acts.NOBODY },
      );
      // Its comments' agents, each not heard yet until its Inbox says it heard this event.
      for (const [comment, agents] of t.mentioned) {
        const id = RecordSql.selectListed(sql, comment)?.comment_id ?? null;
        if (id !== null)
          IssuesSql.insertMentioned(
            sql,
            { kind: "issue-comment", id: String(id) },
            agents,
            seq,
          );
      }
    }
    RecordEvents.queue(sql, happened(), now);
    RecordSql.clearNoted(
      sql,
      i.files.filter((f) => !kept.has(f.path)).map((f) => f.path),
    );
    // After the files: one the diff just read has its own commits, and found leaves it alone.
    applyFound(sql, ask, i.found ?? {}, who);
    finishIndex(sql, i);
    return;
  }
  const sources = JSON.stringify(i.sources);
  // A later page that read other project branches than the first would mix two states: the
  // rebuild starts over from its first path.
  if (
    "cursor" in ask &&
    RecordSql.metaGet(sql, "issues_build_sources") !== sources
  ) {
    RecordSql.clearNext(sql);
    RecordSql.metaSet(sql, "issues_cursor", "");
    RecordSql.metaSet(sql, "issues_build", i.built_from);
    RecordSql.metaSet(sql, "issues_build_sources", sources);
    RecordSql.metaSet(sql, "issues_build_truncated", undefined);
    return;
  }
  if (!("cursor" in ask)) {
    RecordSql.clearNext(sql);
    RecordSql.metaSet(sql, "issues_build_truncated", undefined);
  }
  if (i.truncated) RecordSql.metaSet(sql, "issues_build_truncated", "1");
  for (const f of i.files)
    if (!("deleted" in f))
      put(sql, "record_files_next", f, i.built_from, who, now);
  if (i.next !== null) {
    RecordSql.metaSet(sql, "issues_cursor", i.next);
    RecordSql.metaSet(sql, "issues_build", i.built_from);
    RecordSql.metaSet(sql, "issues_build_sources", sources);
    return;
  }
  AnswersOps.rebuilt(
    sql,
    {
      whole: RecordSql.metaGet(sql, "issues_build_truncated") === undefined,
    },
    now,
  );
  RecordSql.swapNext(sql);
  // A new index: its files without an author are sought again, from the start.
  for (const k of ["seek_idle", "seek_found", "seek_after"] as const)
    RecordSql.metaSet(sql, k, undefined);
  RecordSql.settleParents(sql);
  RecordSql.pruneAssignedBy(sql);
  // The index is new whole: the feed compares every decision with what it told.
  RecordFeed.markedAll(sql, true, now);
  // A rebuild the engine cut short leaves files out that still exist: their history stays.
  if (RecordSql.metaGet(sql, "issues_build_truncated") === undefined)
    RecordSql.pruneHistory(sql);
  // swapNext settled the noted files the rebuild read; those githost wrote since stay noted.
  // Nothing was compared, so what the pushes since the last index did to issues raised no event.
  const from = RecordSql.metaGet(sql, "issues_from");
  if (from !== undefined && from !== i.built_from)
    PushHooksOps.unread(
      sql,
      {
        ref: HEADS + context.entity.defaultBranch,
        old: from,
        new: i.built_from,
      },
      now,
    );
  finishIndex(sql, i);
}

/**
 * githost's own commit to the default branch, read into the record before the write answers: the
 * pass the commit armed, run now (compute's engine 1, directory ≤ 2), so whoever wrote a decision's
 * answer, a question or a status reads it back at once, and tells others, without "no answer yet"
 * (product-head, from back-word's decide). A write the record notes itself (record-writes' note)
 * needn't. A failure leaves it to the armed pass, as a push's: the commit has landed either way.
 *
 * Waited on for SETTLE_MS at most: past it the write answers, and the pass runs on (its engine call
 * under the port's deadline), or the armed one does it. On a warm engine the pass takes well under a
 * second; on a cold or stuck one, waiting on it held every commit to program's default branch until
 * its caller gave up (githost.ai, 2026-12-16), though the commit had landed.
 */
async function settle(access: Repo.ContextAccess, now: number): Promise<void> {
  const pass = compute(access, now).then(
    () => true,
    (e: unknown) => {
      console.warn(
        "record: reading a write at once failed, left to the pass",
        e,
      );
      return true;
    },
  );
  const late = Promise.withResolvers<false>();
  const timer = setTimeout(() => {
    late.resolve(false);
  }, SETTLE_MS);
  const done = await Promise.race([pass, late.promise]);
  clearTimeout(timer);
  if (!done)
    console.warn(
      `record: reading a write at once took over ${String(SETTLE_MS)} ms; answered, the pass runs on`,
    );
}

/** How long a write waits to be read into the record before it answers anyway (settle). */
const SETTLE_MS = 3_000;

/** What a pass's ask is built from (issuesAsk): it changes whenever a pass applies. */
function indexBase(sql: SqlStorage): string {
  return JSON.stringify([
    RecordSql.metaGet(sql, "issues_from") ?? null,
    RecordSql.metaGet(sql, "issues_cursor") ?? null,
    RecordSql.metaGet(sql, "issues_build") ?? null,
    RecordSql.selectSummary(sql) === undefined,
  ]);
}

/**
 * record/compute: one pass. Engine 1, directory ≤ 2. A refusal (the engine's answer as a value) is
 * logged and stored as nothing; a transient failure throws, and the next ref update arms another.
 * Arms the next pass when a rebuild has pages left, the first build finished (its tips may be
 * behind), or the refs moved meanwhile.
 */
async function compute(access: Repo.ContextAccess, now: number): Promise<void> {
  const { context } = access;
  const { sql } = context;
  RecordSql.metaSet(sql, "armed", undefined);
  const g = RecordSql.gen(sql);
  const snap = RecordSql.metaGet(sql, "build_tips");
  const tips: Tips =
    snap === undefined ? currentTips(sql) : (JSON.parse(snap) as Tips);
  const head = HEADS + context.entity.defaultBranch;
  const ask = issuesAsk(sql, tips, head);
  // Where the index stood when this pass asked. The input gate opens across the engine's await, so
  // a write's settle and the armed pass can both be out at once; whichever applies second would
  // apply a diff from a base the first already moved (history twice, events and tells against the
  // rows the first one wrote). It drops its answer and arms a pass from where the index is now.
  const base = indexBase(sql);
  let raw: CodeRecordAnswer | null = null;
  if (tips.length > 0) {
    // A rebuild's later pages carry no summary, so no status document to render links for.
    const links =
      "cursor" in ask
        ? null
        : await statusLinks(context.ports.directory, context.entity);
    const answer = await context.ports.engine.code<
      CodeActions["record"]["answer"]
    >(await codeGrant(context, null), "record", {
      head,
      tips,
      issues: ask,
      places: placesKept(sql),
      links,
      ...("cursor" in ask ? { summary: false } : {}),
    } satisfies CodeActions["record"]["params"]);
    if (!answer.ok) {
      if (answer.status >= 500)
        throw new Error(
          `record/compute: the engine failed (${String(answer.status)}): ${answer.message}`,
        );
      console.info(`record/compute: refused: ${answer.message}`);
      // Refused at a later rebuild's pinned tips that are no longer the branches: unpin, and read
      // the branches as they are, once. A first build keeps its pin (unpinned, it would absorb
      // what was filed since untold), and nothing re-arms on a refusal at the current tips, so a
      // refusal that repeats waits for the next push rather than looping.
      if (
        snap !== undefined &&
        RecordSql.metaGet(sql, "issues_from") !== undefined &&
        snap !== JSON.stringify(currentTips(sql))
      )
        context.storage.transactionSync(() => {
          RecordSql.metaSet(sql, "build_tips", undefined);
          RecordSql.metaSet(sql, "issues_cursor", undefined);
          RecordSql.metaSet(sql, "issues_build", undefined);
          RecordSql.metaSet(sql, "issues_build_sources", undefined);
          RecordSql.metaSet(sql, "issues_build_truncated", undefined);
          RecordSql.clearNext(sql);
          arm(sql, now, now);
        });
      return;
    }
    raw = answer.value;
  }
  // `next`'s tops before the diff, read once: their assignees join the directory batch, and the top
  // of each is what applyIssues compares with.
  const schemaOf = schemasOf(sql);
  const next = nextBefore(
    sql,
    raw?.githost === true ? raw.issues : null,
    schemaOf,
  );
  const people: RecordPeople.People =
    raw === null
      ? {
          who: (a) => ({ accountId: null, name: a.name }),
          account: () => null,
          ended: new Set(),
          owner: null,
        }
      : await RecordPeople.people(
          context,
          emailsOf(raw),
          raw.githost === true ? namesOf(sql, raw.issues, next, schemaOf) : [],
          false,
          (found) =>
            raw.githost === true ? askersOf(sql, raw.issues, found) : [],
        );
  const who = people.who;
  const workers = new Set(
    raw === null
      ? []
      : emailsOf(raw).flatMap((email) => {
          const { accountId } = who({ name: "", email });
          return accountId !== null && isAgentId(accountId) ? [accountId] : [];
        }),
  );
  context.storage.transactionSync(() => {
    if (indexBase(sql) !== base) {
      console.info(
        "record/compute: another pass applied meanwhile; armed again",
      );
      arm(sql, now, now);
      return;
    }
    RecordSql.putWorkers(sql, [...workers], now);
    if (raw === null || raw.githost !== true) {
      // No branches, or no default branch: nothing to read. Kept as a row, so a read isn't pending.
      RecordSql.putSummary(sql, false, null, g, now);
      RecordSql.replaceProjects(sql, []);
      RecordSql.metaSet(sql, "places", undefined);
      RecordSql.clearFiles(sql);
      clearIndexMeta(sql);
      RecordFeed.markedAll(sql, false, now);
      RecordSql.metaSet(sql, "build_tips", undefined);
      // Read at pinned tips that are no longer the branches (the default branch renamed during a
      // rebuild), or the refs moved: look again at the branches as they are.
      if (
        (snap !== undefined &&
          JSON.stringify(tips) !== JSON.stringify(currentTips(sql))) ||
        RecordSql.gen(sql) !== g
      )
        arm(sql, now, now);
      return;
    }
    if ("config" in raw) {
      const { body, projects } = shape(raw, who);
      RecordSql.putSummary(sql, true, body, g, now);
      RecordSql.replaceProjects(sql, projects);
    }
    RecordSql.metaSet(sql, "places", JSON.stringify(raw.places));
    // A pass that replaced the config may have moved the issues folder: its tops are read anew.
    applyIssues(
      context,
      ask,
      raw.issues,
      people,
      now,
      "config" in raw ? undefined : next,
    );
    // Every rebuild reads one set of tips to its last page (pinned), so pushes meanwhile neither
    // restart it nor go untold: the pass after it diffs from the pinned tip to the branch's.
    const building = RecordSql.metaGet(sql, "issues_cursor") !== undefined;
    if (building && snap === undefined)
      RecordSql.metaSet(sql, "build_tips", JSON.stringify(tips));
    const caughtUp =
      building ||
      snap === undefined ||
      JSON.stringify(tips) === JSON.stringify(currentTips(sql));
    if (!building && snap !== undefined)
      RecordSql.metaSet(sql, "build_tips", undefined);
    if (building || !caughtUp || RecordSql.gen(sql) !== g) arm(sql, now, now);
    // Files still without an author: the next pass seeks more, a little later, behind other work.
    else if (seeking(sql)) arm(sql, now + Record_.COMPUTE_DELAY_MS, now);
  });
}

// ---- reads ----

function parseWho(json: string | null): Record_.Who | null {
  return json === null ? null : (JSON.parse(json) as Record_.Who);
}

function signedOf(
  sha: string | null,
  at: number | null,
  by: string | null,
): Record_.Signed | null {
  const author = parseWho(by);
  return sha === null || at === null || author === null
    ? null
    : { sha, at, author };
}

function fileOf(r: RecordSql.ListedRow): Record_.File {
  const added = signedOf(r.added_sha, r.added_at, r.added_by);
  const changed = signedOf(r.changed_sha, r.changed_at, r.changed_by);
  return {
    path: r.path,
    oid: r.oid,
    project: r.project,
    kind: r.kind,
    number: r.number,
    id: r.comment_id,
    issue: r.issue,
    title: r.title,
    front: RecordFeed.frontOf(r.front),
    state: r.state,
    branch: r.branch,
    diverged: r.diverged !== 0,
    added,
    changed,
    edited:
      r.added_sha !== null &&
      r.changed_sha !== null &&
      r.added_sha !== r.changed_sha,
    ...reachOf(r.comment_reach),
  };
}

function reachOf(stored: string | null): {
  readonly reach?: readonly Issues.ReachMark[];
} {
  const reach = IssuesReach.marksOf(stored);
  return reach.length > 0 ? { reach } : {};
}

/** Who pushed each decision's deciding commit, read once for a page of rows. */
function decidedPushes(
  sql: SqlStorage,
  rows: readonly RecordSql.ListedRow[],
): ReadonlyMap<string, ProvenanceSql.CommitPush> {
  return ProvenanceSql.selectCommitPushes(
    sql,
    rows.flatMap((r) => (r.decided_sha === null ? [] : [r.decided_sha])),
  );
}

/** A decision file's facts, as the summary and the file read both give them. */
function factsOf(
  r: RecordSql.ListedRow,
  pushes: ReadonlyMap<string, ProvenanceSql.CommitPush>,
): Record_.DecisionFacts {
  const signed = signedOf(r.decided_sha, r.decided_at, r.decided_by);
  const push = signed === null ? undefined : pushes.get(signed.sha);
  return {
    oid: r.oid,
    decided:
      signed === null
        ? null
        : {
            ...signed,
            pushedBy:
              push === undefined || push.agentId === null
                ? null
                : { accountId: push.agentId, ownerId: push.ownerId },
            app: push?.app ?? null,
          },
    known: r.known !== 0,
    feedback: signedOf(r.feedback_sha, r.feedback_at, r.feedback_by),
  };
}

function decisionOf(
  r: RecordSql.ListedRow,
  pushes: ReadonlyMap<string, ProvenanceSql.CommitPush>,
): Record_.Decision {
  return { ...fileOf(r), decision: factsOf(r, pushes) };
}

/** A front value as a list: a string is one item. */
function valuesOf(
  v: string | readonly string[] | undefined,
): readonly string[] {
  return v === undefined ? [] : typeof v === "string" ? [v] : v;
}

/** `login` as `for:` and `assignees:` name it: case aside, an "@" allowed. */
function namesLogin(name: string, login: string): boolean {
  return name.replace(/^@/, "").toLowerCase() === login.toLowerCase();
}

/**
 * An open decision waits on `viewer` when `for:` names them (or names nobody and they administer
 * the repository), or they asked it and someone has left feedback since.
 */
function waitsOn(d: Record_.Decision, viewer: Record_.Viewer): boolean {
  const asked = valuesOf(d.front["for"]);
  const named =
    asked.length === 0
      ? viewer.owner
      : viewer.login !== null &&
        asked.some(
          (name) => viewer.login !== null && namesLogin(name, viewer.login),
        );
  const asker = d.added?.author.accountId ?? null;
  return (
    named ||
    (d.decision.feedback !== null &&
      asker !== null &&
      asker === viewer.accountId)
  );
}

/** A page's decisions (Record_.Decisions): two pages of rows and a count, under `project`. */
function decisionsOf(
  sql: SqlStorage,
  project: string,
  viewer: Record_.Viewer,
): Record_.Decisions {
  const openRows = RecordSql.selectDecisions(
    sql,
    project,
    true,
    Record_.DECISIONS_OPEN,
  );
  const decidedRows = RecordSql.selectDecisions(
    sql,
    project,
    false,
    Record_.DECISIONS_DECIDED + 1,
  );
  const pushes = decidedPushes(sql, [...openRows, ...decidedRows]);
  const open = openRows.map((r) => decisionOf(r, pushes));
  const decided = decidedRows.map((r) => decisionOf(r, pushes));
  return {
    open,
    openTotal: RecordSql.countOpenDecisions(sql, project),
    forYou: open.filter((d) => waitsOn(d, viewer)),
    decided: decided.slice(0, Record_.DECISIONS_DECIDED),
    decidedMore: decided.length > Record_.DECISIONS_DECIDED,
  };
}

/** The viewer's open issues under `project` (Record_.Issues); none for an anonymous viewer. */
function assignedOf(
  sql: SqlStorage,
  project: string,
  viewer: Record_.Viewer,
): Record_.Issues {
  if (viewer.login === null) return { assigned: [], assignedMore: false };
  const rows = RecordSql.selectAssigned(
    sql,
    project,
    viewer.login,
    Record_.CLOSED_STATE,
    Record_.ASSIGNED + 1,
  );
  // Each issue read by its own project's schema: at most ASSIGNED rows, a schema read a project.
  const keys = new Map<string, Record_.IssueKeys>();
  const folder = issuesFolderOf(sql);
  const today = new Date().toISOString().slice(0, 10);
  const assigned = rows
    .slice(0, Record_.ASSIGNED)
    .map((r): Record_.AssignedIssue => {
      const file = fileOf(r);
      const k = keys.get(r.project) ?? issueKeysOf(sql, r.project, folder);
      keys.set(r.project, k);
      const text = (key: string): string | null => {
        const v = file.front[key];
        return typeof v === "string" && v !== "" ? v : null;
      };
      const due = text(k.due);
      return {
        ...file,
        column: text(k.state.key),
        due,
        // A due that isn't a date (`next week`) is never past: only YYYY-MM-DD compares as text.
        pastDue: due !== null && DATE.test(due) && due < today,
        rank: text(k.rank),
        comments: RecordSql.countComments(sql, r.path),
      };
    });
  return {
    assigned,
    assignedMore: rows.length > Record_.ASSIGNED,
  };
}

function fullOf(r: RecordSql.ListedRow): Record_.FileFull {
  return {
    ...fileOf(r),
    body: r.body,
    bodyTruncated: r.body_truncated !== 0,
  };
}

/** GET /record (?project=): the root's page or one project's. Fixed reads. */
/** Newest first, each commit once (a commit on two projects' branches counts once). */
function newestOnce(activity: readonly Record_.Activity[]): Record_.Activity[] {
  const seen = new Set<string>();
  const out: Record_.Activity[] = [];
  for (const a of [...activity].sort((x, y) => y.at - x.at)) {
    if (seen.has(a.sha)) continue;
    seen.add(a.sha);
    out.push(a);
  }
  return out;
}

/** What a pass read of `.githost/config` before any pass: nothing yet. */
const NO_CONFIG: Record_.Config = {
  status: [],
  plan: [],
  include: [],
  exclude: [],
  branch: null,
  issues: null,
  decisions: null,
};

/**
 * GET /record/transcripts: how the sessions working toward this repository's goals keep their
 * transcripts, as the last pass read `.githost/config` (a moment after the push that changed it).
 */
function transcripts(access: Repo.ContextAccess): Record_.Transcripts {
  const row = RecordSql.selectSummary(access.context.sql);
  const stored =
    row === undefined ? null : (JSON.parse(row.body) as Record_.Stored | null);
  return {
    days: stored?.transcriptDays ?? null,
    error: stored?.configError ?? null,
  };
}

/**
 * GET /record (?project=): the root's page or a project's. The for-you lines are an owner's to read
 * (a repository admin's, `viewer.owner`); everyone else's page has none.
 */
function summary(
  access: Repo.ContextAccess,
  project: string,
  viewer: Record_.Viewer,
): Record_.Summary {
  const { sql } = access.context;
  armOwed(sql);
  const row = RecordSql.selectSummary(sql);
  const stored: Record_.Stored | null =
    row === undefined || row.githost === 0
      ? null
      : (JSON.parse(row.body) as Record_.Stored);
  const here = RecordSql.selectProject(sql, project);
  if (project !== "" && here === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no project at ${project}`,
    });
  const children = RecordSql.selectChildren(
    sql,
    project,
    Record_.PAGE_PROJECTS,
  );
  const root = project === "";
  const config = stored?.config ?? NO_CONFIG;
  const within = (p: string | null): boolean =>
    root || p === project || (p?.startsWith(project + "/") ?? false);
  const branches = root ? (stored?.branches ?? []) : [];
  const branchesTotal = root ? (stored?.branchesTotal ?? 0) : 0;
  // A project page: its own work and its sub-projects', on any branch.
  const projectActivity = root
    ? []
    : newestOnce([
        ...(here?.activity ?? []),
        ...RecordSql.selectActivityBelow(sql, project),
      ]);
  return {
    pending: row === undefined,
    computedAt: row?.computed_at ?? null,
    config,
    ref: stored?.ref ?? null,
    builtFrom: stored?.builtFrom ?? null,
    configError: stored?.configError ?? null,
    configWarnings: stored?.configWarnings ?? [],
    status: root ? (stored?.status ?? null) : (here?.doc ?? null),
    plan: root ? (stored?.plan ?? null) : (here?.project.plan ?? null),
    projectsTruncated: stored?.projectsTruncated ?? false,
    notes: (stored?.notes ?? []).filter((n) => within(n.project)),
    branches,
    branchesTotal,
    branchesTruncated: branchesTotal > branches.length,
    activity: root ? (stored?.activity ?? []) : [],
    project:
      here === undefined
        ? null
        : { ...here.project, below: RecordSql.countBelow(sql, project) },
    projects: children.items,
    projectsTotal: children.total,
    workers: RecordSql.selectWorkers(sql),
    projectActivity: projectActivity.slice(0, Record_.PAGE_ACTIVITY),
    activityMore: projectActivity.length > Record_.PAGE_ACTIVITY,
    decisions:
      config.decisions === null ? null : decisionsOf(sql, project, viewer),
    issues: config.issues === null ? null : assignedOf(sql, project, viewer),
  };
}

/** GET /record/projects: a page of the projects at and below `under`. 404 for an unknown `under`. */
function projects(
  access: Repo.ContextAccess,
  under: string,
  after: string | null,
): Record_.ProjectList {
  const { sql } = access.context;
  armOwed(sql);
  if (under !== "" && RecordSql.selectProject(sql, under) === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no project at ${under}`,
    });
  const rows = RecordSql.selectProjects(
    sql,
    under,
    after,
    Record_.PROJECTS_PAGE + 1,
  );
  const items = rows.slice(0, Record_.PROJECTS_PAGE);
  const row = RecordSql.selectSummary(sql);
  const stored: Record_.Stored | null =
    row === undefined || row.githost === 0
      ? null
      : (JSON.parse(row.body) as Record_.Stored);
  return {
    projects: items,
    next:
      rows.length > Record_.PROJECTS_PAGE ? (items.at(-1)?.path ?? null) : null,
    truncated: stored?.projectsTruncated ?? false,
    workers: RecordSql.selectWorkers(sql),
    pending: row === undefined,
  };
}

/** GET /record/files: a page of issue or decision files under a project. */
function files(
  access: Repo.ContextAccess,
  q: Record_.FilesQuery,
): Record_.FilesPage {
  const sql = access.context.sql;
  const rows = RecordSql.selectFiles(
    sql,
    { ...q, limit: q.limit + 1 },
    Record_.CLOSED_STATE,
  );
  const items = rows.slice(0, q.limit).map(fileOf);
  return {
    items,
    next: rows.length > q.limit ? (items.at(-1)?.path ?? null) : null,
    counts: RecordSql.countFiles(
      sql,
      q.kind,
      q.project,
      Record_.CLOSED_STATE,
      q,
    ),
  };
}

/** GET /record/file?path=: a file, an issue's comments and history, a decision's facts. 404 when absent. */
function conversation(
  access: Repo.ContextAccess,
  path: string,
  role: Role,
  /** They hold a role here somebody gave them, rather than reading what's public. */
  inside = false,
): Record_.Conversation {
  const { sql } = access.context;
  armOwed(sql);
  const r = RecordSql.selectListed(sql, path);
  if (r === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no record file at ${path}`,
    });
  const comments =
    r.kind === "issue"
      ? RecordSql.selectComments(sql, path, Record_.PAGE_COMMENTS + 1)
      : [];
  return {
    file: fullOf(r),
    decision:
      r.kind === "decision" ? factsOf(r, decidedPushes(sql, [r])) : null,
    after: r.kind === "decision" ? AnswersOps.after(sql, r) : null,
    comments: comments.slice(0, Record_.PAGE_COMMENTS).map(fullOf),
    commentsMore: comments.length > Record_.PAGE_COMMENTS,
    // Counted only past a page: a page that isn't full is the whole thread.
    commentsTotal:
      comments.length > Record_.PAGE_COMMENTS
        ? RecordSql.countComments(sql, path)
        : comments.length,
    history: r.kind === "issue" ? RecordSql.selectHistory(sql, path) : [],
    ...(r.kind === "issue"
      ? familyOf(sql, r)
      : { parent: null, children: null, schema: null }),
    viewer: viewerOf(role, inside && r.kind === "issue"),
  };
}

/**
 * Every record write is a commit: contents:write. On an issue, githost also
 * commits for someone with a role here who can't (RecordNumbers.writerOf).
 */
function viewerOf(role: Role, has: boolean): Record_.ConversationViewer {
  const write = rank(role) >= rank("write");
  return {
    admin: role === "admin",
    write,
    comment: write || has,
    triage: write || (has && rank(role) >= rank("triage")),
  };
}

/** The keys `project`'s effective schema reads its issues by; the defaults without a pass. */
function issueKeysOf(
  sql: SqlStorage,
  project: string,
  folder: string | null,
): Record_.IssueKeys {
  const schema =
    folder === null ? null : RecordSchema.effectiveSchema(sql, project, folder);
  return {
    state: {
      key: schema?.state.key ?? "state",
      open:
        schema === null ? Record_.OPEN_STATE : (schema.state.values[0] ?? null),
      closed: schema?.state.closed ?? Record_.CLOSED_STATE,
    },
    due: schema?.due ?? "due",
    parent: schema?.parent ?? "parent",
    rank: schema?.rank ?? "rank",
  };
}

/** An issue file's parent and children (Record_.Children), by its project's schema's keys. */
function familyOf(
  sql: SqlStorage,
  r: RecordSql.ListedRow,
): Pick<Record_.Conversation, "parent" | "children" | "schema"> {
  const keys = issueKeysOf(sql, r.project, issuesFolderOf(sql));
  const stateKey = keys.state.key;
  const closedState = keys.state.closed;
  const dueKey = keys.due;
  const front = fileOf(r).front;
  const one = (v: string | readonly string[] | undefined): string | null =>
    typeof v === "string" && v !== "" ? v : null;
  const openOf = (state: string | null): "open" | "closed" =>
    state === closedState ? "closed" : "open";
  // The parent in use (the link from the file, else the path from the top: settleParents), as
  // children and subtrees key on it.
  const parentPath = r.parent;
  const parentRow =
    parentPath === null ? undefined : RecordSql.selectListed(sql, parentPath);
  const parent: Record_.ParentRef | null =
    parentPath === null
      ? null
      : parentRow === undefined || parentRow.kind !== "issue"
        ? {
            // In neither place: the value as written, never joined onto the file's folder.
            path: r.parent_written ?? parentPath,
            found: false,
            title: null,
            state: null,
            movedTo: movedTo(sql, parentPath),
          }
        : {
            path: parentPath,
            found: true,
            title: parentRow.title,
            state: openOf(one(fileOf(parentRow).front[stateKey])),
            movedTo: null,
          };
  const direct = RecordSql.selectChildIssues(sql, r.path, Record_.CHILDREN + 1);
  const subtree = RecordSql.selectSubtree(
    sql,
    r.path,
    stateKey,
    dueKey,
    // One more than the cap, and one for the root, which a cycle can bring back and is left out.
    Record_.SUBTREE_ROWS + 2,
  );
  const walked = subtree.slice(0, Record_.SUBTREE_ROWS);
  const counts: Record<string, number> = {};
  let closed = 0;
  for (const c of walked) {
    const k = c.state ?? "";
    counts[k] = (counts[k] ?? 0) + 1;
    if (openOf(c.state) === "closed") closed++;
  }
  const ownDue = one(front[dueKey]);
  const late =
    ownDue === null
      ? []
      : walked
          .filter(
            (c): c is typeof c & { readonly due: string } =>
              c.parent === r.path &&
              openOf(c.state) === "open" &&
              c.due !== null &&
              c.due > ownDue,
          )
          .sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));
  const titles = new Map(direct.map((d) => [d.path, d.title]));
  return {
    parent,
    schema: keys,
    children: {
      total: walked.length,
      incomplete: subtree.length > Record_.SUBTREE_ROWS,
      counts,
      closed,
      items: direct.slice(0, Record_.CHILDREN).map((d) => {
        const f = fileOf(d).front;
        const state = one(f[stateKey]);
        const assignees = f["assignees"];
        return {
          path: d.path,
          number: d.number,
          title: d.title,
          state: openOf(state),
          column: state,
          assignees:
            assignees === undefined
              ? []
              : typeof assignees === "string"
                ? [assignees]
                : assignees,
          due: one(f[dueKey]),
        };
      }),
      more: direct.length > Record_.CHILDREN,
      late: late.slice(0, Record_.LATE).map((c) => ({
        path: c.path,
        title: titles.get(c.path) ?? c.path,
        due: c.due,
      })),
      lateMore: late.length > Record_.LATE,
      stale: RecordSql.selectStaleChildren(
        sql,
        r.path,
        Record_.STALE_PATHS,
        Record_.SUBTREE_ROWS,
      ),
    },
  };
}

/** Where a dangling link's issue went: its moves followed (at most MOVES) to a file the index has. */
function movedTo(sql: SqlStorage, path: string): string | null {
  let at = path;
  for (let n = 0; n < Record_.MOVES; n++) {
    const next = RecordSql.selectRenamedTo(sql, at);
    if (next === undefined || next === path) return null;
    if (RecordSql.selectFileRow(sql, "record_files", next) !== undefined)
      return next;
    at = next;
  }
  return null;
}

/** A due date the record compares: YYYY-MM-DD. */
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The stored summary's issue folder; null without a pass or with issues turned off. */
function issuesFolderOf(sql: SqlStorage): string | null {
  const row = RecordSql.selectSummary(sql);
  if (row === undefined || row.githost === 0) return null;
  return (JSON.parse(row.body) as Record_.Stored).config.issues;
}

/**
 * Whether a new issue here belongs in a file: the repository has a `.githost/` directory, and its
 * config doesn't turn issue files off. That directory is the owner's yes. Without it this is an
 * ordinary repository, and an `issues/` folder of its own means nothing to a new issue.
 */
function keepsIssueFiles(sql: SqlStorage): boolean {
  if (issuesFolderOf(sql) === null) return false;
  const row = RecordSql.selectSummary(sql);
  return (
    row !== undefined &&
    (JSON.parse(row.body) as Record_.Stored).marked === true
  );
}

/**
 * The decisions folder githost files questions in, for those who can't push: null without a
 * `.githost/` directory (as for issues), or where the config turns decisions off.
 */
function questionsFolderOf(sql: SqlStorage): string | null {
  const row = RecordSql.selectSummary(sql);
  if (row === undefined || row.githost === 0) return null;
  const stored = JSON.parse(row.body) as Record_.Stored;
  return stored.marked === true ? stored.config.decisions : null;
}

/** Whether `path` is in `folder` of the root or of a project the record has (the engine's project_of). */
function inProjectFolder(
  sql: SqlStorage,
  path: string,
  folder: string,
): boolean {
  if (path.startsWith(folder + "/")) return true;
  const between = "/" + folder + "/";
  for (let i = path.indexOf(between); i > 0; i = path.indexOf(between, i + 1))
    if (RecordSql.selectProject(sql, path.slice(0, i)) !== undefined)
      return true;
  return false;
}

/**
 * Whether every one of `paths` is Markdown in an issue or a question folder the record knows: a
 * commit of only those changes no code (Refs.Write.standsFor).
 */
function changesNoCode(sql: SqlStorage, paths: readonly string[]): boolean {
  const folders = [issuesFolderOf(sql), questionsFolderOf(sql)].filter(
    (f) => f !== null && f !== "",
  );
  return paths.every(
    (p) =>
      p.endsWith(".md") &&
      folders.some((f) => f !== null && inProjectFolder(sql, p, f)),
  );
}

/** GET /record/board: 404 for a project the record doesn't have. */
function board(
  access: Repo.ContextAccess,
  project: string,
  due: string | null,
  now: number,
  /** A view's query, and the viewer's login for `@me`. */
  view: RecordBoard.View | null = null,
  /** Why the viewer can't move a card; null when they move none. */
  writes: RecordBoard.Writes | null = null,
  /** Whether they may push a path on the default branch. */
  pushes: ((path: string) => boolean) | null = null,
  /** One column's cards from an offset (an agent paging it), instead of every column's first page. */
  page: RecordBoard.Page | null = null,
): Record_.Board {
  const { sql } = access.context;
  if (project !== "" && RecordSql.selectProject(sql, project) === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no project at ${project}`,
    });
  const read = RecordBoard.readBoard(
    sql,
    project,
    due,
    issuesFolderOf(sql),
    now,
    view,
    writes,
    pushes,
    page,
  );
  // Pending while the index is behind the default branch's tip too, not only while it rebuilds: a
  // page drawn straight after a commit (a card moved) shows what that commit wrote until the index
  // reads it (old main's issuesBuilding || recordStale).
  const tip = RefsSql.select(
    sql,
    "refs/heads/" + access.context.entity.defaultBranch,
  )?.oid;
  const behind =
    read.builtFrom !== null && tip !== undefined && read.builtFrom !== tip;
  // A column is written in the issue folder's schema, which only a repository that keeps issue files
  // (a `.githost/` folder) reads: elsewhere Add column would write a file nothing reads (design-head).
  const columns = read.columnsEditable && keepsIssueFiles(sql);
  return {
    ...read,
    pending: read.pending || behind,
    columnsEditable: columns,
  };
}

/** The issue folder when the repository names none: the default's. */
const DEFAULT_ISSUES = "issues";

/** GET /record/schema: 404 for a project the record doesn't have. */
function schema(access: Repo.ContextAccess, project: string): Record_.Schema {
  const { sql } = access.context;
  if (project !== "" && RecordSql.selectProject(sql, project) === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no project at ${project}`,
    });
  const s = RecordSchema.effectiveSchema(
    sql,
    project,
    issuesFolderOf(sql) ?? DEFAULT_ISSUES,
  );
  return {
    project,
    source: s.source,
    text: s.text,
    writeTo: s.writeTo,
    state: s.state,
    rank: s.rank,
    parent: s.parent,
    due: s.due,
    start: s.start,
    sums: s.sums,
    warnings: s.warnings,
  };
}

/** GET /record/board?layout=list: a roadmap's list of the project's cards (record-list.ts). */
function list(
  access: Repo.ContextAccess,
  project: string,
  now: number,
  ask: RecordList.ListAsk,
): Record_.BoardList {
  const { sql } = access.context;
  if (project !== "" && RecordSql.selectProject(sql, project) === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no project at ${project}`,
    });
  return RecordList.readList(
    sql,
    project,
    issuesFolderOf(sql) ?? DEFAULT_ISSUES,
    now,
    ask,
  );
}

/** The issue files at `paths`: each one's title, and whether it's open by its project's schema. */
function titles(
  sql: SqlStorage,
  paths: readonly string[],
): {
  readonly path: string;
  readonly title: string;
  readonly open: boolean;
}[] {
  const schemas = schemasOf(sql);
  return RecordSql.selectIssueTitles(sql, paths).map((f) => {
    const { key, closed } = schemas(f.project);
    const state = RecordBoard.strings(RecordBoard.frontJson(f.front)[key])[0];
    return {
      path: f.path,
      title: f.title,
      open: closed === null || state !== closed,
    };
  });
}

/** GET /record/similar: open issue files with titles like `title` (closed by the root's schema). */
function similar(access: Repo.ContextAccess, title: string): Record_.Similar {
  const { sql } = access.context;
  const folder = issuesFolderOf(sql);
  const state =
    folder === null
      ? { key: "state", closed: null }
      : RecordSchema.effectiveSchema(sql, "", folder).state;
  return { items: RecordBoard.similar(sql, title, state).map(fileOf) };
}

export {
  settle,
  inProjectFolder,
  keepsIssueFiles,
  questionsFolderOf,
  changesNoCode,
  issueKeysOf,
  assigneesOf,
  frontOf,
  quietPaths,
  put,
  issuesFolderOf,
  board,
  schema,
  list,
  similar,
  titles,
  refsMoved,
  compute,
  summary,
  transcripts,
  projects,
  files,
  conversation,
  applyIssues,
};
