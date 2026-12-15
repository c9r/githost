// The record aspect's work: keeping the index of the repository's Markdown record current with
// its branches, and reading it.
//
// A branch update (RefsOps' one door) bumps the ref generation and arms record/compute
// COMPUTE_DELAY_MS later, coalesced by a mark. A compute makes one engine call (the record pass:
// the summary and the index's part), and at most two directory reads (the owner's login for the
// status documents' links, then authors' logins), and stores both in one transaction: cost 3,
// whatever the repository's size. The index is a diff from its
// last tip, or a rebuild one page per compute (a rebuild tells no one).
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
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import * as RecordEvent from "../events/record.ts";
import type * as Inbox from "../inbox/inbox.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as RecordBoard from "./record-board.ts";
import { configOf } from "./record-config.ts";
import * as RecordPeople from "./record-people.ts";
import * as RecordSchema from "./record-schema.ts";
import * as RecordSql from "./record-sql.ts";
import * as Record_ from "./record.ts";

const HEADS = "refs/heads/";
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";
/** An armed mark older than this lost its message: arming again replaces it. */
const ARM_STALE_MS = 60_000;

type Tips = [string, string][];
type Who = (a: RecordPeople.GitAuthor) => Record_.Who;
type PresentFile = Exclude<CodeRecordFile, { deleted: true }>;

// ---- keeping it current ----

/** Arm record/compute at `due` unless one is armed (a mark older than ARM_STALE_MS lost its message). */
function arm(sql: SqlStorage, due: number, now: number): void {
  const armed = RecordSql.metaGet(sql, "armed");
  if (armed !== undefined && Number(armed) > now - ARM_STALE_MS) return;
  RecordSql.metaSet(sql, "armed", String(due));
  QueueSql.enqueue(
    sql,
    { type: "record/compute" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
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
  return from !== undefined && sig !== undefined
    ? {
        from,
        sig,
        sources:
          sources === undefined
            ? {}
            : (JSON.parse(sources) as Record<string, string>),
      }
    : {};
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
    for (const f of raw.for_you) c(f.last);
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
      ref: raw.ref,
      builtFrom: raw.built_from,
      configError: "error" in parsed ? parsed.error : null,
      configWarnings: "error" in parsed ? [] : parsed.warnings,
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
      forYou: raw.for_you.map((f) => ({
        path: f.path,
        branch: f.branch,
        project: top(f.project),
        line: f.line,
        text: f.text,
        last: f.last === null ? null : commit(f.last),
      })),
    },
    projects: raw.projects.map((p) => ({
      project: {
        path: p.path,
        name: p.name,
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
function rowOf(
  sql: SqlStorage,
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
    oid: decision?.oid ?? null,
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
  };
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
  RecordSql.putFile(sql, table, rowOf(sql, f, builtFrom, who));
  if (
    f.kind === "issue" &&
    IssuesSql.selectFileNumber(sql, f.path) === undefined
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

/** Every name a diff's issue and comment files mention or assign, for the directory batch. */
function namesOf(sql: SqlStorage, i: CodeRecordIssues | null): string[] {
  if (i === null || i.mode !== "diff") return [];
  const out = new Set<string>();
  for (const f of i.files) {
    if (!("deleted" in f) && f.kind === "decision")
      for (const n of forOf(f.front)) out.add(n);
    if ("deleted" in f || (f.kind !== "issue" && f.kind !== "comment"))
      continue;
    for (const n of mentionsOf(f.body)) out.add(n);
    for (const n of assigneesOf(f.front)) out.add(n);
    // A new comment tells its issue's assignees.
    if (f.kind === "comment" && f.issue !== undefined)
      for (const n of assigneesOf(
        frontOf(RecordSql.selectFileRow(sql, "record_files", f.issue)?.front),
      ))
        out.add(n);
  }
  return [...out];
}

interface Told {
  readonly accountId: Repo.AccountId;
  readonly reason: Inbox.Reason;
  /** How a mentioned agent hears it, when a comment githost wrote chose (issues-reach.ts). */
  readonly reach?: Issues.ReachChoice;
}

/** The most accounts one file's event tells (notify reads no more of a `tell`). */
const TELL_MAX = 20;

/**
 * Whom a diff tells, by issue file: each @name its body or a comment's names that it didn't before
 * (mention: an edit tells only whom it adds), each assignee added (assign), a new comment's issue's
 * assignees and filer (comment), and a close or reopen's assignees and filer (state_change). The
 * first reason given an account is its own; the commit's author (the actor) is never told. Read
 * before the diff is applied: the live rows are what the files were.
 */
function tellsOf(
  sql: SqlStorage,
  files: readonly CodeRecordFile[],
  people: RecordPeople.People,
): Map<string, { actor: Repo.AccountId | null; tell: Told[] }> {
  const out = new Map<
    string,
    {
      actor: Repo.AccountId | null;
      tell: Map<number, Inbox.Reason>;
      reach: Map<number, Issues.ReachChoice>;
    }
  >();
  const live = (path: string) =>
    RecordSql.selectFileRow(sql, "record_files", path);
  // What a file was before this change: githost's own commit put its row in at once (noted), so
  // the row it replaced is what the change is compared with.
  const prior = (path: string) => {
    const noted = RecordSql.selectNotedWas(sql, path);
    return noted === undefined ? live(path) : (noted ?? undefined);
  };
  const accounts = (names: readonly string[]) =>
    names.flatMap((n) => {
      const a = people.account(n);
      return a === null ? [] : [a];
    });
  for (const f of files) {
    if (!("deleted" in f) && f.kind === "decision") {
      // A decision file: whom `for:` newly names (decision), and its asker when it's decided or
      // someone else's feedback grew (never the one who did it).
      const was = prior(f.path);
      const by = f.changed_by ?? f.asked_by ?? null;
      const tell = new Map<number, Inbox.Reason>();
      const had = new Set(forOf(frontOf(was?.front)));
      for (const id of accounts(forOf(f.front).filter((n) => !had.has(n))))
        if (!tell.has(id)) tell.set(id, "decision");
      const asker =
        (f.asked_by === undefined || f.asked_by === null
          ? parseWho(was?.added_by ?? null)
          : people.who(f.asked_by.author)
        )?.accountId ?? null;
      if (asker !== null && !tell.has(asker)) {
        // Decided by the file itself (`decided:`), not by whether the walk found the commit: one
        // it didn't (known: false) and finds later isn't a new decision.
        if (decidedOf(f.front) && !decidedOf(frontOf(was?.front)))
          tell.set(asker, "state_change");
        else if (f.feedback_added === true) tell.set(asker, "comment");
      }
      out.set(f.path, {
        actor: by === null ? null : people.who(by.author).accountId,
        tell,
        reach: new Map(),
      });
      continue;
    }
    if ("deleted" in f || (f.kind !== "issue" && f.kind !== "comment"))
      continue;
    const subject = f.kind === "issue" ? f.path : f.issue;
    if (subject === undefined) continue;
    const actor =
      f.changed_by === undefined || f.changed_by === null
        ? null
        : people.who(f.changed_by.author).accountId;
    let entry = out.get(subject);
    if (entry === undefined) {
      entry = { actor, tell: new Map(), reach: new Map() };
      out.set(subject, entry);
    }
    const tell = (ids: readonly number[], reason: Inbox.Reason) => {
      for (const id of ids) if (!entry.tell.has(id)) entry.tell.set(id, reason);
    };
    const was = prior(f.path);
    const before = new Set(mentionsOf(was?.body ?? ""));
    tell(accounts(mentionsOf(f.body).filter((n) => !before.has(n))), "mention");
    const issueRow = f.kind === "issue" ? was : live(subject);
    const issueFront = f.kind === "issue" ? f.front : frontOf(issueRow?.front);
    const filer = parseWho(issueRow?.added_by ?? null)?.accountId ?? null;
    const holders = accounts(assigneesOf(issueFront));
    if (f.kind === "issue") {
      const had = new Set(assigneesOf(frontOf(was?.front)));
      tell(accounts(assigneesOf(f.front).filter((n) => !had.has(n))), "assign");
      const state = f.front["state"];
      if (was !== undefined && typeof state === "string" && was.state !== state)
        tell([...holders, ...(filer === null ? [] : [filer])], "state_change");
    } else if (was === undefined) {
      tell([...holders, ...(filer === null ? [] : [filer])], "comment");
      // A comment githost wrote: how each agent it mentions hears it, as judged then.
      for (const [id, c] of IssuesReach.choicesOf(
        RecordSql.selectCommentReach(sql, f.path),
      ))
        entry.reach.set(id, c);
    }
  }
  const result = new Map<
    string,
    { actor: Repo.AccountId | null; tell: Told[] }
  >();
  for (const [path, e] of out) {
    if (e.actor !== null) e.tell.delete(e.actor);
    const tell = [...e.tell].slice(0, TELL_MAX).map(([accountId, reason]) => {
      const reach = e.reach.get(accountId);
      return reach === undefined
        ? { accountId, reason }
        : { accountId, reason, reach };
    });
    if (tell.length > 0) result.set(path, { actor: e.actor, tell });
  }
  return result;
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
): void {
  const { sql } = context;
  const who = people.who;
  if (i === null) {
    RecordSql.clearFiles(sql);
    clearIndexMeta(sql);
    return;
  }
  if (i.mode === "diff") {
    // Who is told, read before the rows change: what each file names that it didn't.
    const tells = tellsOf(sql, i.files, people);
    for (const f of i.files) {
      if ("deleted" in f) RecordSql.deleteFile(sql, f.path);
      else put(sql, "record_files", f, i.built_from, who, now);
    }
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
    for (const [path, t] of tells) {
      const number = IssuesSql.selectFileNumber(sql, path) ?? null;
      const title =
        RecordSql.selectFileRow(sql, "record_files", path)?.title ?? path;
      RecordEvent.event(
        context,
        {
          type: "record.file_changed",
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
            })),
          },
        },
        now,
        { act: Acts.NOBODY },
      );
    }
    RecordSql.clearNoted(
      sql,
      i.files.map((f) => f.path),
    );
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
  RecordSql.swapNext(sql);
  // A rebuild the engine cut short leaves files out that still exist: their history stays.
  if (RecordSql.metaGet(sql, "issues_build_truncated") === undefined)
    RecordSql.pruneHistory(sql);
  RecordSql.clearNoted(sql, "all");
  finishIndex(sql, i);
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
  const people: RecordPeople.People =
    raw === null
      ? { who: (a) => ({ accountId: null, name: a.name }), account: () => null }
      : await RecordPeople.people(
          context,
          emailsOf(raw),
          raw.githost === true ? namesOf(sql, raw.issues) : [],
        );
  const who = people.who;
  context.storage.transactionSync(() => {
    if (raw === null || raw.githost !== true) {
      // No branches, or no default branch: nothing to read. Kept as a row, so a read isn't pending.
      RecordSql.putSummary(sql, false, null, g, now);
      RecordSql.replaceProjects(sql, []);
      RecordSql.metaSet(sql, "places", undefined);
      RecordSql.clearFiles(sql);
      clearIndexMeta(sql);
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
    applyIssues(context, ask, raw.issues, people, now);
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
    project: r.project,
    kind: r.kind,
    number: r.number,
    id: r.comment_id,
    issue: r.issue,
    title: r.title,
    front: JSON.parse(r.front) as Record_.Front,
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

/** A decision file's facts, as the summary and the file read both give them. */
function factsOf(r: RecordSql.ListedRow): Record_.DecisionFacts {
  return {
    oid: r.oid,
    decided: signedOf(r.decided_sha, r.decided_at, r.decided_by),
    known: r.known !== 0,
    feedback: signedOf(r.feedback_sha, r.feedback_at, r.feedback_by),
  };
}

function decisionOf(r: RecordSql.ListedRow): Record_.Decision {
  return { ...fileOf(r), decision: factsOf(r) };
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
  const open = RecordSql.selectDecisions(
    sql,
    project,
    true,
    Record_.DECISIONS_OPEN,
  ).map(decisionOf);
  const decided = RecordSql.selectDecisions(
    sql,
    project,
    false,
    Record_.DECISIONS_DECIDED + 1,
  ).map(decisionOf);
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
  if (viewer.login === null) return { forYou: [], forYouMore: false };
  const rows = RecordSql.selectAssigned(
    sql,
    project,
    viewer.login,
    Record_.CLOSED_STATE,
    Record_.ASSIGNED + 1,
  );
  return {
    forYou: rows.slice(0, Record_.ASSIGNED).map(fileOf),
    forYouMore: rows.length > Record_.ASSIGNED,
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
 * GET /record (?project=): the root's page or a project's. The for-you lines are an owner's to read
 * (a repository admin's, `viewer.owner`); everyone else's page has none.
 */
function summary(
  access: Repo.ContextAccess,
  project: string,
  viewer: Record_.Viewer,
): Record_.Summary {
  const { sql } = access.context;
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
    forYou: viewer.owner
      ? (stored?.forYou ?? []).filter((f) => within(f.project))
      : [],
    project:
      here === undefined
        ? null
        : { ...here.project, below: RecordSql.countBelow(sql, project) },
    projects: children.items,
    projectsTotal: children.total,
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
    pending: row === undefined,
  };
}

/** GET /record/files: a page of issue or decision files under a project. */
function files(
  access: Repo.ContextAccess,
  q: Record_.FilesQuery,
): Record_.FilesPage {
  const rows = RecordSql.selectFiles(access.context.sql, {
    ...q,
    limit: q.limit + 1,
  });
  const items = rows.slice(0, q.limit).map(fileOf);
  return {
    items,
    next: rows.length > q.limit ? (items.at(-1)?.path ?? null) : null,
  };
}

/** GET /record/file?path=: a file, an issue's comments and history, a decision's facts. 404 when absent. */
function conversation(
  access: Repo.ContextAccess,
  path: string,
): Record_.Conversation {
  const { sql } = access.context;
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
    decision: r.kind === "decision" ? factsOf(r) : null,
    comments: comments.slice(0, Record_.PAGE_COMMENTS).map(fullOf),
    commentsMore: comments.length > Record_.PAGE_COMMENTS,
    history: r.kind === "issue" ? RecordSql.selectHistory(sql, path) : [],
  };
}

/** The stored summary's issue folder; null without a pass or with issues turned off. */
function issuesFolderOf(sql: SqlStorage): string | null {
  const row = RecordSql.selectSummary(sql);
  if (row === undefined || row.githost === 0) return null;
  return (JSON.parse(row.body) as Record_.Stored).config.issues;
}

/** GET /record/board: 404 for a project the record doesn't have. */
function board(
  access: Repo.ContextAccess,
  project: string,
  due: string | null,
  now: number,
  /** A view's query, and the viewer's login for `@me`. */
  view: { readonly q: string; readonly me: string | undefined } | null = null,
): Record_.Board {
  const { sql } = access.context;
  if (project !== "" && RecordSql.selectProject(sql, project) === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no project at ${project}`,
    });
  return RecordBoard.readBoard(
    sql,
    project,
    due,
    issuesFolderOf(sql),
    now,
    view,
  );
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
  put,
  issuesFolderOf,
  board,
  similar,
  refsMoved,
  compute,
  summary,
  projects,
  files,
  conversation,
  applyIssues,
};
