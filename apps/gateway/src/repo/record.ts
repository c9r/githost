// The record summary (docs/api/record.md "Projects, statuses and plans"): a repository's status,
// projects, branches, notes, activity and "for you" lines, in one Repo DO read. Every repository has
// one: its parts are found by convention (CONVENTION below: any directory holding a STATUS.md or
// PLAN.md is a project, issues in `issues/`, decisions in `decisions/`), and `.githost/config`
// (crates/engine/src/config.rs) only overrides, key by key (`issues: []` turns a part off). The engine computes it (crates/engine/
// src/record.rs) from the alarm after ref updates, coalesced: the first update arms the pass
// RECORD_DELAY_MS ahead and later ones ride along, so a burst of pushes costs one compute and the
// summary trails a push by seconds. A compute is 1 engine call + ≤1 D1 query (the authors'
// accounts), whatever the repository's size, on an alarm turn of its own (repo.ts alarm()); a read
// is DO SQL only.
//
// Authors are commit authors, never the pusher (on a mirror the pusher is the sync identity).
// An author's login is a claim read from the email, as on GitHub: display only, never access.
import type { SqlStorage } from "@cloudflare/workers-types";
import { codeJson } from "../code/engine";
import { readmeLinks } from "../code/routes";
import { nextNumber } from "../issues/store";
import { syncDecisionFeed } from "./record-feed";
import {
  clearWas,
  type Notes,
  noteWas,
  notifyAfter,
  notifyBefore,
} from "./record-notify";
import { repoIdentity } from "../events/emit";
import { configuredOrigin, type Env } from "../env";
import { emailLogin } from "../pulls/people";
import {
  columnDetails,
  type ColumnDetails,
  effectiveSchema,
  type IssueSchema,
  SCHEMA_NAMES,
  resolveParent,
} from "./issue-schema";
import type { AccountRef } from "../directory/directory";
import { lookupAccounts } from "../registry-client";
import {
  type Choices,
  marksOf,
  type ReachMark,
  storedReach,
} from "../issues/reach";

/** How long after a ref update the summary is computed (later updates in the window ride along). */
export const RECORD_DELAY_MS = 1500;

export type Who = {
  login: string | null;
  name: string;
  email: string;
  kind: "agent" | "user" | "unknown";
  owner: string | null;
};
export type Commit = {
  sha: string;
  subject: string;
  date: string;
  author: Who;
  merge?: true;
};
/**
 * An activity row: a commit, the branch it's labeled with, and the deepest project holding all
 * its work ("" for the root; a merge: what it brought in). docs/api/record.md "Activity's project".
 */
export type Activity = Commit & { branch: string; project: string };
export type Plan = { path: string; heading: string };
/**
 * A project: a directory holding a status or plan file (STATUS.md or PLAN.md, or the names
 * .githost/config gives), the root's path being "". `parent` is the nearest project above ("" for a top project, null for the root).
 */
export type Project = {
  path: string;
  name: string;
  parent: string | null;
  /** Its status file (the first `status:` name it has), or null. */
  status_path: string | null;
  status_line: string | null;
  /** Its plan file (the first `plan:` name it has), or null. */
  plan: Plan | null;
  /** Its newest work: non-merge commits touching it (deepest project wins), on the default branch or its branch. */
  last: Commit | null;
  authors: Who[];
  branch: {
    name: string;
    sha: string;
    ahead: number;
    behind: number;
    capped: boolean;
    ahead_capped: boolean;
    behind_capped: boolean;
    last: Commit;
    status_line: string | null;
  } | null;
  /** How many projects are below it, at any depth. */
  below: number;
};
/** A line under a "For you" heading (or "For the owner", as older files say) in a status or plan file. */
export type ForYou = {
  path: string;
  branch: string;
  project: string | null;
  line: number;
  text: string;
  last: Commit | null;
};
/** `.githost/config` as githost read it (empty: no key, or a config that doesn't parse). */
export type Config = {
  status: string[];
  plan: string[];
  include: string[];
  exclude: string[];
  branch: string | null;
  /** The issues and decisions folders (`issues:`, `decisions:`, the first of each), or null. */
  issues: string | null;
  decisions: string | null;
};
export type RecordSummary = {
  config: Config;
  /** Why the config couldn't be read (its line), or null. */
  config_error: string | null;
  /** What the config has that githost ignores (an old form, say). */
  config_warnings: string[];
  ref: string | null;
  built_from: string | null;
  computed_at: number | null;
  /** True until the first summary is computed (it is on its way): everything else is empty. */
  pending: boolean;
  /** The project this page is about: the root's ("" — null when the root holds no status or plan file) or `?project=`'s. */
  project: Project | null;
  /** The page's status document: the root's, or the project's (from its branch when it has one; ≤ 16 KiB, markdown null past the record's total). */
  status: StatusDoc | null;
  /** The page's plan file. */
  plan: Plan | null;
  /** The page's sub-projects (the nearest projects below it), active first, at most PAGE_PROJECTS. */
  projects: Project[];
  projects_total: number;
  /** Detection stopped at its cap (500 projects): some directories aren't listed. */
  projects_truncated: boolean;
  /** Recent notes (Markdown that isn't a status file) on the default branch, in the page's project and below. */
  notes: {
    path: string;
    project: string | null;
    heading: string;
    last: Commit;
  }[];
  /** Branches (the root page only). */
  branches: {
    name: string;
    sha: string;
    ahead: number;
    behind: number;
    capped: boolean;
    ahead_capped: boolean;
    behind_capped: boolean;
    last: Commit;
  }[];
  branches_total: number;
  branches_truncated: boolean;
  /** The root: recent commits across branches. A project: its work and its sub-projects', on any branch. */
  activity: Activity[];
  /** A project page: it has more commits than PAGE_ACTIVITY (the rest are in its git log). */
  activity_more: boolean;
  for_you: ForYou[];
  /** Decision files (`decisions:` in .githost/config; docs/API.md "Decisions"), in the page's project and below; null without `decisions:`. */
  decisions: Decisions | null;
  /** The issue index's part for this viewer (`issues:` in .githost/config); null without `issues:`. */
  issues: Issues | null;
};

/** Open issues assigned to the viewer, in the page's project and below, newest first, at most ASSIGNED; `for_you_more` past them. */
export type Issues = { for_you: Card[]; for_you_more: boolean };

/** Who decided: the commit that set `decided:` and, where githost witnessed it, who pushed that commit. */
export type DecidedBy = {
  sha: string;
  at: string;
  author: Who;
  pusher: { login: string; kind: string; at: string } | null;
};
export type Decision = {
  path: string;
  project: string;
  title: string;
  options: string[];
  recommend: string | null;
  for: string[];
  decided: string | null;
  reported: boolean;
  updated: string;
  /** Null while open, or when the engine's walks didn't reach the commit that decided (`known` false). */
  decided_by: DecidedBy | null;
  known: boolean;
  /** Who asked: the author of the commit that added the file; null when the engine's walks didn't reach it. */
  asked_by: Asker | null;
  /** Feedback from someone other than the asker: the author of the commit that added text under "## Feedback" since the asker last changed the file; null when there's none, or once decided. */
  feedback: Asker | null;
};
/** A commit's author, as a decision names who asked and who left feedback. */
export type Asker = {
  /** The account the author's email claims (`<login>@agents.invalid`, a noreply or githost address); null when it claims none. */
  login: string | null;
  /** The commit's author name. */
  name: string;
  /** The commit's author time. */
  at: string;
  /** Who pushed the commit, when that isn't the author (a mirror pushes everyone's commits as itself); null otherwise or when githost didn't see the push. */
  pushed_by: string | null;
};
export type Decisions = {
  /** Open decisions, newest first, at most DECISIONS_OPEN. */
  open: Decision[];
  open_total: number;
  /** Open decisions waiting on this viewer: they're asked to decide (`for` names them, or names nobody and they administer the repository), or they asked it and it has feedback. */
  for_you: Decision[];
  /** Decided, most recently first, at most DECISIONS_DECIDED; `decided_more` past them. */
  decided: Decision[];
  decided_more: boolean;
  /** The page's own decision folder's README; null without one. */
  description: Description | null;
};
/** GET /api/repos/:repo/decisions/<path>: one decision, its file's blob and body, and whether this viewer may decide it. */
export type DecisionPage = Decision & {
  oid: string;
  body: string;
  body_truncated: boolean;
  built_from: string | null;
  viewer: { can_decide: boolean; reason: "not_asked" | "no_write" | null };
};

export type StatusDoc = {
  path: string;
  branch: string;
  markdown: string | null;
  /**
   * `markdown` rendered as the README is (sanitized, relative links resolved at its branch), at
   * the push's pass: null with `markdown` null, and on a summary from before it was rendered.
   */
  html?: string | undefined;
  truncated: boolean;
  /** The file's size in bytes when it's over the 1 MiB the record reads (markdown null): it's there, too large to show. */
  too_large?: number | undefined;
  last: Commit | null;
};

/** Who reads a page: their login (undefined: anonymous) and whether they administer the repository. */
export type Viewer = { login: string | undefined; owner: boolean };

/** Sub-projects on a page, and commits in a project's activity, at most. */
export const PAGE_PROJECTS = 100;
export const PAGE_ACTIVITY = 30;

// ---- the engine's answer (record.rs) ----
// The engine's JSON spells absence null (serde), as githost's own API does; these types say so.

export type RawAuthor = { name: string; email: string };
type RawCommit = {
  sha: string;
  subject: string;
  at: number;
  author: RawAuthor;
  merge?: boolean | undefined;
};
/** config.rs `parse`: the keys, or the line that didn't parse. */
type Parsed =
  | { keys: Record<string, unknown>; warnings: string[] }
  | { error: string };
type RawBranch = Omit<NonNullable<Project["branch"]>, "last"> & {
  last: RawCommit;
};
type RawDoc = Omit<StatusDoc, "last"> & { last: RawCommit | null };
type RawProject = Omit<
  Project,
  "last" | "authors" | "branch" | "below" | "parent"
> & {
  parent: string | null;
  last: RawCommit | null;
  authors: RawAuthor[];
  branch: RawBranch | null;
  activity: (RawCommit & { branch: string; project: string })[];
  status: RawDoc | null;
};
/** No branches to look at: nothing else is set. */
type RawNone = { githost: false };
/**
 * Where the pass found the projects (record.rs `places`), sent back with the next pass so it
 * detects again only when a status or plan file came or went: opaque here.
 */
type RawPlaces = {
  from: string;
  sig: string;
  projects: string[];
  truncated: boolean;
};
type RawRecord = {
  githost: true;
  /** `tree`: the .githost/ tree, null without one. */
  config: { tree: string | null; parsed: Parsed };
  places: RawPlaces;
  /** The Markdown renderer's version the documents' `html` was written by (markdown.rs VERSION). */
  markdown_version: number;
  built_from: string;
  ref: string | null;
  status: RawDoc | null;
  plan: Plan | null;
  projects: RawProject[];
  projects_truncated: boolean;
  notes: {
    path: string;
    project: string | null;
    heading: string;
    last: RawCommit;
  }[];
  branches: {
    name: string;
    sha: string;
    ahead: number;
    behind: number;
    capped: boolean;
    ahead_capped: boolean;
    behind_capped: boolean;
    last: RawCommit;
  }[];
  branches_total: number;
  activity: (RawCommit & { branch: string; project: string })[];
  for_you: (Omit<ForYou, "last"> & { last: RawCommit | null })[];
  /** The issue index's part (record/issues.rs); null without an `issues:` or `decisions:` key. */
  issues: RawIssues | null;
};
/** `summary: false`: a rebuild's later page, the index alone. */
type RawIndexOnly =
  | RawNone
  | { githost: true; places: RawPlaces; issues: RawIssues | null };
export type Front = Record<string, string | string[]>;
/** An index file (issues.rs `file`): gone, an issue, or a decision with the commit that decided it. */
export type RawIssueFile =
  | {
      path: string;
      project: string;
      kind: "issue" | "decision";
      /** Read with `in`: the only key a gone file has that a present one doesn't. */
      deleted: true;
    }
  | {
      path: string;
      project: string;
      kind: "issue";
      title: string;
      front: Front;
      /** A diff's files only. */
      changed_keys?: string[] | undefined;
      /** Read from its project's branch, not the default branch. */
      branch?: string | undefined;
      /** The text after the front matter: the conversation's opening entry. */
      body: string;
      body_truncated: boolean;
      /** The commit that added the file: a diff's new issues, and every issue in a rebuild; null when not found. */
      added_by?: RawCommit | null | undefined;
      /** The newest commit that changed the file (its time is the file's); null when the walk didn't reach it. */
      changed_by?: RawCommit | null | undefined;
      /** A branched project's file both sides changed since they met, read from the branch (record/issues.rs `union`). */
      diverged?: boolean | undefined;
    }
  | {
      path: string;
      project: string;
      /** A `*.md` directly in `<dir>/<slug>/` beside the issue file `<dir>/<slug>.md` (shape C). */
      kind: "comment";
      /** The issue file it comments on. */
      issue: string;
      title: string;
      front: Front;
      changed_keys?: string[] | undefined;
      branch?: string | undefined;
      body: string;
      body_truncated: boolean;
      /** The commit that added it: its author and time. Null when not found (then unknown, never guessed). */
      added_by?: RawCommit | null | undefined;
      /** The newest commit that changed the file (its time is the file's); null when the walk didn't reach it. */
      changed_by?: RawCommit | null | undefined;
    }
  | {
      path: string;
      project: string;
      /** A README in an issue or decision folder: the folder's description. An issue folder's
       * schema file (`issue_schema`, issue-schema.ts): its text in `body`, cut (and so unread) past 64 KiB. */
      kind: "issue_readme" | "decision_readme" | "issue_schema";
      title: string;
      front: Front;
      changed_keys?: string[] | undefined;
      branch?: string | undefined;
      body: string;
      body_truncated: boolean;
    }
  | {
      path: string;
      project: string;
      kind: "decision";
      title: string;
      front: Front;
      changed_keys?: string[] | undefined;
      oid: string;
      body: string;
      body_truncated: boolean;
      decided_by: RawCommit | null;
      known: boolean;
      /** A diff's changed decision: this change added text under "## Feedback". */
      feedback_added?: boolean | undefined;
      /** The commit that added the file: a diff's new decisions, and every decision in a rebuild. */
      asked_by?: RawCommit | null | undefined;
      /** A diff's decision whose Feedback grew: the newest commit that grew it. */
      feedback_by?: RawCommit | null | undefined;
      /** A diff's changed decision: the newest commit that changed it. */
      changed_by?: RawCommit | null | undefined;
    };
/** One commit in an issue's history (issues.rs `history`). */
export type RawHistoryEntry = {
  /** The issue file's path. */
  subject: string;
  sha: string;
  at: number;
  author: RawAuthor;
  /** state, assignees, labels and rank, where this commit changed them. */
  changed: Record<string, { old: FrontValue | null; new: FrontValue | null }>;
  /** The text after the front matter changed. */
  body: boolean;
  /** Comment files the commit added or changed. */
  comments: string[];
  /** The commit added the issue file. */
  created: boolean;
};
type FrontValue = string | string[];
/** A diff from the index's tip, or a page of a rebuild (`next`: the cursor, null on the last). */
export type RawIssues = {
  sig: string;
  built_from: string;
  /** The project branches read, and their tips: the next diff starts from them. */
  sources: Record<string, string>;
  at: number;
  files: RawIssueFile[];
} & (
  | {
      mode: "diff";
      /** Each changed issue's commits in this push, newest first; `cut`: issues whose oldest may be missing. */
      history?: { entries: RawHistoryEntry[]; cut: string[] } | undefined;
      /** Markdown written outside the issue and decision folders (record/issues.rs notes). */
      notes?: Notes | undefined;
    }
  | { mode: "page"; next: string | null; truncated: boolean }
);

/** Every author email in an answer. */
function emailsOf(raw: RawRecord): string[] {
  const out: string[] = [];
  const c = (x: RawCommit | null): void => {
    if (x !== null) out.push(x.author.email);
  };
  if (raw.status !== null) c(raw.status.last);
  for (const p of raw.projects) {
    c(p.last);
    if (p.branch !== null) c(p.branch.last);
    for (const a of p.authors) out.push(a.email);
    for (const a of p.activity) c(a);
    if (p.status !== null) c(p.status.last);
  }
  for (const n of raw.notes) c(n.last);
  for (const b of raw.branches) c(b.last);
  for (const a of raw.activity) c(a);
  for (const f of raw.for_you) c(f.last);
  out.push(...indexEmails(raw.issues));
  return out;
}

/** The emails of who decided, asked, left feedback and changed decisions, and who added issues and comments, in the index's part of an answer. */
function indexEmails(i: RawIssues | null): string[] {
  if (i === null) return [];
  const of = (cs: (RawCommit | null | undefined)[]): string[] =>
    cs.flatMap((c) => (c === null || c === undefined ? [] : [c.author.email]));
  return i.files.flatMap((f) => {
    if ("deleted" in f) return [];
    if (f.kind === "decision")
      return of([f.decided_by, f.asked_by, f.feedback_by, f.changed_by]);
    if (f.kind === "issue" || f.kind === "comment") return of([f.added_by]);
    return [];
  });
}

/** The login an email claims: `<name>@agents.invalid` or an owned agent's `<owner>/<name>@agents.invalid` (an agent's commits), else a noreply or githost address (pulls/people.ts). */
export function claimedLogin(
  email: string,
  origin: string | undefined,
): string | undefined {
  const e = email.trim().toLowerCase();
  const agent =
    /^([a-z0-9][a-z0-9-]{0,38}(?:\/[a-z0-9][a-z0-9._-]{0,38})?)@agents\.invalid$/.exec(
      e,
    )?.[1];
  if (agent !== undefined) return agent;
  // Without the instance's public origin, githost writes its noreply addresses under `localhost`
  // (accounts/git-identity.ts noreplyHost), so those are read.
  return emailLogin(e, origin ?? "http://localhost")?.login;
}

/** Authors → accounts in one D1 query (none when no email claims a login). */
async function people(
  env: Env,
  emails: string[],
): Promise<(a: RawAuthor) => Who> {
  const origin = configuredOrigin(env);
  const claims = new Map<string, string>();
  for (const e of emails) {
    const k = e.trim().toLowerCase();
    if (claims.has(k)) continue;
    const l = claimedLogin(k, origin);
    if (l !== undefined) claims.set(k, l);
  }
  const logins = [...new Set(claims.values())].slice(0, 1000);
  const accounts = new Map<string, AccountRef>();
  if (logins.length > 0)
    for (const a of await lookupAccounts(env, logins))
      accounts.set(a.login.toLowerCase(), a);
  return (a) => {
    const l = claims.get(a.email.trim().toLowerCase());
    const acct = l === undefined ? undefined : accounts.get(l);
    if (acct === undefined || acct.type === "Organization")
      return {
        login: null,
        name: a.name,
        email: a.email,
        kind: "unknown",
        owner: null,
      };
    return {
      login: acct.login,
      name: a.name,
      email: a.email,
      kind: acct.type === "Bot" ? "agent" : "user",
      owner: acct.type === "Bot" ? acct.owner : null,
    };
  };
}

/**
 * Where a repository's files are found when `.githost/config` doesn't say (record.rs CONVENTION):
 * any repository has them, each part read because its files are there.
 */
const CONVENTION: Record<string, string> = {
  status: "STATUS.md",
  plan: "PLAN.md",
  issues: "issues",
  decisions: "decisions",
};

/** A project's branch pattern, as record.rs reads it: `project/{name}` by default. */
function branchOf(p: Parsed): string | null {
  if ("error" in p) return null;
  if (p.keys["branch"] === undefined) return "project/{name}";
  const b = listOf(p, "branch")[0];
  return b?.includes("{name}") === true ? b : null;
}

/** A key's value as a list (config.rs `list`; "top.nested" for a nested key). */
function listOf(p: Parsed, key: string): string[] {
  if ("error" in p) return [];
  // split always yields a first element; the default is never taken.
  const [top = "", nested] = key.split(".");
  let v: unknown = p.keys[top];
  // An absent key is the convention's (record.rs CONVENTION); `[]` turns the part off.
  if (v === undefined && nested === undefined) v = CONVENTION[top];
  if (nested !== undefined)
    v =
      typeof v === "object" && v !== null && !Array.isArray(v)
        ? (v as Record<string, unknown>)[nested]
        : undefined;
  return typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
}

/** The config as a compute stored it; a row from before configs were kept reads as empty. */
function storedConfig(json: string | null): Parsed {
  return json === null
    ? { keys: {}, warnings: [] }
    : (JSON.parse(json) as Parsed);
}

/**
 * What `.githost/config` says of its sessions' transcripts (program projects/runner/issues/
 * transcripts.md): `transcripts: keep|off` (keep without one) and `transcripts_days: <n>` (null
 * without one: githost's default). As the last record compute read it.
 */
export function transcriptsConfig(sql: SqlStorage): {
  keep: boolean;
  days: number | null;
} {
  const row = sql
    .exec<{ config: string | null }>(
      "SELECT config FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
  const p = storedConfig(row?.config ?? null);
  if ("error" in p) return { keep: true, days: null };
  // The engine's parse gives every value as a string (config.rs), so the days are read from one.
  const days = p.keys["transcripts_days"];
  const n =
    typeof days === "string" && /^\d{1,9}$/.test(days.trim())
      ? Number(days.trim())
      : NaN;
  return {
    keep: p.keys["transcripts"] !== "off",
    days: Number.isInteger(n) && n > 0 ? Math.min(n, 3650) : null,
  };
}

/**
 * Where `.githost/config` keeps its program's roles (`roles: <folder>`), each `<role>.md`: `roles`
 * without one, or with one that isn't a plain relative folder. As the last record compute read it.
 */
export function rolesConfig(sql: SqlStorage): string {
  const row = sql
    .exec<{ config: string | null }>(
      "SELECT config FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
  const p = storedConfig(row?.config ?? null);
  const v = "error" in p ? undefined : p.keys["roles"];
  if (typeof v !== "string") return "roles";
  const dir = v.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  return dir !== "" &&
    !dir.startsWith("/") &&
    !dir.split("/").includes("..") &&
    /^[\w./-]+$/.test(dir)
    ? dir
    : "roles";
}

/** The record's `config`: what githost read from .githost/config. */
function configOf(
  p: Parsed,
  issues: string | null,
  decisions: string | null,
): Config {
  return {
    status: listOf(p, "status"),
    plan: listOf(p, "plan"),
    include: listOf(p, "projects.include"),
    exclude: listOf(p, "projects.exclude"),
    // project/{name} unless the config names one; one without {name} turns it off.
    branch: branchOf(p),
    issues,
    decisions,
  };
}

/** An index folder as record.rs reads it: the first non-empty name, slashes trimmed; null without the key. */
function folderOf(p: Parsed, key: "issues" | "decisions"): string | null {
  return (
    listOf(p, key)
      .map((f) => f.replace(/^\/+|\/+$/g, ""))
      .find((f) => f !== "") ?? null
  );
}

/** `board:` in .githost/config, as given (empty without one). */
function boardOf(p: Parsed): Record<string, unknown> {
  const board = "error" in p ? undefined : p.keys["board"];
  return typeof board === "object" && board !== null && !Array.isArray(board)
    ? (board as Record<string, unknown>)
    : {};
}

/** An old `board:` block's keys and columns, while it's read (until v0.8.0, where no schema file applies). */
function oldBoard(
  p: Parsed,
): { column: string; order: string; columns: string[] } | undefined {
  const b = boardOf(p);
  if (Object.keys(b).length === 0) return undefined;
  const column = typeof b["column"] === "string" ? b["column"] : "state";
  const order = typeof b["order"] === "string" ? b["order"] : "rank";
  return KEY.test(column) && KEY.test(order)
    ? { column, order, columns: strings(b["columns"]) }
    : undefined;
}

/** A project's issue schema (issue-schema.ts); undefined without `issues:`. */
function schemaOf(
  sql: SqlStorage,
  p: Parsed,
  project: string,
): IssueSchema | undefined {
  const issues = folderOf(p, "issues");
  return issues === null
    ? undefined
    : effectiveSchema(sql, project, issues, oldBoard(p));
}

/** The summary as stored: the root page's parts. Projects and their activity are rows of their own. */
type Stored = Omit<
  RecordSummary,
  | "computed_at"
  | "pending"
  | "project"
  | "projects"
  | "projects_total"
  | "decisions"
  | "issues"
  | "config"
  | "activity_more"
>;
type Shaped = {
  body: Stored;
  projects: (Omit<Project, "below"> & {
    activity: Activity[];
    doc: StatusDoc | null;
  })[];
};

function shape(raw: RawRecord, who: (a: RawAuthor) => Who): Shaped {
  const parsed = raw.config.parsed;
  const commit = (c: RawCommit): Commit => ({
    sha: c.sha,
    subject: c.subject,
    date: new Date(c.at).toISOString(),
    author: who(c.author),
    ...(c.merge === true ? { merge: true as const } : {}),
  });
  const maybe = (c: RawCommit | null) => (c === null ? null : commit(c));
  const project = (p: string | null) => (p === "" ? null : p);
  return {
    body: {
      config_error: "error" in parsed ? parsed.error : null,
      config_warnings: "error" in parsed ? [] : parsed.warnings,
      ref: raw.ref,
      built_from: raw.built_from,
      status:
        raw.status === null
          ? null
          : { ...raw.status, last: maybe(raw.status.last) },
      plan: raw.plan,
      projects_truncated: raw.projects_truncated,
      notes: raw.notes.map((n) => ({
        ...n,
        project: project(n.project),
        last: commit(n.last),
      })),
      branches: raw.branches.map((b) => ({ ...b, last: commit(b.last) })),
      branches_total: raw.branches_total,
      branches_truncated: raw.branches_total > raw.branches.length,
      activity: raw.activity.map((a) => ({
        ...commit(a),
        branch: a.branch,
        project: a.project,
      })),
      for_you: raw.for_you.map((f) => ({
        ...f,
        project: project(f.project),
        last: maybe(f.last),
      })),
    },
    projects: raw.projects.map((p) => ({
      path: p.path,
      name: p.name,
      // Stored parents: null for the root only, "" for a top project (whether or not the root is one).
      parent: p.path === "" ? null : (p.parent ?? ""),
      status_path: p.status_path,
      status_line: p.status_line,
      plan: p.plan,
      last: maybe(p.last),
      authors: p.authors.map(who),
      branch:
        p.branch === null ? null : { ...p.branch, last: commit(p.branch.last) },
      activity: p.activity.map((a) => ({
        ...commit(a),
        branch: a.branch,
        project: a.project,
      })),
      doc:
        p.status === null ? null : { ...p.status, last: maybe(p.status.last) },
    })),
  };
}

// ---- storage (migrations/record/0001-summary.sql) ----

type Tips = [string, string][];

/** The ref generation: bumped by every ref update (repo.ts apply), compared after a compute. */
export function recordGen(sql: SqlStorage): number {
  return Number(
    sql
      .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'record_gen'")
      .toArray()[0]?.v ?? 0,
  );
}
export function bumpRecordGen(sql: SqlStorage): void {
  sql.exec(
    "INSERT INTO meta (k, v) VALUES ('record_gen', '1') ON CONFLICT (k) DO UPDATE SET v = CAST(v AS INTEGER) + 1",
  );
}
/**
 * The first record of a repository that had branches before records existed (an upgrade, a
 * restore): no summary, no ref update counted, but branches. Counts one, so the summary is stale
 * and computed; true when it did. Called on reads (GET /record, the repository's GET), not on
 * every DO write, so an untouched repository arms nothing.
 */
export function recordFirst(sql: SqlStorage): boolean {
  if (recordGen(sql) > 0 || hasSummary(sql)) return false;
  if (
    sql
      .exec("SELECT 1 FROM refs WHERE name LIKE 'refs/heads/%' LIMIT 1")
      .toArray().length === 0
  )
    return false;
  bumpRecordGen(sql);
  return true;
}

/**
 * True when the stored summary is older than the refs. A repository whose refs never moved has
 * nothing to summarize: not stale, so nothing is armed (its alarm stays its other passes').
 */
export function recordStale(sql: SqlStorage): boolean {
  const row = sql
    .exec<{ gen: number }>("SELECT gen FROM record_summary WHERE id = 1")
    .toArray()[0];
  const gen = recordGen(sql);
  if (row === undefined) return gen > 0;
  // Rendered by another Markdown version: computed again (a row with no documents is too, once).
  const rendered = metaGet(sql, "record_markdown");
  return (
    row.gen !== gen ||
    (rendered !== undefined && rendered !== String(MARKDOWN_VERSION))
  );
}

/** Whether a summary has been stored (with or without a record). */
function hasSummary(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM record_summary WHERE id = 1").toArray().length > 0
  );
}

/**
 * One compute: the engine's answer for these refs, authors resolved, stored with `gen`. Returns
 * whether the refs moved meanwhile (the caller comes back). Subrequests: engine 1, D1 ≤ 1.
 */
export async function computeRecord(
  env: Env,
  sql: SqlStorage,
  transaction: <T>(fn: () => T) => T,
  st: {
    key: string;
    packs: string[];
    head: string | null;
    refs: { name: string; oid: string }[];
  },
): Promise<boolean> {
  const gen = recordGen(sql);
  const since = notedNow(sql);
  const tips: Tips = st.refs
    .filter((r) => r.name.startsWith("refs/heads/"))
    .map((r) => [r.name, r.oid]);
  const ask = issuesAsk(sql, tips, st.head);
  const raw: RawNone | RawRecord =
    tips.length > 0
      ? await codeJson<RawNone | RawRecord>(env, st.key, "record", st.packs, {
          head: st.head,
          tips,
          issues: ask,
          places: placesKept(sql),
          links: statusLinks(sql),
        })
      : { githost: false };
  if (!raw.githost) {
    // No branches: nothing to read. Kept as a row, so the next compute is after the next ref update.
    transaction(() => {
      metaSet(sql, "record_places", undefined);
      sql.exec(
        "INSERT OR REPLACE INTO record_summary (id, githost, body, tips, gen, computed_at) VALUES (1, 0, '{}', '[]', ?, ?)",
        gen,
        Date.now(),
      );
      sql.exec("DELETE FROM record_projects");
      sql.exec("DELETE FROM record_activity");
      clearIssues(sql);
      feedDecisions(sql, "all");
    });
    return recordGen(sql) !== gen;
  }
  const who = await people(env, emailsOf(raw));
  const { body, projects } = shape(raw, who);
  const now = Date.now();
  // Replaced whole: at most 500 projects and 20 commits each (record.rs MAX_PROJECTS, PROJECT_COMMITS).
  transaction(() => {
    sql.exec(
      "INSERT OR REPLACE INTO record_summary (id, githost, config_tree, config, body, tips, gen, computed_at) VALUES (1, 1, ?, ?, ?, ?, ?, ?)",
      raw.config.tree,
      JSON.stringify(raw.config.parsed),
      JSON.stringify(body),
      JSON.stringify(tips),
      gen,
      now,
    );
    metaSet(sql, "record_places", JSON.stringify(raw.places));
    metaSet(sql, "record_markdown", String(raw.markdown_version));
    sql.exec("DELETE FROM record_projects");
    sql.exec("DELETE FROM record_activity");
    for (const { activity, doc, ...p } of projects) {
      sql.exec(
        "INSERT INTO record_projects (path, parent, last_at, body, doc) VALUES (?, ?, ?, ?, ?)",
        p.path,
        p.parent,
        p.last === null ? null : Date.parse(p.last.date),
        JSON.stringify(p),
        doc === null ? null : JSON.stringify(doc),
      );
      for (const c of activity)
        sql.exec(
          "INSERT OR IGNORE INTO record_activity (project, sha, at, body) VALUES (?, ?, ?, ?)",
          p.path,
          c.sha,
          Date.parse(c.date),
          JSON.stringify(c),
        );
    }
    applyIssues(sql, ask, raw.issues, who, notedSince(sql, since));
  });
  return recordGen(sql) !== gen;
}

// ---- the issue index (migrations/record/0003-issues.sql; crates/engine/src/record/issues.rs) ----

/** A rebuild page after the summary: the alarm comes back this soon for the next. */
export const ISSUES_PAGE_DELAY_MS = 50;

function metaGet(sql: SqlStorage, k: string): string | undefined {
  return sql
    .exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k)
    .toArray()[0]?.v;
}
function metaSet(sql: SqlStorage, k: string, v: string | undefined): void {
  if (v === undefined) sql.exec("DELETE FROM meta WHERE k = ?", k);
  else
    sql.exec(
      "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
      k,
      v,
    );
}
function clearIssues(sql: SqlStorage): void {
  sql.exec("DELETE FROM record_issues");
  // No issue index: none of its history holds either.
  sql.exec("DELETE FROM record_history");
  sql.exec("DELETE FROM record_history_subjects");
  sql.exec("DELETE FROM record_issues_next");
  countsRecount(sql);
  for (const k of [
    "issues_from",
    "issues_sig",
    "issues_cursor",
    "issues_build",
    "issues_sources",
    "issues_build_sources",
  ])
    metaSet(sql, k, undefined);
}

/**
 * The Markdown renderer's version (crates/engine/src/markdown.rs VERSION; test/record-render.test.ts
 * keeps them equal): a summary whose documents another version rendered is computed again.
 */
export const MARKDOWN_VERSION = 1;

/** Link templates for a status document's rendered links, as the README's (code/routes.ts readmeLinks): `{ref}` and `{path}`. */
function statusLinks(
  sql: SqlStorage,
): { blob: string; tree: string; raw: string } | null {
  const full = repoIdentity(sql)?.full_name;
  if (full === undefined) return null;
  const t = readmeLinks(full, "{ref}");
  const ref = (u: string) => u.replace("ref=%7Bref%7D", "ref={ref}");
  return { blob: ref(t.blob), tree: ref(t.tree), raw: ref(t.raw) };
}

/** The places the last pass found (meta `record_places`), or null: the engine detects them. */
function placesKept(sql: SqlStorage): RawPlaces | null {
  // No summary (a first compute, or after a restore): detected again.
  if (!hasSummary(sql)) return null;
  const v = metaGet(sql, "record_places");
  return v === undefined ? null : (JSON.parse(v) as RawPlaces);
}

/** Sent to the engine as JSON: a rebuild from scratch, its next page, or a diff from the index's tip. */
export type IssuesAsk =
  | Record<string, never>
  | { cursor: string }
  | { from: string; sig: string; sources: Record<string, string> };

/**
 * What to ask the engine for: the next page while a rebuild of this tip runs (a moved tip starts
 * it over), else a diff from the index's tip (the engine rebuilds when the folders or projects changed).
 */
function issuesAsk(
  sql: SqlStorage,
  tips: Tips,
  head: string | null,
): IssuesAsk {
  // No summary yet (a first compute, or after a restore, whose meta came back without the derived
  // tables): whatever meta says, the index is rebuilt.
  if (!hasSummary(sql)) return {};
  const cursor = metaGet(sql, "issues_cursor");
  if (cursor !== undefined) {
    const tip = tips.find((t) => t[0] === head)?.[1];
    return tip !== undefined && metaGet(sql, "issues_build") === tip
      ? { cursor }
      : {};
  }
  const from = metaGet(sql, "issues_from");
  const sig = metaGet(sql, "issues_sig");
  const sources = metaGet(sql, "issues_sources");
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

/** A decision's asker or feedback as the index stores it: the commit, its time, and its author. */
type Ask = { sha: string; at: number; author: Who };

/** Whether two authors are the same person: their claimed logins, or without one on either side, their names. */
function samePerson(a: Who, b: Who): boolean {
  if (a.login !== null && b.login !== null)
    return a.login.toLowerCase() === b.login.toLowerCase();
  return a.name.trim().toLowerCase() === b.name.trim().toLowerCase();
}

/**
 * A decision's asker and feedback, as this pass leaves them. The asker is the author of the commit
 * that added the file, which the engine finds for a diff's new files and for every file in a
 * rebuild; otherwise the index's row carries it over. Feedback is the newest commit, by someone
 * other than the asker, that grew the "## Feedback" section; the asker's own later change clears it.
 */
function asksOf(
  sql: SqlStorage,
  d: Extract<RawIssueFile, { kind: "decision"; front: Front }>,
  who: (a: RawAuthor) => Who,
): { asked: Ask | undefined; feedback: Ask | undefined } {
  const prev = sql
    .exec<{
      asked_sha: string | null;
      asked_at: number | null;
      asked_author: string | null;
      feedback_sha: string | null;
      feedback_at: number | null;
      feedback_author: string | null;
    }>(
      "SELECT asked_sha, asked_at, asked_author, feedback_sha, feedback_at, feedback_author FROM record_issues WHERE path = ?",
      d.path,
    )
    .toArray()[0];
  const stored = (
    sha: string | null | undefined,
    at: number | null | undefined,
    author: string | null | undefined,
  ): Ask | undefined =>
    sha === null ||
    sha === undefined ||
    at === null ||
    at === undefined ||
    author === null ||
    author === undefined
      ? undefined
      : { sha, at, author: JSON.parse(author) as Who };
  const found = (c: RawCommit | null | undefined): Ask | undefined =>
    c === null || c === undefined
      ? undefined
      : { sha: c.sha, at: c.at, author: who(c.author) };
  const asked =
    d.asked_by === undefined
      ? stored(prev?.asked_sha, prev?.asked_at, prev?.asked_author)
      : found(d.asked_by);
  let feedback = stored(
    prev?.feedback_sha,
    prev?.feedback_at,
    prev?.feedback_author,
  );
  const grew = found(d.feedback_by);
  if (
    grew !== undefined &&
    (asked === undefined || !samePerson(grew.author, asked.author))
  )
    feedback = grew;
  // The asker changing the file after the feedback answers it.
  const changed = found(d.changed_by);
  if (
    changed !== undefined &&
    asked !== undefined &&
    samePerson(changed.author, asked.author)
  )
    feedback = undefined;
  return { asked, feedback };
}

/**
 * Who added an issue or comment, as the live index has it: a diff of an edit doesn't look for it
 * again, and a rebuild whose walk didn't find it keeps what an earlier pass found.
 */
function keptAdder(
  sql: SqlStorage,
  path: string,
): { asked: Ask | undefined; feedback: undefined } {
  const r = sql
    .exec<{
      asked_sha: string | null;
      asked_at: number | null;
      asked_author: string | null;
    }>(
      "SELECT asked_sha, asked_at, asked_author FROM record_issues WHERE path = ?",
      path,
    )
    .toArray()[0];
  if (
    r === undefined ||
    r.asked_sha === null ||
    r.asked_at === null ||
    r.asked_author === null
  )
    return { asked: undefined, feedback: undefined };
  return {
    asked: {
      sha: r.asked_sha,
      at: r.asked_at,
      author: JSON.parse(r.asked_author) as Who,
    },
    feedback: undefined,
  };
}

/**
 * One index file's row, as a diff or a rebuild's page writes it (applyIssues), and as a commit
 * githost made notes it (noteCommitted): `at` and `builtFrom` are the pass's, or the commit's.
 */
/**
 * When an issue or comment file last changed: its `changed_by` commit, else the time kept for it
 * when its stored content (title, front matter, body) is the same, else 0 (unknown).
 */
function fileTime(
  sql: SqlStorage,
  f:
    | Extract<RawIssueFile, { kind: "issue" | "comment"; title: string }>
    | Exclude<RawIssueFile, { deleted: true }>,
): number {
  if ("changed_by" in f && f.changed_by != null) return f.changed_by.at;
  const kept = sql
    .exec<{ at: number; title: string; front: string; body: string | null }>(
      "SELECT at, title, front, body FROM record_issues WHERE path = ?",
      f.path,
    )
    .toArray()[0];
  return kept !== undefined &&
    kept.title === f.title &&
    kept.front === JSON.stringify(f.front) &&
    kept.body === f.body + (f.body_truncated ? "\u0000" : "")
    ? kept.at
    : 0;
}

/** A stored time as ISO 8601; null for 0, unknown. */
const when = (at: number): string | null =>
  at > 0 ? new Date(at).toISOString() : null;

function putIssueFile(
  sql: SqlStorage,
  table: string,
  f: Exclude<RawIssueFile, { deleted: true }>,
  at: number,
  builtFrom: string,
  who: (a: RawAuthor) => Who,
  /**
   * Who pushed the change this row comes from, on the file's branch (null: not known), for
   * assigned_by; undefined where no change is being read (a rebuild): a new assignee is unknown.
   */
  pusher: ((branch: string | null) => string | null) | undefined,
): void {
  const d = f.kind === "decision" ? f : undefined;
  const by = d?.decided_by ?? undefined;
  // An issue's or comment's time is its last change: the commit that made it, else (a rebuild
  // reading a file the walk didn't reach) the time kept for the same content, else 0, unknown.
  // Never the tip's, which would date every file alike. A decision keeps the pass's time.
  const time = d !== undefined ? at : fileTime(sql, f);
  // An issue's or comment's adding commit is kept where a decision's asker is: its author and time.
  const added =
    f.kind === "issue" || f.kind === "comment"
      ? (f.added_by ?? undefined)
      : undefined;
  const asks =
    d !== undefined
      ? asksOf(sql, d, who)
      : added !== undefined
        ? {
            asked: {
              sha: added.sha,
              at: added.at,
              author: who(added.author),
            },
            feedback: undefined,
          }
        : // Not looked for, or not found: the adding commit it was indexed with.
          keptAdder(sql, f.path);
  // An issue or comment that a commit other than its adding one changed was edited, though git's
  // times (whole seconds) can't tell the two apart: its time is kept just past the adding
  // commit's, so entryOf's `at > asked_at` says so.
  const changer = "changed_by" in f ? f.changed_by : undefined;
  const last =
    (f.kind === "issue" || f.kind === "comment") &&
    changer != null &&
    asks.asked !== undefined &&
    changer.sha !== asks.asked.sha &&
    time <= asks.asked.at
      ? asks.asked.at + 1
      : time;
  sql.exec(
    `INSERT OR REPLACE INTO ${table} (path, project, title, front, at, sha, changed_keys, kind, blob_oid, body, decided_sha, decided_at, decided_author, known, asked_sha, asked_at, asked_author, feedback_sha, feedback_at, feedback_author, branch, issue, sort, parent, assigned_by, diverged)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    f.path,
    f.project,
    f.title,
    JSON.stringify(f.front),
    last,
    builtFrom,
    f.changed_keys === undefined ? null : JSON.stringify(f.changed_keys),
    f.kind,
    d?.oid ?? null,
    // A body cut at its cap ends with U+0000, which the read strips (`body_truncated`). Rename
    // pairing in applyIssues keys a new file on this same form: change both together.
    f.body + (f.body_truncated ? "\u0000" : ""),
    by?.sha ?? null,
    by?.at ?? null,
    by === undefined ? null : JSON.stringify(who(by.author)),
    d?.known === false ? 0 : 1,
    asks.asked?.sha ?? null,
    asks.asked?.at ?? null,
    asks.asked === undefined ? null : JSON.stringify(asks.asked.author),
    asks.feedback?.sha ?? null,
    asks.feedback?.at ?? null,
    asks.feedback === undefined ? null : JSON.stringify(asks.feedback.author),
    f.kind === "decision" ? null : (f.branch ?? null),
    f.kind === "comment" ? f.issue : null,
    f.kind === "comment"
      ? commentSort(f.path, asks.asked?.at ?? (time > 0 ? time : at))
      : null,
    f.kind === "issue" ? parentOf(sql, f.path, f.project, f.front) : null,
    f.kind === "issue"
      ? JSON.stringify(
          assignedBy(
            sql,
            f.path,
            f.front,
            added?.sha,
            pusher === undefined ? undefined : () => pusher(f.branch ?? null),
          ),
        )
      : null,
    f.kind === "issue" && f.diverged === true ? 1 : 0,
  );
  if (f.kind === "issue") numberFile(sql, f.path);
  else if (f.kind === "comment") commentFileId(sql, f.path);
}

/** Comment files' ids start here (migrations/record/0019-file-comment-ids.sql): far above the database's. */
export const FILE_COMMENT_BASE = 1_500_000_000;

/**
 * A comment file's id: given the first time its path is seen (the index, or githost's own write
 * that made it), the next after the last, and kept after. Two statements.
 */
export function commentFileId(
  sql: SqlStorage,
  path: string,
  /** Its commenter's judged reach choices (issues/reach.ts), kept with the id when given. */
  reach?: Choices,
): number {
  sql.exec(
    `INSERT OR IGNORE INTO file_comment_ids (id, path)
     SELECT MAX(COALESCE((SELECT MAX(id) FROM file_comment_ids), 0), ?) + 1, ?`,
    FILE_COMMENT_BASE,
    path,
  );
  const stored = reach === undefined ? null : storedReach(reach);
  if (stored !== null)
    sql.exec(
      "UPDATE file_comment_ids SET reach = ? WHERE path = ?",
      stored,
      path,
    );
  return sql
    .exec<{ id: number }>(
      "SELECT id FROM file_comment_ids WHERE path = ?",
      path,
    )
    .one().id;
}

/** The ids of these comment files (those that have one), by path. */
export function commentIds(
  sql: SqlStorage,
  paths: string[],
): Record<string, number> {
  return Object.fromEntries(
    sql
      .exec<{ id: number; path: string }>(
        "SELECT id, path FROM file_comment_ids WHERE path IN (SELECT value FROM json_each(?))",
        JSON.stringify(paths),
      )
      .toArray()
      .map((r) => [r.path, r.id]),
  );
}

/**
 * The comment file an id names, while the index holds it: its entry, its author's kind, its
 * issue's path and number. One read.
 * Null for an id never issued, or whose file has gone: never another comment.
 */
export function fileCommentById(
  sql: SqlStorage,
  id: number,
): {
  issue: string;
  number: number | null;
  kind: string | null;
  entry: Entry;
} | null {
  const r = sql
    .exec<
      EntryRow & { issue: string; number: number | null; kind: string | null }
    >(
      `SELECT c.path, c.body, c.asked_author, c.asked_at, cp.agent, c.at, c.issue, fn.number, x.reach,
         json_extract(c.asked_author, '$.kind') AS kind
       FROM file_comment_ids x JOIN record_issues c ON c.path = x.path AND c.kind = 'comment'
       LEFT JOIN commit_pushes cp ON cp.oid = c.asked_sha
       LEFT JOIN file_numbers fn ON fn.path = c.issue
       WHERE x.id = ?`,
      id,
    )
    .toArray()[0];
  return r === undefined
    ? null
    : { issue: r.issue, number: r.number, kind: r.kind, entry: entryOf(r) };
}

/**
 * An issue file's number (migrations/record/0016-file-numbers.sql): the next in the repository's
 * one issue and pull request sequence, the first time its path is indexed; kept after.
 */
function numberFile(sql: SqlStorage, path: string): void {
  if (
    sql.exec("SELECT 1 FROM file_numbers WHERE path = ?", path).toArray()
      .length > 0
  )
    return;
  sql.exec(
    "INSERT INTO file_numbers (number, path) VALUES (?, ?)",
    nextNumber(sql),
    path,
  );
}

/** An issue file's number, or null when it has none yet. */
export function fileNumber(sql: SqlStorage, path: string): number | null {
  return (
    sql
      .exec<{ number: number }>(
        "SELECT number FROM file_numbers WHERE path = ?",
        path,
      )
      .toArray()[0]?.number ?? null
  );
}

/** The issue file a number names, or null. */
export function numberedFile(sql: SqlStorage, n: number): string | null {
  return (
    sql
      .exec<{ path: string }>(
        "SELECT path FROM file_numbers WHERE number = ?",
        n,
      )
      .toArray()[0]?.path ?? null
  );
}

/** An assignee as front matter names one: case aside, a leading "@" allowed. */
const assigneeKey = (a: string): string => a.replace(/^@/, "").toLowerCase();

/**
 * Who assigned each of an issue's assignees ({login: pusher | null}), from the row the index held
 * against the new front matter: a login it had keeps its pusher. A new one on a new file gets the
 * pusher of the commit that added it (`addedSha`, commit_pushes), else this change's; a new one on
 * a file the index held gets this change's (`pusher`). Null is unknown, never guessed: always so
 * in a rebuild (`pusher` undefined), and for every login a row from before migration 13 held.
 */
function assignedBy(
  sql: SqlStorage,
  path: string,
  front: Front,
  addedSha: string | undefined,
  pusher: (() => string | null) | undefined,
): Record<string, string | null> {
  const v = front["assignees"];
  const now = (v === undefined ? [] : typeof v === "string" ? [v] : v).map(
    assigneeKey,
  );
  if (now.length === 0) return {};
  const old = sql
    .exec<{ front: string; assigned_by: string | null }>(
      "SELECT front, assigned_by FROM record_issues WHERE path = ? AND kind = 'issue'",
      path,
    )
    .toArray()[0];
  const had = new Set(
    old === undefined
      ? []
      : (() => {
          const w = (JSON.parse(old.front) as Front)["assignees"];
          return (w === undefined ? [] : typeof w === "string" ? [w] : w).map(
            assigneeKey,
          );
        })(),
  );
  const by =
    old?.assigned_by === null || old === undefined
      ? {}
      : (JSON.parse(old.assigned_by) as Record<string, string | null>);
  let fresh: string | null | undefined;
  const added = (): string | null => {
    if (fresh !== undefined) return fresh;
    if (pusher === undefined) return (fresh = null);
    const adder =
      old !== undefined || addedSha === undefined
        ? undefined
        : sql
            .exec<{ agent: string }>(
              "SELECT agent FROM commit_pushes WHERE oid = ? LIMIT 1",
              addedSha,
            )
            .toArray()[0]?.agent;
    fresh = adder ?? pusher();
    return fresh;
  };
  const out: Record<string, string | null> = {};
  for (const login of now)
    out[login] = had.has(login) ? (by[login] ?? null) : added();
  return out;
}

/**
 * The one agent that moved `ref` from `from` to `to` (ref_log), or null when it was several, or
 * the log doesn't hold both ends: who pushed a diff's changes, when that's known.
 */
function soloPusher(
  sql: SqlStorage,
  ref: string,
  from: string | undefined,
  to: string,
): string | null {
  if (from === undefined) return null;
  const agents = sql
    .exec<{ agent: string }>(
      `SELECT DISTINCT agent FROM ref_log WHERE ref = ?
         AND seq > (SELECT MAX(seq) FROM ref_log WHERE ref = ? AND new = ?)
         AND seq <= (SELECT MAX(seq) FROM ref_log WHERE ref = ? AND new = ?)
       LIMIT 2`,
      ref,
      ref,
      from,
      ref,
      to,
    )
    .toArray();
  return agents.length === 1 ? (agents[0]?.agent ?? null) : null;
}

/** What makes two issue rows the same file for rename detection: title, front matter (as stored) and body. */
const renameKey = (title: string, front: string, body: string): string =>
  JSON.stringify([title, front, body]);

/** Each project's parent key, per pass (cleared as one starts): a schema read once per project, not per file. */
const parentKeys = new WeakMap<SqlStorage, Map<string, string>>();

/**
 * An issue's parent, resolved (issue-schema.ts resolveParent) from its project's parent key; null
 * without one. The key is the project's schema's (x-githost), read once per project and SqlStorage.
 */
function parentOf(
  sql: SqlStorage,
  path: string,
  project: string,
  front: Front,
): string | null {
  const value = parentWritten(sql, project, front);
  return value === null ? null : (resolveParent(path, value) ?? null);
}

/** Stored front matter (JSON the index wrote), narrowed: strings and lists of strings only. */
export function storedFront(json: string): Front {
  const v: unknown = JSON.parse(json);
  const out: Front = {};
  if (typeof v === "object" && v !== null && !Array.isArray(v))
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === "string") out[k] = x;
      else if (Array.isArray(x))
        out[k] = x.filter((i): i is string => typeof i === "string");
    }
  return out;
}

/** The value an issue's project's parent key holds, trimmed; null without one. */
function parentWritten(
  sql: SqlStorage,
  project: string,
  front: Front,
): string | null {
  let keys = parentKeys.get(sql);
  if (keys === undefined)
    parentKeys.set(sql, (keys = new Map<string, string>()));
  let key = keys.get(project);
  if (key === undefined) {
    key = issueKeys(sql, project).parent;
    keys.set(project, key);
  }
  const v = front[key];
  const value = (typeof v === "string" ? v : v?.[0])?.trim();
  return value === undefined || value === "" ? null : value;
}

/**
 * The parent a page shows for an issue (collab-lead, 2026-12-15): its stored `parent` (the link
 * from the file) when an issue is there, else the same path from the repository's top when one is
 * there, else the value as written, never joined onto the file's folder. Read-time only: children
 * and rollups key on the stored `parent`, so a parent found only from the top doesn't count this
 * issue among its children. At most two indexed reads.
 */
export function shownParent(
  sql: SqlStorage,
  issue: { project: string; front: Front; parent: string | null },
): { path: string; found: boolean } | null {
  const written = parentWritten(sql, issue.project, issue.front);
  if (written === null) return null;
  const there = (path: string) =>
    sql
      .exec(
        "SELECT 1 FROM record_issues WHERE path = ? AND kind = 'issue'",
        path,
      )
      .toArray().length > 0;
  if (issue.parent !== null && there(issue.parent))
    return { path: issue.parent, found: true };
  const top = written.startsWith("/")
    ? undefined
    : resolveParent("", "/" + written);
  if (top !== undefined && top !== issue.parent && there(top))
    return { path: top, found: true };
  return { path: written, found: false };
}

/** Entries an issue's history keeps (docs/api/record.md "History"). */
export const HISTORY_KEEP = 50;

/**
 * A diff's history into record_history: each entry as the newest of its issue (seq ascends, so
 * the push's oldest first), then each touched issue cut to its last HISTORY_KEEP, the rest counted
 * as dropped. A renamed issue's history moves to its new path, with whether its first commit is
 * known; a deleted one's goes.
 */
function applyHistory(
  sql: SqlStorage,
  h: { entries: RawHistoryEntry[]; cut: string[] } | undefined,
  who: (a: RawAuthor) => Who,
  renamed: [string, string][],
  gone: string[],
): void {
  const touched = new Set<string>();
  let seq =
    sql
      .exec<{ n: number | null }>("SELECT MAX(seq) AS n FROM record_history")
      .one().n ?? 0;
  const subject = (path: string): void => {
    sql.exec(
      "INSERT OR IGNORE INTO record_history_subjects (subject) VALUES (?)",
      path,
    );
    touched.add(path);
  };
  for (const e of [...(h?.entries ?? [])].reverse()) {
    subject(e.subject);
    sql.exec(
      `INSERT OR REPLACE INTO record_history (subject, sha, seq, at, author, changed, body, comments)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      e.subject,
      e.sha,
      ++seq,
      e.at,
      JSON.stringify(who(e.author)),
      JSON.stringify(e.changed),
      e.body ? 1 : 0,
      JSON.stringify(e.comments),
    );
    if (e.created)
      sql.exec(
        "UPDATE record_history_subjects SET created = 1 WHERE subject = ?",
        e.subject,
      );
  }
  // A walk cut short: this push's oldest entries for these issues may be missing.
  for (const c of h?.cut ?? []) {
    subject(c);
    sql.exec(
      "UPDATE record_history_subjects SET dropped = dropped + 1 WHERE subject = ?",
      c,
    );
  }
  // A rename carries the old path's history, and whether it reaches the file's first commit (the
  // new path's "created" entry is the rename, not the issue's start).
  for (const [from, to] of renamed) {
    const was = sql
      .exec<{ created: number; dropped: number }>(
        "SELECT created, dropped FROM record_history_subjects WHERE subject = ?",
        from,
      )
      .toArray()[0];
    sql.exec(
      "UPDATE OR REPLACE record_history SET subject = ? WHERE subject = ?",
      to,
      from,
    );
    subject(to);
    sql.exec(
      "UPDATE record_history_subjects SET created = ?, dropped = dropped + ? WHERE subject = ?",
      was?.created ?? 0,
      was?.dropped ?? 0,
      to,
    );
    sql.exec("DELETE FROM record_history_subjects WHERE subject = ?", from);
    touched.delete(from);
  }
  const moved = new Set(renamed.map(([from]) => from));
  for (const path of gone) {
    if (moved.has(path)) continue;
    sql.exec("DELETE FROM record_history WHERE subject = ?", path);
    sql.exec("DELETE FROM record_history_subjects WHERE subject = ?", path);
    touched.delete(path);
  }
  for (const path of touched) {
    const n = sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM record_history WHERE subject = ?",
        path,
      )
      .one().n;
    if (n <= HISTORY_KEEP) continue;
    sql.exec(
      `DELETE FROM record_history WHERE subject = ? AND seq <= (
         SELECT seq FROM record_history WHERE subject = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)`,
      path,
      path,
      HISTORY_KEEP,
    );
    sql.exec(
      "UPDATE record_history_subjects SET dropped = dropped + ? WHERE subject = ?",
      n - HISTORY_KEEP,
      path,
    );
  }
}

/**
 * The paths githost's own commits noted (noteCommitted), each with a running count. A pass reads
 * the tree, waits for the engine, then writes: a commit githost made and noted meanwhile is newer
 * than what the pass read, and the pass would write the older file back (a deleted comment again,
 * until the next pass). A pass takes the count before it reads (notedNow) and leaves the paths
 * noted since (notedSince) as the note set them: the next pass, from the tip, reads them again.
 * In memory: a pass never outlives the object that started it.
 */
const noted = new WeakMap<
  SqlStorage,
  { seq: number; at: Map<string, number> }
>();
const NOTED_KEEP = 1000;

function noteNoted(sql: SqlStorage, paths: string[]): void {
  const n = noted.get(sql) ?? { seq: 0, at: new Map<string, number>() };
  n.seq++;
  for (const p of paths) {
    n.at.delete(p);
    n.at.set(p, n.seq);
  }
  // Oldest first (insertion order): a pass that waited past this many notes rereads anyway.
  for (const k of n.at.keys()) {
    if (n.at.size <= NOTED_KEEP) break;
    n.at.delete(k);
  }
  noted.set(sql, n);
}

/** The note count now: what a pass compares with when it writes (notedSince). */
export function notedNow(sql: SqlStorage): number {
  return noted.get(sql)?.seq ?? 0;
}

/** The paths noted after count `since`. */
export function notedSince(sql: SqlStorage, since: number): Set<string> {
  const n = noted.get(sql);
  return new Set(
    n === undefined
      ? []
      : [...n.at].flatMap(([p, at]) => (at > since ? [p] : [])),
  );
}

/** Folds the engine's answer into the index (inside the compute's transaction). Exported for test/record-counts.test.ts. */
export function applyIssues(
  sql: SqlStorage,
  ask: IssuesAsk,
  i: RawIssues | null,
  who: (a: RawAuthor) => Who,
  /** Paths githost noted after the pass read the tree (notedSince): left as noted. */
  skip: Set<string> = new Set(),
): void {
  parentKeys.delete(sql);
  if (i === null) {
    clearIssues(sql);
    feedDecisions(sql, "all");
    return;
  }
  // A diff's pusher on each branch it read, from the index's last tips (read before they move).
  const pushers = new Map<string | null, string | null>();
  const pusher = (branch: string | null): string | null => {
    let p = pushers.get(branch);
    if (p === undefined) {
      const to = branch === null ? i.built_from : i.sources[branch];
      // The default branch: the ref last moved to the index's tip. If another branch was pushed to
      // the same commit since, that ref is taken, the old tip isn't found on it, and the pusher is
      // null: unknown, never another branch's pusher.
      const ref =
        branch === null
          ? sql
              .exec<{ ref: string }>(
                "SELECT ref FROM ref_log WHERE new = ? AND ref LIKE 'refs/heads/%' ORDER BY seq DESC LIMIT 1",
                i.built_from,
              )
              .toArray()[0]?.ref
          : `refs/heads/${branch}`;
      p =
        to === undefined || ref === undefined
          ? null
          : soloPusher(sql, ref, issuesTip(sql, branch), to);
      pushers.set(branch, p);
    }
    return p;
  };
  const put = (table: string, f: Exclude<RawIssueFile, { deleted: true }>) =>
    putIssueFile(
      sql,
      table,
      f,
      i.at,
      i.built_from,
      who,
      i.mode === "diff" ? pusher : undefined,
    );
  const sources = JSON.stringify(i.sources);
  // Who is told what (record-notify.ts): each project's keys, read once a pass.
  const keyCache = new Map<
    string,
    { column: string; closed: string | null; order: string }
  >();
  const keysOf = (project: string) => {
    let k = keyCache.get(project);
    if (k === undefined) {
      const x = issueKeys(sql, project);
      k = {
        column: x.column,
        closed: x.closed,
        order: x.order,
      };
      keyCache.set(project, k);
    }
    return k;
  };
  if (i.mode === "diff") {
    const told = notifyBefore(sql, i.files, keysOf, NUMERIC);
    // Renames (git's exact case): a gone issue and a new one with the same title, front matter and body.
    const gone = new Map<string, string>();
    const added: Extract<RawIssueFile, { kind: "issue"; title: string }>[] = [];
    for (const f of i.files) {
      if (skip.has(f.path)) continue;
      // The value counts follow each issue: its old front matter out, its new one in.
      const was = sql
        .exec<{
          project: string;
          front: string;
          title: string;
          body: string | null;
        }>(
          "SELECT project, front, title, body FROM record_issues WHERE path = ? AND kind = 'issue'",
          f.path,
        )
        .toArray()[0];
      if (was !== undefined)
        countsAdjust(sql, was.project, JSON.parse(was.front) as Front, -1);
      if ("deleted" in f) {
        if (was !== undefined)
          gone.set(renameKey(was.title, was.front, was.body ?? ""), f.path);
        sql.exec("DELETE FROM record_issues WHERE path = ?", f.path);
      } else {
        put("record_issues", f);
        if (f.kind === "issue") {
          countsAdjust(sql, f.project, f.front, 1);
          if (was === undefined) added.push(f);
          // A path back in use is no longer a rename's old name.
          sql.exec("DELETE FROM record_renames WHERE from_path = ?", f.path);
        }
      }
    }
    const renamed: [string, string][] = [];
    for (const f of added) {
      // The stored body's form (putIssueFile): a truncated one ends with U+0000.
      const from = gone.get(
        renameKey(
          f.title,
          JSON.stringify(f.front),
          f.body + (f.body_truncated ? "\u0000" : ""),
        ),
      );
      if (from === undefined) continue;
      // Earlier renames to the old path now lead here too; one from this path itself (a → b → a)
      // is no rename at all, and goes.
      sql.exec(
        "UPDATE record_renames SET to_path = ? WHERE to_path = ? AND from_path <> ?",
        f.path,
        from,
        f.path,
      );
      sql.exec("DELETE FROM record_renames WHERE from_path = ?", f.path);
      sql.exec(
        "INSERT OR REPLACE INTO record_renames (from_path, to_path, at) VALUES (?, ?, ?)",
        from,
        f.path,
        i.at,
      );
      renamed.push([from, f.path]);
    }
    applyHistory(sql, i.history, who, renamed, [...gone.values()]);
    // Before the tips move: the pushers are read between the index's last tips and these.
    notifyAfter(
      sql,
      told,
      i.files,
      i.notes,
      repoIdentity(sql)?.full_name ?? "",
      keysOf,
      NUMERIC,
      pusher,
      Date.now(),
    );
    metaSet(sql, "issues_from", i.built_from);
    metaSet(sql, "issues_sig", i.sig);
    metaSet(sql, "issues_sources", sources);
    feedDecisions(
      sql,
      i.files.map((f) => f.path),
    );
    return;
  }
  // A rebuild's page: the first starts the staging table over. A page holds no gone files. A
  // later page that read other project branches than the first (one moved, or appeared) would
  // mix two states: the rebuild starts over from its first path ("" sorts before every path).
  if ("cursor" in ask && metaGet(sql, "issues_build_sources") !== sources) {
    sql.exec("DELETE FROM record_issues_next");
    metaSet(sql, "issues_cursor", "");
    metaSet(sql, "issues_build", i.built_from);
    metaSet(sql, "issues_build_sources", sources);
    return;
  }
  if (!("cursor" in ask)) {
    sql.exec("DELETE FROM record_issues_next");
    // A rebuild tells no one (record-notify.ts): what notes kept to compare with goes.
    clearWas(sql);
  }
  for (const f of i.files) if (!("deleted" in f)) put("record_issues_next", f);
  if (i.next !== null) {
    metaSet(sql, "issues_cursor", i.next);
    metaSet(sql, "issues_build", i.built_from);
    metaSet(sql, "issues_build_sources", sources);
    return;
  }
  sql.exec("DELETE FROM record_issues");
  sql.exec("INSERT INTO record_issues SELECT * FROM record_issues_next");
  sql.exec("DELETE FROM record_issues_next");
  countsRecount(sql);
  metaSet(sql, "issues_cursor", undefined);
  metaSet(sql, "issues_build", undefined);
  metaSet(sql, "issues_build_sources", undefined);
  metaSet(sql, "issues_from", i.built_from);
  metaSet(sql, "issues_sig", i.sig);
  metaSet(sql, "issues_sources", sources);
  feedDecisions(sql, "all");
}

/**
 * Decisions asked of people across repositories (repo/record-feed.ts): the open decisions in
 * `scope` (a diff's changed paths, or "all") compared with what each login's Inbox was told. A
 * repository that never fed compares everything once, so decisions from before the feed reach
 * their Inboxes on its first record pass. Inside the pass's transaction; local SQL.
 */
function feedDecisions(
  sql: SqlStorage,
  scope: readonly string[] | "all",
): void {
  const seeded = metaGet(sql, "record_feed_decisions") !== undefined;
  const s = seeded ? scope : "all";
  if (s !== "all" && s.length === 0) return;
  const open = `(json_extract(d.front, '$.decided') IS NULL OR json_extract(d.front, '$.decided') = '')`;
  const rows =
    s === "all"
      ? sql.exec<DecisionRow>(
          `SELECT ${DECISION_COLUMNS} WHERE d.kind = 'decision' AND ${open}`,
        )
      : sql.exec<DecisionRow>(
          `SELECT ${DECISION_COLUMNS} WHERE d.kind = 'decision' AND ${open} AND d.path IN (SELECT value FROM json_each(?))`,
          JSON.stringify(s),
        );
  syncDecisionFeed(sql, rows.toArray().map(asDecision), s, Date.now());
  if (!seeded) metaSet(sql, "record_feed_decisions", "1");
}

// ---- value counts (docs/api/record.md "Value counts"; migrations/record/0010-schema.sql) ----

/** A front-matter value's type, as the counts report it. */
export type ValueType = "string" | "number" | "date" | "list";
/** The longest value counted: longer ones are free text, never counted, decided per value. */
export const COUNTS_VALUE_CHARS = 100;
/** Keys a read lists, and values per key: a view at read time, never a cap on what's kept. */
export const COUNTS_KEYS = 50;
export const COUNTS_VALUES = 50;

/** A scalar's type: a date (`YYYY-MM-DD`, a time allowed after it), a number, or a string. */
export function valueTypeOf(v: string | string[]): ValueType {
  if (Array.isArray(v)) return "list";
  if (/^\d{4}-\d{2}-\d{2}([T ][^\n]*)?$/.test(v)) return "date";
  if (/^-?\d+(\.\d+)?$/.test(v)) return "number";
  return "string";
}

/** The values of one key that are counted: each list item once, or the value, when short enough. */
function countedValues(v: string | string[]): string[] {
  const all = Array.isArray(v) ? v : [v];
  return [
    ...new Set(
      all.filter((x) => x.trim() !== "" && x.length <= COUNTS_VALUE_CHARS),
    ),
  ];
}

/**
 * One issue's contribution to its project's value counts: per key and type, one; per key and value, one
 * for each value counted. The counts are the sum of every issue's contribution, kept exactly, so a
 * change folds in from the diff alone (the old file's contribution out, the new one's in) whatever
 * the history between the two tips. A row whose count falls to 0 goes.
 */
function countsContribution(front: Front): {
  keys: [key: string, type: ValueType][];
  values: [key: string, value: string][];
} {
  const keys: [string, ValueType][] = [];
  const values: [string, string][] = [];
  for (const [key, v] of Object.entries(front)) {
    keys.push([key, valueTypeOf(v)]);
    for (const value of countedValues(v)) values.push([key, value]);
  }
  return { keys, values };
}

/** One issue's front matter in (`by` 1) or out (-1) of its project's counts: one indexed statement per key and per value. */
function countsAdjust(
  sql: SqlStorage,
  project: string,
  front: Front,
  by: 1 | -1,
): void {
  const { keys, values } = countsContribution(front);
  for (const [key, type] of keys) {
    sql.exec(
      `INSERT INTO record_schema_keys (project, key, type, n) VALUES (?, ?, ?, ?)
       ON CONFLICT (project, key, type) DO UPDATE SET n = n + excluded.n`,
      project,
      key,
      type,
      by,
    );
    if (by === -1)
      sql.exec(
        "DELETE FROM record_schema_keys WHERE project = ? AND key = ? AND type = ? AND n <= 0",
        project,
        key,
        type,
      );
  }
  for (const [key, value] of values) {
    sql.exec(
      `INSERT INTO record_schema_values (project, key, value, n) VALUES (?, ?, ?, ?)
       ON CONFLICT (project, key, value) DO UPDATE SET n = n + excluded.n`,
      project,
      key,
      value,
      by,
    );
    if (by === -1)
      sql.exec(
        "DELETE FROM record_schema_values WHERE project = ? AND key = ? AND value = ? AND n <= 0",
        project,
        key,
        value,
      );
  }
}

/** The counts from the whole index, after a rebuild or when the index goes: the same contributions, from nothing. */
function countsRecount(sql: SqlStorage): void {
  sql.exec("DELETE FROM record_schema_keys");
  sql.exec("DELETE FROM record_schema_values");
  for (const r of sql.exec<{ project: string; front: string }>(
    "SELECT project, front FROM record_issues WHERE kind = 'issue'",
  ))
    countsAdjust(sql, r.project, JSON.parse(r.front) as Front, 1);
}

/** One front-matter key of a project's issues, counted. */
export type KeyCounts = {
  key: string;
  /** How many of the project's issues use it. */
  count: number;
  /** How many use it as each type (types in use only). */
  types: Partial<Record<ValueType, number>>;
  /** Its values, most used first (list items counted one by one), at most COUNTS_VALUES. */
  values: { value: string; count: number }[];
  /** False when the key has more distinct values than are listed (COUNTS_VALUES): free text, or ids. Values longer than COUNTS_VALUE_CHARS are never counted. */
  values_complete: boolean;
};
/** What a project's issues' front matter holds, counted (docs/api/record.md "Value counts"). */
export type ValueCounts = {
  project: string;
  /** The project's own issues (not those of projects below it). */
  issues: number;
  /** Keys in use, most used first, at most COUNTS_KEYS. */
  keys: KeyCounts[];
  /** False when more keys are in use than are listed. */
  keys_complete: boolean;
  /** The issue index is being rebuilt: this is its last complete build. */
  pending: boolean;
};

/**
 * GET …/record/counts?project=: what a project's issues' front matter holds. Indexed reads of the
 * counts tables, one per listed key; null without a record, "no-project", or "no-issues" without `issues:`.
 */
export function readValueCounts(
  sql: SqlStorage,
  page = "",
): ValueCounts | "no-project" | "no-issues" {
  const row = sql
    .exec<{ config: string | null }>(
      "SELECT config FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
  // No pass yet, or one from before the convention (record migration 21 marks it stale): the
  // convention's places, until the pass lands.
  if (
    page !== "" &&
    sql.exec("SELECT 1 FROM record_projects WHERE path = ?", page).toArray()
      .length === 0
  )
    return "no-project";
  if (listOf(storedConfig(row?.config ?? null), "issues").length === 0)
    return "no-issues";
  const issues = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM record_issues WHERE kind = 'issue' AND project = ?",
      page,
    )
    .one().n;
  const typed = sql
    .exec<{ key: string; type: string; n: number }>(
      "SELECT key, type, n FROM record_schema_keys WHERE project = ?",
      page,
    )
    .toArray();
  const byKey = new Map<string, KeyCounts>();
  for (const t of typed) {
    let k = byKey.get(t.key);
    if (k === undefined)
      byKey.set(
        t.key,
        (k = {
          key: t.key,
          count: 0,
          types: {},
          values: [],
          values_complete: true,
        }),
      );
    k.count += t.n;
    if (
      t.n > 0 &&
      (t.type === "string" ||
        t.type === "number" ||
        t.type === "date" ||
        t.type === "list")
    )
      k.types[t.type] = t.n;
  }
  const known = [...byKey.values()].sort((a, b) =>
    b.count !== a.count ? b.count - a.count : a.key < b.key ? -1 : 1,
  );
  const keys = known.slice(0, COUNTS_KEYS);
  // Each listed key's most used values, one more than are listed to tell whether that's all of
  // them: the key's range of the primary key, sorted (its distinct values, at most the issues).
  for (const k of keys) {
    const vals = sql
      .exec<{ value: string; n: number }>(
        "SELECT value, n FROM record_schema_values WHERE project = ? AND key = ? ORDER BY n DESC, value LIMIT ?",
        page,
        k.key,
        COUNTS_VALUES + 1,
      )
      .toArray();
    k.values = vals
      .slice(0, COUNTS_VALUES)
      .map((v) => ({ value: v.value, count: v.n }));
    k.values_complete = vals.length <= COUNTS_VALUES;
  }
  return {
    project: page,
    issues,
    keys,
    keys_complete: known.length <= COUNTS_KEYS,
    pending: issuesBuilding(sql) || recordStale(sql),
  };
}

/**
 * For watches (watches/store.ts): which of `paths`, changed by a push to `branch` (null: the
 * default branch) that the index has read, are issue files whose last indexed change touched only
 * the board's order key (a reorder), or no value at all (front matter reformatted, a trailing
 * space): neither rings a watch. `#body` in changed_keys (the text changed too), a rebuild's NULL,
 * or, for a reorder, no board: not quiet. One read of the config, one of the rows.
 */
export function reorderedOnly(
  sql: SqlStorage,
  branch: string | null,
  paths: readonly string[],
): Set<string> {
  const row = sql
    .exec<{ config: string | null }>(
      "SELECT config FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
  if (row === undefined) return new Set();
  const parsed = storedConfig(row.config);
  const rows = sql
    .exec<{ path: string; project: string; changed_keys: string | null }>(
      `SELECT path, project, changed_keys FROM record_issues WHERE kind = 'issue' AND branch IS ? AND path IN (SELECT value FROM json_each(?))`,
      branch,
      JSON.stringify(paths),
    )
    .toArray();
  // Each issue's order key is its project's schema's: read once per project.
  const rankOf = new Map<string, string | undefined>();
  const out = new Set<string>();
  for (const r of rows) {
    if (r.changed_keys === null) continue;
    const keys = JSON.parse(r.changed_keys) as string[];
    if (keys.length === 0) {
      out.add(r.path);
      continue;
    }
    if (!rankOf.has(r.project))
      rankOf.set(r.project, schemaOf(sql, parsed, r.project)?.rank);
    const order = rankOf.get(r.project);
    if (
      order !== undefined &&
      keys.length > 0 &&
      keys.every((k) => k === order)
    )
      out.add(r.path);
  }
  return out;
}

/** Whether any of `paths` is an indexed issue file (kind issue) on `branch` (null: the default branch). One read. */
export function hasIssueFiles(
  sql: SqlStorage,
  branch: string | null,
  paths: readonly string[],
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM record_issues WHERE kind = 'issue' AND branch IS ? AND path IN (SELECT value FROM json_each(?)) LIMIT 1",
        branch,
        JSON.stringify(paths),
      )
      .toArray().length > 0
  );
}

/** The tip the issue index last read for `branch` (null: the default branch), or undefined. */
export function issuesTip(
  sql: SqlStorage,
  branch: string | null,
): string | undefined {
  if (branch === null) return metaGet(sql, "issues_from");
  const s = metaGet(sql, "issues_sources");
  if (s === undefined) return undefined;
  const tip = (JSON.parse(s) as Record<string, unknown>)[branch];
  return typeof tip === "string" ? tip : undefined;
}

/** True while a rebuild of the index has pages to go (the alarm comes back for them). */
export function issuesBuilding(sql: SqlStorage): boolean {
  return metaGet(sql, "issues_cursor") !== undefined;
}

/**
 * One page of a rebuild, without the summary (`summary: false`): engine 1, no D1. True while more
 * pages remain. A tip that moved since the rebuild began leaves it to the next full compute.
 */
export async function issuesPage(
  env: Env,
  sql: SqlStorage,
  transaction: <T>(fn: () => T) => T,
  st: {
    key: string;
    packs: string[];
    head: string | null;
    refs: { name: string; oid: string }[];
  },
): Promise<boolean> {
  const tips: Tips = st.refs
    .filter((r) => r.name.startsWith("refs/heads/"))
    .map((r) => [r.name, r.oid]);
  const ask = issuesAsk(sql, tips, st.head);
  if (!("cursor" in ask)) return false;
  const since = notedNow(sql);
  const raw = await codeJson<RawIndexOnly>(env, st.key, "record", st.packs, {
    head: st.head,
    tips,
    issues: ask,
    places: placesKept(sql),
    summary: false,
  });
  const issues = raw.githost ? raw.issues : null;
  // Deciders' logins: one D1 query, only when the page has a decided file.
  const who = await people(env, indexEmails(issues));
  transaction(() => applyIssues(sql, ask, issues, who, notedSince(sql, since)));
  return issuesBuilding(sql);
}

/** Whether the repository has a record (its last compute found .githost/): GET /api/repos/:repo's `record`. */
export function hasRecord(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ githost: number }>(
        "SELECT githost FROM record_summary WHERE id = 1",
      )
      .toArray()[0]?.githost === 1
  );
}

/** Everything strictly below project `p`, as a range on a path column (the root: every other path). */
function below(p: string, col: string): { where: string; args: string[] } {
  return p === ""
    ? { where: `${col} != ''`, args: [] }
    : { where: `${col} > ? AND ${col} < ?`, args: [`${p}/`, `${p}0`] };
}
function within(page: string, path: string | null): boolean {
  return (
    page === "" ||
    path === page ||
    (path !== null && path.startsWith(`${page}/`))
  );
}

/**
 * A page of the record for a viewer: the root's (`project` ""), or a project's. Null: the
 * repository has no .githost/, so no record; "no-project": no such project. Its for_you lines are
 * the owner's: the repository's administrators (`owner`) see them, others none. DO SQL only.
 */
export function readRecord(
  sql: SqlStorage,
  viewer: Viewer,
  page = "",
): RecordSummary | "no-project" {
  const row = sql
    .exec<{
      githost: number;
      body: string;
      computed_at: number;
      config: string | null;
    }>(
      "SELECT githost, body, computed_at, config FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
  // No pass yet (an empty repository, or one on its way), or a row from before the convention
  // (record migration 21 marked it stale): every part empty, `pending` while a pass is due.
  if (row === undefined || row.githost === 0) {
    if (page !== "") return "no-project";
    const config = storedConfig(null);
    return {
      config: configOf(
        config,
        folderOf(config, "issues"),
        folderOf(config, "decisions"),
      ),
      config_error: null,
      config_warnings: [],
      ref: null,
      built_from: null,
      computed_at: row?.computed_at ?? null,
      pending: recordStale(sql),
      project: null,
      status: null,
      plan: null,
      projects: [],
      projects_total: 0,
      projects_truncated: false,
      notes: [],
      branches: [],
      branches_total: 0,
      branches_truncated: false,
      activity: [],
      activity_more: false,
      for_you: [],
      decisions: null,
      issues: null,
    };
  }
  // A summary stored before the rename holds `places`: the config is read from the stored config
  // instead, so that key is left behind.
  const { places: _places, ...body } = JSON.parse(row.body) as Stored & {
    places?: unknown;
  };
  // A summary computed before activity rows had `project`: record migration 18 marked it stale,
  // and this read armed its compute. Until it lands (seconds), rows read "" and the page is pending.
  const unprojected = body.activity.some(
    (a: Partial<Activity>) => a.project === undefined,
  );
  body.activity = body.activity.map(projected);
  const count = (p: string) => {
    const b = below(p, "path");
    return sql
      .exec<{ n: number }>(
        `SELECT count(*) AS n FROM record_projects WHERE ${b.where}`,
        ...b.args,
      )
      .one().n;
  };
  const self = sql
    .exec<{ body: string; doc: string | null }>(
      "SELECT body, doc FROM record_projects WHERE path = ?",
      page,
    )
    .toArray()[0];
  if (self === undefined && page !== "") return "no-project";
  const project: Project | null =
    self === undefined
      ? null
      : {
          ...(JSON.parse(self.body) as Omit<Project, "below">),
          below: count(page),
        };
  // Sub-projects, active first; each one's count below is a range on the key.
  const children = sql
    .exec<{ body: string; below: number }>(
      `SELECT body, (SELECT count(*) FROM record_projects d WHERE d.path > c.path || '/' AND d.path < c.path || '0') AS below
       FROM record_projects c WHERE parent = ? ORDER BY last_at IS NULL, last_at DESC, path LIMIT ?`,
      page,
      PAGE_PROJECTS,
    )
    .toArray()
    .map((r) => ({
      ...(JSON.parse(r.body) as Omit<Project, "below">),
      below: r.below,
    }));
  const total = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM record_projects WHERE parent = ?",
      page,
    )
    .one().n;
  const forYou = viewer.owner
    ? body.for_you.filter((f) => within(page, f.project))
    : [];
  const config = storedConfig(row.config);
  const issues = folderOf(config, "issues");
  const decisions = folderOf(config, "decisions");
  const common = {
    ...body,
    // Read from the stored config, so a summary computed before a key was listed has it too.
    config: configOf(config, issues, decisions),
    issues: issues === null ? null : readAssigned(sql, viewer, page, config),
    decisions: decisions === null ? null : readDecisions(sql, viewer, page),
    computed_at: row.computed_at,
    pending: unprojected,
    project,
    projects: children,
    projects_total: total,
    for_you: forYou,
    // The root's activity is the engine's window of recent commits (record.rs), not a list to page.
    activity_more: false,
  };
  if (page === "") return common;
  // A project page: its own and its sub-projects' work on any branch, newest first, each once.
  const b = below(page, "project");
  const activityRows = sql
    .exec<{ body: string }>(
      `SELECT body, max(at) AS at FROM record_activity WHERE project = ? OR (${b.where}) GROUP BY sha ORDER BY at DESC, min(rowid) LIMIT ?`,
      page,
      ...b.args,
      PAGE_ACTIVITY + 1,
    )
    .toArray();
  const activity = activityRows
    .slice(0, PAGE_ACTIVITY)
    .map((r) => projected(JSON.parse(r.body) as Activity));
  return {
    ...common,
    status:
      self === undefined || self.doc === null
        ? null
        : (JSON.parse(self.doc) as StatusDoc),
    plan: project?.plan ?? null,
    notes: body.notes.filter((n) => within(page, n.project)),
    branches: [],
    branches_total: 0,
    branches_truncated: false,
    activity,
    activity_more: activityRows.length > PAGE_ACTIVITY,
  };
}

/** An activity row stored before rows had `project` (record migration 18): "" until recomputed. */
function projected(
  a: Partial<Pick<Activity, "project">> & Omit<Activity, "project">,
): Activity {
  return { ...a, project: a.project ?? "" };
}

// ---- the board (docs/API.md "The board") ----

/** Cards a column shows, at most ("n more" past it). */
export const BOARD_CARDS = 50;

export type Card = {
  path: string;
  project: string;
  title: string;
  /** Its column: its state when its schema lists it, or when it's an unlisted state with a column of its own; null ("No state") otherwise. */
  column: string | null;
  /** Its state as written, in or out of the schema; null when it has none. */
  state: string | null;
  /** Its rank as written; ordered as a number, lower first, non-numbers after. */
  rank: string | null;
  assignees: string[];
  /** Each assignee (as written) and when they last updated a ref in this repository (a push, a merge, a branch made or deleted; ISO 8601), or null if never (docs/api/record.md "Board"). */
  assignees_active: Record<string, string | null>;
  labels: string[];
  /** When the file last changed: its newest commit's time (ISO 8601); null when unknown (docs/api/record.md "Times"). */
  updated: string | null;
  /** The branch the card is read from: its project's branch (`project/{name}`) when it has one; null for the default branch. */
  branch: string | null;
  /** Both its project's branch and the default branch changed it since they last met; it's read from the branch (docs/api/record.md "Issues on a project's branch"). */
  diverged: boolean;
  /** Its comments (shape C: the files in `<slug>/` beside it). */
  comments: number;
  /** The newest comment's author and time (by the commit that added it); null without comments, or when that commit wasn't found. */
  last_comment: Asker | null;
  /** The later of `updated` and the newest comment's time (ISO 8601); null when neither is known. */
  activity:
    | string
    | null /** The issue its `parent:` names (resolved, as the conversation reads it); title null when the index holds no issue there. Null without one. */;
  parent: { path: string; title: string | null } | null;
  /** Its direct children: how many, how many in the page schema's closed state (its state's last value), and how many open ones are due after it (`late`, 0 when it has no date). Null without children. */
  children: { total: number; closed: number; late: number } | null;
  /** The date it's needed by (its schema's due key, YYYY-MM-DD); null without one, or when it isn't a date. */
  due: string | null;
  /** When the work starts (front matter `start`, YYYY-MM-DD); null without one. Prototype (roadmap-ux): read beside `due`, not yet renamable. */
  start?: string | null;
  /** Open, and its date has passed (UTC, by the host's clock). */
  past_due: boolean;
  /**
   * Its own project's schema, when that project below the page has one of its own: the keys and
   * states the card is placed and moved by (the nearest schema file wins whole). Null: the page's.
   */
  schema: CardSchema | null;
};
export type CardSchema = {
  /** The project whose schema file it is. */
  project: string;
  column: string;
  order: string;
  /** The key naming its date (`due`, unless x-githost renames it). */
  due: string;
  /** Its state values in order; the last is closed. */
  states: string[];
};
/** A folder's README (`README.md`, any case): its description, never a card or a decision. */
export type Description = {
  path: string;
  markdown: string;
  truncated: boolean;
  branch: string | null;
};
export type Board = {
  /** The page's project ("" for the root); the board rolls up its issues and those of the projects below it. */
  project: string;
  /** The page's schema's state key (the columns) and rank key (the order): `state` and `rank` unless `x-githost` names others. */
  column: string;
  order: string;
  /** The schema the columns come from (issue-schema.ts): its file, "default", or ".githost/config (deprecated)". */
  schema: { source: string; warnings: string[] };
  /** The closed column: the state's last value. */
  closed: string | null;
  /** The `due` filter it was read with: only cards due on or before it. Null without one. */
  due: string | null;
  /** The page's schema's state values in order: what its own cards move among (a card with `schema` moves among its own). */
  states: string[];
  /** The issue index is being rebuilt: the cards are its last complete build. */
  pending: boolean;
  /** The commit the index was built from. */
  built_from: string | null;
  /**
   * "No state" (value null) first when any issue has none, then the schema's state values in order,
   * empty ones too. Before the closed one, while they hold cards: a state of a project below with a
   * schema of its own that this one lacks, then a state set that no schema here lists (`unlisted`,
   * at most 20, most used first; any others stay in "No state").
   */
  columns: ({
    value: string | null;
    count: number;
    cards: Card[];
    /** A state set that no schema here lists. */
    unlisted: boolean;
  } & ColumnDetails)[];
  /** States in use that the issues' own schemas don't list, most used first (at most 20): suggestions to add, never errors. */
  outside: { value: string; count: number }[];
  /** More states are in use unlisted than `outside` names: their cards are in "No state". */
  outside_more: boolean;
  /** The page's own issue folder's README; null without one. */
  description: Description | null;
};

const KEY = /^[A-Za-z0-9_-]{1,64}$/;

/** Unlisted states a board gives columns of their own, most used first; the rest stay in "No state". */
const OUTSIDE_COLUMNS = 20;

function strings(v: unknown): string[] {
  return typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
}

/** SQL: whether the text `x` is a plain number (`-?digits(.digits)?`), as a rank must be to sort as one. */
/** SQL: whether text `x` is a plain decimal (the board compares those as numbers). */
export const NUMERIC = (x: string) => `(
  (CASE WHEN substr(${x}, 1, 1) = '-' THEN substr(${x}, 2) ELSE ${x} END) GLOB '[0-9]*'
  AND (CASE WHEN substr(${x}, 1, 1) = '-' THEN substr(${x}, 2) ELSE ${x} END) NOT GLOB '*[^0-9.]*'
  AND ${x} NOT GLOB '*.*.*' AND ${x} NOT GLOB '*.')`;

/**
 * A project's board, from the issue index: its schema's state values are the columns, in order
 * (issue-schema.ts); each column's first BOARD_CARDS cards by rank, compared as numbers, lower
 * first, then those without a numeric rank by path; and its count. Null: no record; "no-project";
 * "no-board": no `issues:` in the config.
 */
export function readBoard(
  sql: SqlStorage,
  page = "",
  /** Only cards due on or before this date (YYYY-MM-DD). */
  due?: string,
): Board | "no-project" | "no-board" {
  const row = sql
    .exec<{ config: string | null }>(
      "SELECT config FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
  // No pass yet, or one from before the convention (record migration 21 marks it stale): the
  // convention's places, until the pass lands.
  if (
    page !== "" &&
    sql.exec("SELECT 1 FROM record_projects WHERE path = ?", page).toArray()
      .length === 0
  )
    return "no-project";
  const schema = schemaOf(sql, storedConfig(row?.config ?? null), page);
  if (schema === undefined) return "no-board";
  const column = schema.state.key;
  const order = schema.rank;
  const listed = schema.state.values;
  const inRange = below(page, "record_issues.project");
  const dueKey = KEY.test(schema.due) ? schema.due : "due";
  const own = ownSchemas(sql, storedConfig(row?.config ?? null), page, schema);
  // Each issue's keys and states: its project's own schema's (`own`, by project), else the page's.
  // The issues with their state (`raw`), column (the state when its schema lists it) and numeric rank.
  const cards = `WITH s AS (
       SELECT key AS sp, json_extract(value, '$.c') AS sc, json_extract(value, '$.o') AS so,
         json_extract(value, '$.d') AS sd, json_extract(value, '$.v') AS sv FROM json_each(?)
     ), b AS (
       SELECT path, record_issues.project, title, front, at, branch, parent, diverged,
         COALESCE(s.sv, ?) AS states,
         CAST(COALESCE(json_extract(front, COALESCE(s.sc, ?) || '[0]'), json_extract(front, COALESCE(s.sc, ?))) AS TEXT) AS raw,
         CAST(COALESCE(json_extract(front, COALESCE(s.so, ?) || '[0]'), json_extract(front, COALESCE(s.so, ?))) AS TEXT) AS rnk,
         CAST(COALESCE(json_extract(front, COALESCE(s.sd, ?) || '[0]'), json_extract(front, COALESCE(s.sd, ?))) AS TEXT) AS due
       FROM record_issues LEFT JOIN s ON s.sp = record_issues.project
       WHERE kind = 'issue' AND (record_issues.project = ? OR (${inRange.where}))
     ), c AS (
       SELECT *, CASE WHEN raw IN (SELECT value FROM json_each(states)) THEN raw END AS col,
         CASE WHEN rnk IS NOT NULL AND ${NUMERIC("rnk")} THEN CAST(rnk AS REAL) END AS num
       FROM b
       -- \`due=\`: only cards with a date on or before it (an ISO date compares as text).
       WHERE ? IS NULL OR (due GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND due <= ?)
     )`;
  const args = [
    JSON.stringify(
      Object.fromEntries(
        [...own.byProject].map(([p, o]) => [
          p,
          {
            c: `$."${o.column}"`,
            o: `$."${o.order}"`,
            d: `$."${o.due}"`,
            v: JSON.stringify(o.states),
          },
        ]),
      ),
    ),
    JSON.stringify(listed),
    `$."${column}"`,
    `$."${column}"`,
    `$."${order}"`,
    `$."${order}"`,
    `$."${dueKey}"`,
    `$."${dueKey}"`,
    page,
    ...inRange.args,
    due ?? null,
    due ?? null,
  ];
  // States set that their schemas don't list, most used first: suggestions to add, and columns of
  // their own (at most 20, as `outside` names them), so "No state" means only none.
  // One past them says there are more (outside_more).
  const outsideRows = sql
    .exec<{ value: string; count: number }>(
      `${cards}
       SELECT raw AS value, COUNT(*) AS count FROM c WHERE col IS NULL AND raw IS NOT NULL AND raw <> ''
       GROUP BY raw ORDER BY count DESC, raw LIMIT ?`,
      ...args,
      OUTSIDE_COLUMNS + 1,
    )
    .toArray();
  const outside = outsideRows.slice(0, OUTSIDE_COLUMNS);
  // Each card's column (`place`): its state when its schema lists it, else when it's one of those.
  const rows = sql
    .exec<{
      path: string;
      project: string;
      title: string;
      front: string;
      at: number;
      raw: string | null;
      place: string | null;
      rnk: string | null;
      total: number;
      branch: string | null;
      parent: string | null;
      diverged: number;
    }>(
      `${cards}, p AS (
         SELECT *, COALESCE(col, CASE WHEN raw IN (SELECT value FROM json_each(?)) THEN raw END) AS place FROM c
       ), n AS (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY place ORDER BY num IS NULL, num, path) AS rn,
           COUNT(*) OVER (PARTITION BY place) AS total FROM p
       )
       SELECT path, project, title, front, at, raw, place, rnk, total, branch, parent, diverged FROM n WHERE rn <= ? ORDER BY rn`,
      ...args,
      JSON.stringify(outside.map((o) => o.value)),
      BOARD_CARDS,
    )
    .toArray();
  // The page's schema's columns' color, description and limit (`x-columns`); others have none.
  const details = columnDetails(schema.schema, schema.state.key);
  const detailsAt = (v: string | null): ColumnDetails =>
    (v !== null && listed.includes(v) ? details.get(v) : undefined) ?? {
      color: null,
      description: null,
      limit: null,
    };
  const byValue = new Map<string | null, Board["columns"][number]>();
  const col = (v: string | null) => {
    let c = byValue.get(v);
    if (c === undefined)
      byValue.set(
        v,
        (c = {
          value: v,
          count: 0,
          cards: [],
          unlisted:
            v !== null &&
            !listed.includes(v) &&
            !own.schemas.some((o) => o.states.includes(v)),
          ...detailsAt(v),
        }),
      );
    return c;
  };
  const talk = commentsOf(
    sql,
    rows.map((r) => r.path),
  );
  const family = familyOf(sql, rows, column, schema.state.closed, dueKey);
  // A card's date, by its own schema's key, and whether it's past: open by its own closed state.
  const dated = (
    front: Record<string, unknown>,
    o: CardSchema | undefined,
    state: string | null,
  ): Pick<Card, "due" | "past_due" | "start"> => {
    const d = dueOf(front[o?.due ?? dueKey]);
    const closed =
      o !== undefined ? (o.states.at(-1) ?? null) : schema.state.closed;
    return {
      due: d,
      start: dueOf(front["start"]),
      past_due: pastDue(d, closed === null || state !== closed),
    };
  };
  const active = activeOf(sql, rows);
  for (const r of rows) {
    // A list where a value belongs reads as its first item (the query's raw and rnk), as a card sits in one column.
    const front = JSON.parse(r.front) as Record<string, unknown>;
    const c = col(r.place);
    c.count = r.total;
    c.cards.push({
      path: r.path,
      project: r.project,
      title: r.title,
      column: r.place,
      state: r.raw,
      rank: r.rnk,
      assignees: strings(front["assignees"]),
      assignees_active: active(strings(front["assignees"])),
      labels: strings(front["labels"]),
      updated: when(r.at),
      branch: r.branch,
      diverged: r.diverged === 1,
      ...cardTalk(talk.get(r.path), r.at),
      ...family(r),
      ...dated(front, own.byProject.get(r.project), r.raw),
      schema: own.byProject.get(r.project) ?? null,
    });
  }
  const columns: Board["columns"] = [];
  const none = byValue.get(null);
  if (none !== undefined) columns.push(none);
  // States only projects below have, while they hold cards: in their schemas' order (by project),
  // before the closed column, so what's still open reads before what's done.
  // Then states set that no schema here lists, most used first, as `outside` orders them.
  const extra = Array.from(
    new Set([
      ...own.schemas.flatMap((o) =>
        o.states.filter((v) => !listed.includes(v)),
      ),
      ...outside.map((o) => o.value).filter((v) => !listed.includes(v)),
    ]),
  ).flatMap((v) => {
    const c = byValue.get(v);
    return c === undefined ? [] : [c];
  });
  const closedAt =
    schema.state.closed === null ? -1 : listed.indexOf(schema.state.closed);
  listed.forEach((v, i) => {
    if (i === closedAt) columns.push(...extra);
    columns.push(
      byValue.get(v) ?? {
        value: v,
        count: 0,
        cards: [],
        unlisted: false,
        ...detailsAt(v),
      },
    );
  });
  if (closedAt < 0) columns.push(...extra);
  return {
    project: page,
    column,
    order,
    schema: { source: schema.source, warnings: schema.warnings },
    closed: schema.state.closed,
    states: listed,
    due: due ?? null,
    pending: issuesBuilding(sql) || recordStale(sql),
    built_from: metaGet(sql, "issues_from") ?? null,
    columns,
    outside,
    outside_more: outsideRows.length > OUTSIDE_COLUMNS,
    description: readDescription(sql, "issue_readme", page),
  };
}

/**
 * The projects below a board's page whose issues read by a schema of their own (a schema file in
 * their issue folder, or nearer than the page's): for each issue's project, the schema it reads by,
 * and those schemas in project order. One query for the schema files and one for the projects
 * holding issues, then each schema's (issue-schema.ts effectiveSchema), all DO SQL.
 */
function ownSchemas(
  sql: SqlStorage,
  parsed: Parsed,
  page: string,
  pageSchema: IssueSchema,
): { byProject: Map<string, CardSchema>; schemas: CardSchema[] } {
  const range = below(page, "project");
  const withFiles = sql
    .exec<{ project: string }>(
      `SELECT DISTINCT project FROM record_issues WHERE kind = 'issue_schema' AND (${range.where}) ORDER BY project`,
      ...range.args,
    )
    .toArray()
    .map((r) => r.project);
  const schemas: CardSchema[] = [];
  for (const p of withFiles) {
    const s = schemaOf(sql, parsed, p);
    // Its file may not read (the next one up applies): only a schema that's another file's counts.
    if (s === undefined || s.source === pageSchema.source) continue;
    if (!KEY.test(s.state.key) || !KEY.test(s.rank)) continue;
    schemas.push({
      project: p,
      column: s.state.key,
      order: s.rank,
      due: KEY.test(s.due) ? s.due : "due",
      states: s.state.values,
    });
  }
  const byProject = new Map<string, CardSchema>();
  if (schemas.length === 0) return { byProject, schemas };
  const projects = sql
    .exec<{ project: string }>(
      `SELECT DISTINCT project FROM record_issues WHERE kind = 'issue' AND (${range.where})`,
      ...range.args,
    )
    .toArray();
  for (const { project } of projects) {
    // The nearest: the longest project path that is this one or holds it.
    let best: CardSchema | undefined;
    for (const o of schemas)
      if (
        (project === o.project || project.startsWith(`${o.project}/`)) &&
        (best === undefined || o.project.length > best.project.length)
      )
        best = o;
    if (best !== undefined) byProject.set(project, best);
  }
  return { byProject, schemas };
}

/** GET …/record/schema?project=: a project's issue schema, from its file or the default (issue-schema.ts). */
export function readIssueSchema(
  sql: SqlStorage,
  page = "",
):
  | (IssueSchema & { project: string; pending: boolean })
  | "no-project"
  | "no-issues" {
  const row = sql
    .exec<{ config: string | null }>(
      "SELECT config FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
  // No pass yet, or one from before the convention (record migration 21 marks it stale): the
  // convention's places, until the pass lands.
  if (
    page !== "" &&
    sql.exec("SELECT 1 FROM record_projects WHERE path = ?", page).toArray()
      .length === 0
  )
    return "no-project";
  const schema = schemaOf(sql, storedConfig(row?.config ?? null), page);
  if (schema === undefined) return "no-issues";
  return {
    project: page,
    ...schema,
    pending: issuesBuilding(sql) || recordStale(sql),
  };
}

/** Each listed issue's comments: how many, and the newest (the last in conversation order). One indexed read. */
/**
 * Cards' parents and direct children (Card's `parent` and `children`), for a page of cards in the
 * same DO read: two queries whatever the page holds, each bounded by its cards. A child is closed
 * when its `column` key's first value is `closed`, the page schema's last state value.
 */
function familyOf(
  sql: SqlStorage,
  cards: {
    path: string;
    project: string;
    front: string;
    parent: string | null;
  }[],
  column: string,
  closed: string | null,
  /** The date key (KEY-checked): a child open and due after its parent is `late`. */
  due = "due",
): (c: {
  path: string;
  parent: string | null;
}) => Pick<Card, "parent" | "children"> {
  // What each card shows as its parent: the link, else the path from the top, else as written.
  const shown = new Map(
    cards.map((c) => [
      c.path,
      shownParent(sql, {
        project: c.project,
        front: storedFront(c.front),
        parent: c.parent,
      }),
    ]),
  );
  const parents = Array.from(
    new Set(
      [...shown.values()].flatMap((p) =>
        p === null || !p.found ? [] : [p.path],
      ),
    ),
  );
  const titles = new Map<string, string>();
  if (parents.length > 0)
    for (const r of sql
      .exec<{ path: string; title: string }>(
        `SELECT path, title FROM record_issues
         WHERE kind = 'issue' AND path IN (SELECT value FROM json_each(?))`,
        JSON.stringify(parents),
      )
      .toArray())
      titles.set(r.path, r.title);
  const children = new Map<
    string,
    { total: number; closed: number; late: number }
  >();
  const d = KEY.test(due) ? due : "due";
  const dateOf = (t: string) =>
    `CAST(COALESCE(json_extract(${t}.front, '$."${d}"[0]'), json_extract(${t}.front, '$."${d}"')) AS TEXT)`;
  const isDate = (x: string) =>
    `${x} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`;
  if (cards.length > 0 && KEY.test(column))
    for (const r of sql
      .exec<{ parent: string; total: number; closed: number; late: number }>(
        `SELECT c.parent, COUNT(*) AS total, SUM(c.shut) AS closed,
           SUM(CASE WHEN c.shut = 0 AND ${isDate("c.due")} AND ${isDate("p.due")} AND c.due > p.due THEN 1 ELSE 0 END) AS late
         FROM (
           SELECT parent, ${dateOf("i")} AS due,
             CASE WHEN ? IS NOT NULL AND CAST(COALESCE(json_extract(i.front, '$."${column}"[0]'),
               json_extract(i.front, '$."${column}"')) AS TEXT) = ? THEN 1 ELSE 0 END AS shut
           FROM record_issues i
           WHERE i.kind = 'issue' AND i.parent IN (SELECT value FROM json_each(?))
         ) c
         LEFT JOIN (
           SELECT path, ${dateOf("q")} AS due FROM record_issues q
           WHERE q.kind = 'issue' AND q.path IN (SELECT value FROM json_each(?))
         ) p ON p.path = c.parent
         GROUP BY c.parent`,
        closed,
        closed,
        JSON.stringify(cards.map((c) => c.path)),
        JSON.stringify(cards.map((c) => c.path)),
      )
      .toArray())
      children.set(r.parent, {
        total: r.total,
        closed: r.closed,
        late: r.late,
      });
  return (c) => {
    const p = shown.get(c.path) ?? null;
    return {
      parent:
        p === null
          ? null
          : {
              path: p.path,
              title: p.found ? (titles.get(p.path) ?? null) : null,
            },
      children: children.get(c.path) ?? null,
    };
  };
}

/**
 * When each assignee of `rows` last updated a ref here: one query over the logins they name (case
 * aside, a leading "@" allowed, as `assignees` is matched), each a seek on ref_log's
 * (lower(agent), at) index. → a card's map, by each assignee as written.
 */
function activeOf(
  sql: SqlStorage,
  rows: { front: string }[],
): (assignees: string[]) => Record<string, string | null> {
  const key = (l: string) => l.replace(/^@/, "").toLowerCase();
  const logins = [
    ...new Set(
      rows.flatMap((r) =>
        strings((JSON.parse(r.front) as Front)["assignees"]).map(key),
      ),
    ),
  ].filter((l) => l !== "");
  const at = new Map<string, number>();
  if (logins.length > 0)
    for (const r of sql
      .exec<{ login: string; at: number | null }>(
        "SELECT l.value AS login, (SELECT MAX(at) FROM ref_log WHERE lower(agent) = l.value) AS at FROM json_each(?) l",
        JSON.stringify(logins),
      )
      .toArray())
      if (r.at !== null) at.set(r.login, r.at);
  return (assignees) =>
    Object.fromEntries(
      assignees.map((a) => {
        const t = at.get(key(a));
        return [a, t === undefined ? null : new Date(t).toISOString()];
      }),
    );
}

function commentsOf(
  sql: SqlStorage,
  paths: string[],
): Map<string, { n: number; last: Asker | null; lastAt: number }> {
  const out = new Map<
    string,
    { n: number; last: Asker | null; lastAt: number }
  >();
  if (paths.length === 0) return out;
  // Each issue's comments counted, and the last in conversation order (the greatest sort key)
  // picked by an explicit window, its pusher by one lookup: one row per comment whatever
  // commit_pushes holds for its commit.
  const rows = sql
    .exec<{
      issue: string;
      n: number;
      last_at: number;
      asked_author: string | null;
      asked_at: number | null;
      agent: string | null;
    }>(
      `SELECT issue, n, last_at, asked_author, asked_at,
         (SELECT agent FROM commit_pushes WHERE oid = asked_sha LIMIT 1) AS agent
       FROM (
         SELECT c.issue, COUNT(*) OVER (PARTITION BY c.issue) AS n,
           ROW_NUMBER() OVER (PARTITION BY c.issue ORDER BY c.sort DESC, c.path DESC) AS rn,
           COALESCE(c.asked_at, c.at) AS last_at, c.asked_author, c.asked_at, c.asked_sha
         FROM record_issues c
         WHERE c.kind = 'comment' AND c.issue IN (SELECT value FROM json_each(?))
       ) WHERE rn = 1`,
      JSON.stringify(paths),
    )
    .toArray();
  for (const r of rows)
    out.set(r.issue, {
      n: r.n,
      last: askerOf(r.asked_author, r.asked_at, r.agent),
      lastAt: r.last_at,
    });
  return out;
}

/** A card's comment count, newest comment and latest activity. */
function cardTalk(
  t: { n: number; last: Asker | null; lastAt: number } | undefined,
  at: number,
): Pick<Card, "comments" | "last_comment" | "activity"> {
  return {
    comments: t?.n ?? 0,
    last_comment: t?.last ?? null,
    activity: when(Math.max(at, t?.lastAt ?? 0)),
  };
}

/**
 * A comment's place in its conversation: its file name's date prefix (`YYYY-MM-DD`, a real date),
 * else the date of the commit that added it; then that commit's time (`added`, ms; the pass's when
 * the commit wasn't found); then its path. So two comments of one date come in the order they
 * were added, not by author, and an undated name sits where its commit's time puts it.
 */
export function commentSort(path: string, added: number): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(name);
  const named =
    m === null
      ? undefined
      : new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const date =
    named !== undefined &&
    m !== null &&
    named.toISOString().slice(0, 10) === m[0]
      ? m[0]
      : new Date(added).toISOString().slice(0, 10);
  return `${date}|${String(Math.max(0, added)).padStart(16, "0")}|${tieOrder(path)}`;
}

/**
 * Two comments added in the same second: by name without `.md`, a numeric `-N` suffix compared as
 * a number, none first, so `x.md`, `x-2.md`, `x-10.md` keep the order they were written in
 * (by path, `-` sorts before `.`, and `-10` before `-2`).
 */
function tieOrder(path: string): string {
  const stem = path.endsWith(".md") ? path.slice(0, -3) : path;
  const m = /^(.*)-(\d{1,12})$/.exec(stem);
  return m === null ? stem : `${m[1]}\u0001${(m[2] ?? "").padStart(12, "0")}`;
}

/** Comments a conversation page holds at most. */
export const CONVERSATION_PAGE = 50;
/** How deep the REST comment list of an issue file reads: a file's comments are read through its
 *  conversation, CONVERSATION_PAGE at a time, so the list stops here and the cursor reads on. */
export const MAX_FILE_COMMENTS = 1000;

/** One entry of a conversation: the issue's opening text, or a comment. */
export type Entry = {
  path: string;
  /** Who added the file, from the commit that added it; null when that commit wasn't found (unknown, never guessed). */
  author: Asker | null;
  /** The text after any front matter, at most 16 KiB. */
  markdown: string;
  /** Cut at 16 KiB: the whole file is at `path` (GET …/contents). */
  truncated: boolean;
  /** When it last changed, if that was after the commit that added it (an edit); null otherwise. */
  edited: string | null;
  /** The agents its commenter asked to look now (issues/reach.ts); absent when none. */
  reach?: ReachMark[] | undefined;
};
/** One commit in an issue's history (docs/api/record.md "History"). */
export type HistoryEntry = {
  sha: string;
  /** The commit's author time (ISO 8601). */
  at: string;
  /** The commit's author, as the directory knows them. */
  author: { login: string | null; name: string };
  /** Who pushed the commit, when the host recorded it (commit_pushes); null when unknown. */
  pushed_by: string | null;
  /** state, assignees, labels and rank, where this commit changed them: null where absent. */
  changed: Record<string, { old: FrontValue | null; new: FrontValue | null }>;
  /** The text after the front matter changed. */
  body: boolean;
  /** Comment files the commit added or changed. */
  comments: string[];
};
/** An issue's history: the last HISTORY_KEEP commits that changed its file or its comments. */
export type History = {
  /** Newest first. */
  entries: HistoryEntry[];
  /**
   * Null when `entries` reach back to the commit that created the file. Else where the earlier
   * history is: "dropped" (past HISTORY_KEEP, or a push too long to walk), or "not_indexed" (it
   * predates the history index). Either way it is in git's log of `path`.
   */
  earlier: "dropped" | "not_indexed" | null;
  /** The file whose git log holds the whole history (`git log --follow -- <path>`). */
  path: string;
};
/** An issue file and a page of its comments (docs/api/record.md "Conversations"). */
export type Conversation = {
  path: string;
  project: string;
  title: string;
  /** Its front matter, whole: strings and lists of strings. */
  front: Front;
  /** The branch it is read from: its project's branch when it has one; null for the default branch. */
  branch: string | null;
  /** Both its project's branch and the default branch changed it since they last met (docs/api/record.md "Issues on a project's branch"). */
  diverged: boolean;
  /** When the file last changed (ISO 8601); null when unknown (docs/api/record.md "Times"). */
  updated: string | null;
  opening: Entry;
  /** All its comments, past this page too. */
  count: number;
  /** Comments after `cursor` in conversation order (commentSort: a name's date, then when each was added), at most CONVERSATION_PAGE. */
  comments: Entry[];
  /** The cursor for the next page (opaque); null on the last page. */
  next: string | null;
  /** The issue index is being rebuilt: this is its last complete build. */
  pending: boolean;
  /** Its history: the last HISTORY_KEEP commits that changed it or its comments. */
  history: History;
};

/** An issue's history (docs/api/record.md "History"): two indexed reads. */
export function subjectHistory(sql: SqlStorage, path: string): History {
  const rows = sql
    .exec<{
      sha: string;
      at: number;
      author: string;
      changed: string;
      body: number;
      comments: string;
      agent: string | null;
    }>(
      `SELECT h.sha, h.at, h.author, h.changed, h.body, h.comments, cp.agent
       FROM record_history h LEFT JOIN commit_pushes cp ON cp.oid = h.sha
       WHERE h.subject = ? ORDER BY h.seq DESC LIMIT ?`,
      path,
      HISTORY_KEEP,
    )
    .toArray();
  const s = sql
    .exec<{ created: number; dropped: number }>(
      "SELECT created, dropped FROM record_history_subjects WHERE subject = ?",
      path,
    )
    .toArray()[0];
  const earlier =
    s !== undefined && s.dropped > 0
      ? "dropped"
      : s?.created === 1
        ? null
        : "not_indexed";
  return {
    entries: rows.map((r) => {
      const w = JSON.parse(r.author) as Who;
      return {
        sha: r.sha,
        at: new Date(r.at).toISOString(),
        author: { login: w.login, name: w.name },
        pushed_by: r.agent,
        changed: JSON.parse(r.changed) as HistoryEntry["changed"],
        body: r.body === 1,
        comments: JSON.parse(r.comments) as string[],
      };
    }),
    earlier,
    path,
  };
}

type EntryRow = {
  path: string;
  body: string | null;
  asked_author: string | null;
  asked_at: number | null;
  agent: string | null;
  /** When the file last changed (its own last commit). */
  at: number;
  /** A comment's judged reach choices (file_comment_ids.reach, issues/reach.ts); null for an issue's opening. */
  reach: string | null;
};

function entryOf(r: EntryRow): Entry {
  const body = r.body ?? "";
  const truncated = body.endsWith("\u0000");
  const reach = marksOf(r.reach);
  return {
    path: r.path,
    author: askerOf(r.asked_author, r.asked_at, r.agent),
    markdown: truncated ? body.slice(0, -1) : body,
    truncated,
    // Changed since the commit that added it: an edit, by git or through githost.
    edited: r.asked_at !== null && r.at > r.asked_at ? when(r.at) : null,
    ...(reach.length > 0 ? { reach } : {}),
  };
}

/**
 * GET …/record/conversation?path=&cursor=: an issue file and a page of its comments, from the
 * index alone. Two indexed reads (the issue, then the page with its count); null when `path` isn't
 * an issue file the index holds.
 */
export function readConversation(
  sql: SqlStorage,
  path: string,
  cursor = "",
): Conversation | null {
  const issue = sql
    .exec<
      EntryRow & {
        project: string;
        title: string;
        front: string;
        at: number;
        branch: string | null;
        diverged: number;
      }
    >(
      `SELECT i.path, i.project, i.title, i.front, i.at, i.branch, i.diverged, i.body, i.asked_author, i.asked_at, cp.agent, NULL AS reach
       FROM record_issues i LEFT JOIN commit_pushes cp ON cp.oid = i.asked_sha
       WHERE i.path = ? AND i.kind = 'issue'`,
      path,
    )
    .toArray()[0];
  if (issue === undefined) return null;
  const page = sql
    .exec<EntryRow & { total: number; sort: string }>(
      `SELECT c.path, c.body, c.asked_author, c.asked_at, cp.agent, c.at, c.sort, x.reach,
         (SELECT COUNT(*) FROM record_issues WHERE kind = 'comment' AND issue = ?) AS total
       FROM record_issues c LEFT JOIN commit_pushes cp ON cp.oid = c.asked_sha
       LEFT JOIN file_comment_ids x ON x.path = c.path
       WHERE c.kind = 'comment' AND c.issue = ? AND c.sort > ?
       ORDER BY c.sort LIMIT ?`,
      path,
      path,
      cursor,
      CONVERSATION_PAGE + 1,
    )
    .toArray();
  const more = page.length > CONVERSATION_PAGE;
  const shown = page.slice(0, CONVERSATION_PAGE);
  const comments = shown.map(entryOf);
  const count =
    page[0]?.total ??
    sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM record_issues WHERE kind = 'comment' AND issue = ?",
        path,
      )
      .one().n;
  return {
    path: issue.path,
    project: issue.project,
    title: issue.title,
    front: JSON.parse(issue.front) as Front,
    branch: issue.branch,
    diverged: issue.diverged === 1,
    updated: when(issue.at),
    opening: entryOf(issue),
    count,
    comments,
    next: more ? (shown.at(-1)?.sort ?? null) : null,
    pending: issuesBuilding(sql) || recordStale(sql),
    history: subjectHistory(sql, issue.path),
  };
}

/**
 * A page's own folder's README: the shallowest one the index holds for the project itself (a
 * project below has its own). One indexed read.
 */
function readDescription(
  sql: SqlStorage,
  kind: "issue_readme" | "decision_readme",
  page: string,
): Description | null {
  const r = sql
    .exec<{ path: string; body: string | null; branch: string | null }>(
      "SELECT path, body, branch FROM record_issues WHERE kind = ? AND project = ? ORDER BY length(path), path LIMIT 1",
      kind,
      page,
    )
    .toArray()[0];
  if (r === undefined) return null;
  const body = r.body ?? "";
  const truncated = body.endsWith("\u0000");
  return {
    path: r.path,
    markdown: truncated ? body.slice(0, -1) : body,
    truncated,
    branch: r.branch,
  };
}

/** Issues a page lists as assigned to the viewer, at most. */
export const ASSIGNED = 20;

/**
 * The viewer's open issues: `assignees` names them (case aside, an "@" allowed, as `for:` is read),
 * and the page's schema's state isn't its closed value (issue-schema.ts). In the page's project and
 * below, newest first. An anonymous viewer has none. One query on the index.
 */
function readAssigned(
  sql: SqlStorage,
  viewer: Viewer,
  page: string,
  config: Parsed,
): Issues {
  if (viewer.login === undefined) return { for_you: [], for_you_more: false };
  const schema = schemaOf(sql, config, page);
  // Keys go into the JSON paths below, so only KEY's are used.
  const key = (v: string | undefined) =>
    v !== undefined && KEY.test(v) ? v : undefined;
  const column = key(schema?.state.key) ?? "state";
  const order = key(schema?.rank);
  const closed = schema?.state.closed ?? "done";
  const range = below(page, "project");
  const first = (front: string, k: string) =>
    `COALESCE(json_extract(${front}, '$."${k}"[0]'), json_extract(${front}, '$."${k}"'))`;
  const all = sql
    .exec<{
      path: string;
      project: string;
      title: string;
      front: string;
      at: number;
      branch: string | null;
      parent: string | null;
      diverged: number;
    }>(
      `SELECT path, project, title, front, at, branch, parent, diverged FROM record_issues
       WHERE kind = 'issue' AND (project = ? OR (${range.where}))
         AND COALESCE(${first("front", column)}, '') != ?
         AND EXISTS (SELECT 1 FROM json_each(front, '$.assignees') a WHERE lower(ltrim(a.value, '@')) = ?)
       ORDER BY at DESC, path LIMIT ?`,
      page,
      ...range.args,
      closed,
      viewer.login.toLowerCase(),
      ASSIGNED + 1,
    )
    .toArray();
  const more = all.length > ASSIGNED;
  const rows = all.slice(0, ASSIGNED);
  const talk = commentsOf(
    sql,
    rows.map((r) => r.path),
  );
  const family = familyOf(
    sql,
    rows,
    column,
    schema?.state.closed ?? null,
    key(schema?.due) ?? "due",
  );
  const active = activeOf(sql, rows);
  const cards = rows.map((r): Card => {
    const front = JSON.parse(r.front) as Record<string, unknown>;
    const one = (k: string | undefined) =>
      k === undefined ? null : (strings(front[k])[0] ?? null);
    return {
      path: r.path,
      project: r.project,
      title: r.title,
      column:
        schema?.state.values.includes(one(column) ?? "") === true
          ? one(column)
          : null,
      state: one(column),
      rank: one(order),
      assignees: strings(front["assignees"]),
      assignees_active: active(strings(front["assignees"])),
      labels: strings(front["labels"]),
      updated: when(r.at),
      branch: r.branch,
      diverged: r.diverged === 1,
      ...cardTalk(talk.get(r.path), r.at),
      ...family(r),
      // Open, as everything For you lists is.
      ...(() => {
        const d = dueOf(front[key(schema?.due) ?? "due"]);
        return { due: d, past_due: pastDue(d, true) };
      })(),
      // A list, not a board: read by the page's schema, and nothing here moves it.
      schema: null,
    };
  });
  return { for_you: cards, for_you_more: more };
}

// ---- decisions (docs/API.md "Decisions"; migrations/record/0004-decisions.sql) ----

/** Open decisions a page lists, and decided ones. */
export const DECISIONS_OPEN = 20;
export const DECISIONS_DECIDED = 10;

type DecisionRow = {
  path: string;
  project: string;
  title: string;
  front: string;
  at: number;
  blob_oid: string | null;
  body: string | null;
  decided_sha: string | null;
  decided_at: number | null;
  decided_author: string | null;
  known: number;
  p_agent: string | null;
  p_kind: string | null;
  p_at: number | null;
  asked_at: number | null;
  asked_author: string | null;
  a_agent: string | null;
  feedback_at: number | null;
  feedback_author: string | null;
  f_agent: string | null;
};

/** The columns a decision is read with: its row, and who pushed the commits that decided, asked and left feedback (commit_pushes). */
const DECISION_COLUMNS = `d.path, d.project, d.title, d.front, d.at, d.blob_oid, d.body, d.decided_sha, d.decided_at, d.decided_author, d.known,
  d.asked_at, d.asked_author, d.feedback_at, d.feedback_author,
  cp.agent AS p_agent, cp.kind AS p_kind, cp.at AS p_at, ap.agent AS a_agent, fp.agent AS f_agent
  FROM record_issues d LEFT JOIN commit_pushes cp ON cp.oid = d.decided_sha
  LEFT JOIN commit_pushes ap ON ap.oid = d.asked_sha LEFT JOIN commit_pushes fp ON fp.oid = d.feedback_sha`;

function asDecision(r: DecisionRow): Decision {
  const front = JSON.parse(r.front) as Record<string, unknown>;
  // A list where a value belongs reads as its first item.
  const first = (v: unknown): string | undefined =>
    typeof v === "string"
      ? v
      : Array.isArray(v) && typeof v[0] === "string"
        ? v[0]
        : undefined;
  // An empty `decided:` is open, as the index's query reads it.
  const value = first(front["decided"])?.trim();
  const decided = value === undefined || value === "" ? null : value;
  const author =
    r.decided_author === null
      ? undefined
      : (JSON.parse(r.decided_author) as Who);
  return {
    path: r.path,
    project: r.project,
    title: r.title,
    options: strings(front["options"]),
    recommend: first(front["recommend"]) ?? null,
    for: strings(front["for"]),
    decided,
    reported: first(front["reported"]) === "true",
    updated: new Date(r.at).toISOString(),
    decided_by:
      decided !== null &&
      r.decided_sha !== null &&
      author !== undefined &&
      r.decided_at !== null
        ? {
            sha: r.decided_sha,
            at: new Date(r.decided_at).toISOString(),
            author,
            pusher:
              r.p_agent === null
                ? null
                : {
                    login: r.p_agent,
                    kind: r.p_kind ?? "unknown",
                    at: new Date(r.p_at ?? 0).toISOString(),
                  },
          }
        : null,
    known: decided === null || r.known === 1,
    asked_by: askerOf(r.asked_author, r.asked_at, r.a_agent),
    // Feedback waits on the asker while the decision is open.
    feedback:
      decided !== null
        ? null
        : askerOf(r.feedback_author, r.feedback_at, r.f_agent),
  };
}

/** A stored author as a decision shows it, with its pusher when that isn't the author. */
function askerOf(
  author: string | null,
  at: number | null,
  pusher: string | null,
): Asker | null {
  if (author === null || at === null) return null;
  const w = JSON.parse(author) as Who;
  return {
    login: w.login,
    name: w.name,
    at: new Date(at).toISOString(),
    pushed_by:
      pusher === null || pusher.toLowerCase() === w.login?.toLowerCase()
        ? null
        : pusher,
  };
}

/** Whether `viewer` is asked for a decision: its `for` names them, or names nobody and they administer the repository. */
function askedOf(d: Decision, viewer: Viewer): boolean {
  if (d.for.length === 0) return viewer.owner;
  const me = viewer.login?.toLowerCase();
  return (
    me !== undefined &&
    d.for.some((f) => f.replace(/^@/, "").toLowerCase() === me)
  );
}

/** Whether a decision's feedback waits on this viewer: they asked it. */
function feedbackFor(d: Decision, viewer: Viewer): boolean {
  return (
    d.feedback !== null &&
    d.asked_by?.login !== null &&
    d.asked_by?.login !== undefined &&
    viewer.login !== undefined &&
    d.asked_by.login.toLowerCase() === viewer.login.toLowerCase()
  );
}

/** A page's decisions: its project's and those below it. Open ones are the files without `decided:`. */
function readDecisions(
  sql: SqlStorage,
  viewer: Viewer,
  page: string,
): Decisions {
  const range = below(page, "d.project");
  const where = `d.kind = 'decision' AND (d.project = ? OR (${range.where}))`;
  const open = `(json_extract(d.front, '$.decided') IS NULL OR json_extract(d.front, '$.decided') = '')`;
  const rows = (cond: string, order: string, limit: number) =>
    sql
      .exec<DecisionRow>(
        `SELECT ${DECISION_COLUMNS} WHERE ${where} AND ${cond} ORDER BY ${order} LIMIT ?`,
        page,
        ...range.args,
        limit,
      )
      .toArray()
      .map(asDecision);
  const openRows = rows(open, "d.at DESC, d.path", DECISIONS_OPEN);
  const total = sql
    .exec<{ n: number }>(
      `SELECT count(*) AS n FROM record_issues d WHERE ${where} AND ${open}`,
      page,
      ...range.args,
    )
    .one().n;
  // One past the page's decided ones, to say there are more (decided_more).
  const decided = rows(
    `NOT ${open}`,
    "d.decided_at IS NULL, d.decided_at DESC, d.path",
    DECISIONS_DECIDED + 1,
  );
  return {
    open: openRows,
    open_total: total,
    for_you: openRows.filter(
      (d) => askedOf(d, viewer) || feedbackFor(d, viewer),
    ),
    decided: decided.slice(0, DECISIONS_DECIDED),
    decided_more: decided.length > DECISIONS_DECIDED,
    description: readDescription(sql, "decision_readme", page),
  };
}

/**
 * One decision by path (GET /api/repos/:repo/decisions/<path>), from the index: null when there is
 * no record or no such decision. `can_decide`: the viewer may write, and is asked for it.
 */
export function readDecision(
  sql: SqlStorage,
  viewer: Viewer & { write: boolean },
  path: string,
): DecisionPage | null {
  const r = sql
    .exec<DecisionRow>(
      `SELECT ${DECISION_COLUMNS} WHERE d.kind = 'decision' AND d.path = ?`,
      path,
    )
    .toArray()[0];
  if (r === undefined) return null;
  const d = asDecision(r);
  const body = r.body ?? "";
  const truncated = body.endsWith("\u0000");
  return {
    ...d,
    oid: r.blob_oid ?? "",
    body: truncated ? body.slice(0, -1) : body,
    body_truncated: truncated,
    built_from: metaGet(sql, "issues_from") ?? null,
    viewer: (() => {
      const asked = askedOf(d, viewer);
      return {
        can_decide: asked && viewer.write,
        reason: !asked ? "not_asked" : !viewer.write ? "no_write" : null,
      };
    })(),
  };
}

/** What the conversations layer reads of a project's issues: their folder and its schema's keys. */
export type IssueKeys = {
  /** The folder `issues:` names in each project (`issues/`, trimmed); null without the key. */
  folder: string | null;
  /** The front-matter key the board groups by: the schema's state key. */
  column: string;
  /** The key it orders by: the schema's rank key, compared as numbers. */
  order: string;
  /** The value that closes an issue: the state's last value; null when the schema lists none. */
  closed: string | null;
  /** A new issue's: the state's first value; null when the schema lists none. */
  opened: string | null;
  /** The state's values in order (the board's columns); [] when the schema lists none. */
  states: string[];
  /** The key naming an issue's parent: the schema's parent key. */
  parent: string;
  /** The key naming the date it's needed by: the schema's due key. */
  due: string;
};

/**
 * A `due:` value as a date: an ISO calendar date (`2026-12-20`, a list read as its first item);
 * null for anything else, which reads as no date.
 */
export function dueOf(v: unknown): string | null {
  const s: unknown =
    typeof v === "string" ? v : Array.isArray(v) ? v[0] : undefined;
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s
    ? s
    : null;
}

/** Today in UTC (YYYY-MM-DD), from the host's clock (Date.now, which the dev clock pins). */
export const today = (): string =>
  new Date(Date.now()).toISOString().slice(0, 10);

/** Past due: open, with a date before today. */
export const pastDue = (due: string | null, open: boolean): boolean =>
  open && due !== null && due < today();

/**
 * The issue keys of `project` (the root's by default), from its schema (issue-schema.ts): the
 * stored config and the schema files' rows, a few indexed reads. Null when the repository has no record.
 */
export function issueKeys(sql: SqlStorage, project = ""): IssueKeys {
  const row = sql
    .exec<{ config: string | null }>(
      "SELECT config FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
  // No pass yet, or one from before the convention (record migration 21 marks it stale): the
  // convention's places, until the pass lands.
  const parsed = storedConfig(row?.config ?? null);
  const s = schemaOf(sql, parsed, project);
  const values = s?.state.values ?? [];
  return {
    folder: folderOf(parsed, "issues"),
    column: s?.state.key ?? "state",
    order: s?.rank ?? "rank",
    closed: s?.state.closed ?? null,
    opened: values[0] ?? null,
    states: values,
    parent: s?.parent ?? "parent",
    due: s?.due ?? "due",
  };
}

/** Issues one column rename moves, at most: one commit, one engine read with the schema file. */
export const COLUMN_MOVES = 50;
/** Index rows a column rename looks through for them, at most. */
const COLUMN_ROWS = 2000;

/**
 * What changing a project's columns touches (conversations/routes.ts, the board's columns): its
 * schema as it applies now, and with `value`, the issue files on `branch` in that state that the
 * project's own schema file governs: its own issues, and those of projects below it without a
 * schema file of their own between. At most COLUMN_MOVES; `more` when there are others.
 */
/**
 * The schema file a project's columns are written to (conversations/routes.ts changeColumns): the
 * file it reads when that's directly in its issue folder; else a new schema.yaml there.
 */
export function columnsFile(
  project: string,
  folder: string,
  schema: Pick<IssueSchema, "source" | "write_to">,
): string {
  const own = `${project === "" ? folder : `${project}/${folder}`}/`;
  return schema.source.startsWith(own) &&
    !schema.source.slice(own.length).includes("/")
    ? schema.source
    : schema.write_to;
}

export function readColumnPlan(
  sql: SqlStorage,
  project: string,
  value: string | null,
  branch: string | null,
): {
  schema: IssueSchema;
  folder: string;
  issues: string[];
  more: boolean;
  /** The column's governed issues on other branches: how many, and which branches. */
  elsewhere: { count: number; branches: string[] };
} | null {
  const row = sql
    .exec<{ config: string | null }>(
      "SELECT config FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
  // No pass yet, or one from before the convention (record migration 21 marks it stale): the
  // convention's places, until the pass lands.
  const parsed = storedConfig(row?.config ?? null);
  const folder = folderOf(parsed, "issues");
  const schema = schemaOf(sql, parsed, project);
  if (folder === null || schema === undefined) return null;
  if (value === null)
    return {
      schema,
      folder,
      issues: [],
      more: false,
      elsewhere: { count: 0, branches: [] },
    };
  const under = project === "" ? "" : `${project}/`;
  // An issue below goes by this schema when its own project's is the same: no file of its own
  // between (its source, by the same lookup, is this one's).
  const source = new Map<string, string | undefined>([
    [project, schema.source],
  ]);
  const governed = (q: string): boolean => {
    if (!source.has(q)) source.set(q, schemaOf(sql, parsed, q)?.source);
    return source.get(q) === schema.source;
  };
  const issues: string[] = [];
  let more = false;
  for (const r of sql
    .exec<{ path: string; project: string }>(
      `SELECT path, project FROM record_issues
        WHERE kind = 'issue' AND branch IS ? AND (project = ? OR substr(project, 1, length(?)) = ?)
          AND json_extract(front, '$.' || json_quote(?)) = ?
        ORDER BY path LIMIT ?`,
      branch,
      project,
      under,
      under,
      schema.state.key,
      value,
      COLUMN_ROWS,
    )
    .toArray()) {
    if (!governed(r.project)) continue;
    if (issues.length === COLUMN_MOVES) {
      more = true;
      break;
    }
    issues.push(r.path);
  }
  // The column's issues on other branches (a project's own, or the default when this is one's):
  // a rename here would leave them in the old column, so it's refused, naming where they are.
  const elsewhere = { count: 0, branches: [] as string[] };
  for (const r of sql
    .exec<{ project: string; branch: string | null; n: number }>(
      `SELECT project, branch, COUNT(*) AS n FROM record_issues
        WHERE kind = 'issue' AND branch IS NOT ? AND (project = ? OR substr(project, 1, length(?)) = ?)
          AND json_extract(front, '$.' || json_quote(?)) = ?
        GROUP BY project, branch LIMIT ?`,
      branch,
      project,
      under,
      under,
      schema.state.key,
      value,
      COLUMN_ROWS,
    )
    .toArray()) {
    if (!governed(r.project)) continue;
    elsewhere.count += r.n;
    const b = r.branch ?? "the default branch";
    if (!elsewhere.branches.includes(b)) elsewhere.branches.push(b);
  }
  return { schema, folder, issues, more, elsewhere };
}

// ---- a commit githost made, noted at once (conversations/routes.ts; read-your-writes) ----

const FRONT_BYTES = 16 * 1024;
const FRONT_KEYS = 50;
const VALUE_CHARS = 500;
const BODY_BYTES = 16 * 1024;

/** record.rs `truncate`: at most `n` characters, with "…" when cut. */
function truncateChars(s: string, n: number): string {
  // Code points, as Rust's chars are (not grapheme clusters).
  const cs = Array.from(s);
  return cs.length > n ? `${cs.slice(0, n).join("")}…` : s;
}
const unquoted = (s: string): string =>
  s.length >= 2 &&
  ((s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'")))
    ? s.slice(1, -1)
    : s;

/**
 * A file's front matter and the rest, read exactly as issues.rs `front_matter` reads it: top-level
 * strings, `[a, b]` and `- item` lists; nested maps, inline maps and block scalars skipped; at most
 * FRONT_KEYS keys of VALUE_CHARS characters; a bare key with no items an empty list, unless
 * indented lines under it make it a map (skipped).
 */
export function frontMatter(text: string): { front: Front; body: string } {
  const out: Record<string, string | string[]> = {};
  const rest = text.startsWith("---\n")
    ? text.slice(4)
    : text.startsWith("---\r\n")
      ? text.slice(5)
      : undefined;
  if (rest === undefined) return { front: {}, body: text };
  const found = rest.indexOf("\n---");
  const end = found >= 0 ? found + 1 : rest.startsWith("---") ? 0 : -1;
  if (end < 0) return { front: {}, body: text };
  const nl = rest.indexOf("\n", end);
  const bodyAt = nl < 0 ? rest.length : nl + 1;
  let listKey: string | undefined;
  const lines = rest.slice(0, end).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const l = line.trimEnd();
    if (l.trim() === "" || l.trimStart().startsWith("#")) continue;
    const start = l.trimStart();
    if (start.startsWith("- ") && (l.startsWith(" ") || l.startsWith("-"))) {
      const list = listKey === undefined ? undefined : out[listKey];
      if (Array.isArray(list))
        list.push(truncateChars(unquoted(start.slice(2).trim()), VALUE_CHARS));
      continue;
    }
    if (l.startsWith(" ") || l.startsWith("\t")) {
      // Nested: not ours, and a bare key above it opened a map, not an empty list.
      const open = listKey === undefined ? undefined : out[listKey];
      if (listKey !== undefined && Array.isArray(open) && open.length === 0)
        delete out[listKey];
      listKey = undefined;
      continue;
    }
    listKey = undefined;
    const at = l.indexOf(":");
    if (at < 0) continue;
    const k = l.slice(0, at).trim();
    const v = l.slice(at + 1).trim();
    if (k === "" || Object.keys(out).length >= FRONT_KEYS) continue;
    if (v === "") {
      out[k] = [];
      listKey = k;
    } else if (v.startsWith("[") && v.endsWith("]")) {
      out[k] = v
        .slice(1, -1)
        .split(",")
        .map((x) => unquoted(x.trim()))
        .filter((x) => x !== "")
        .map((x) => truncateChars(x, VALUE_CHARS));
    } else if (!"|>{&*!".includes(v.charAt(0))) {
      out[k] = truncateChars(unquoted(v), VALUE_CHARS);
    }
  }
  // A key with no value and no items under it is kept as an empty list (issues.rs).
  return { front: out, body: rest.slice(Math.min(bodyAt, rest.length)) };
}

/** issues.rs `title`: `title`, else the first heading, else the file name without `.md`. */
function titleOf(front: Front, body: string, path: string): string {
  const t = front["title"];
  const heading = body
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("#"))
    ?.replace(/^#+/, "")
    .trim();
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "");
  return truncateChars(
    typeof t === "string"
      ? t
      : heading !== undefined && heading !== ""
        ? heading
        : name,
    VALUE_CHARS,
  );
}

/** issues.rs `body`: the text after the front matter, at most BODY_BYTES, and whether it was cut. */
function bodyOf(text: string): { body: string; cut: boolean } {
  const body = frontMatter(text).body;
  const bytes = new TextEncoder().encode(body);
  if (bytes.length <= BODY_BYTES) return { body, cut: false };
  // A cut inside a character drops it, as floor_char_boundary does.
  return {
    body: new TextDecoder()
      .decode(bytes.slice(0, BODY_BYTES))
      .replace(/�$/, ""),
    cut: true,
  };
}

/** A commit githost made on someone's behalf, and the index files it wrote. */
export type Noted = {
  sha: string;
  /** Its time, ms. */
  at: number;
  author: Who;
  /** The project branch it went on; null for the default branch. */
  branch: string | null;
  /** Each file it wrote, with its text; null for a file it deleted. */
  files: { path: string; text: string | null }[];
};

/**
 * Read-your-writes for a commit githost made (conversations/routes.ts), in the same Repo DO call
 * that committed it: its issue and comment files go into the index through the same row writer as
 * a diff (putIssueFile), the schema counts moved as a diff moves them; a comment file it deleted
 * leaves the index, and an edited one keeps who added it. Meta isn't touched, so the
 * next record pass still diffs from its own tip and overwrites these rows with what it reads. A
 * file that isn't an issue or a comment on an indexed issue is left for that pass.
 */
export function noteCommitted(sql: SqlStorage, n: Noted): void {
  parentKeys.delete(sql);
  const keys = issueKeys(sql);
  if (keys.folder === null) return;
  const folder = keys.folder;
  const who = () => n.author;
  // The caller pushed this commit: whoever it newly assigns, it assigned.
  const pusher = () => n.author.login;
  const added = {
    sha: n.sha,
    subject: "",
    at: n.at,
    author: { name: n.author.name, email: n.author.email },
  };
  const branch = n.branch ?? undefined;
  noteNoted(
    sql,
    n.files.map((f) => f.path),
  );
  for (const file of n.files) {
    if (file.text === null) {
      // A deleted comment file leaves its issue's conversation now; anything else waits for the pass.
      const gone = sql
        .exec<{ issue: string | null; branch: string | null }>(
          "SELECT issue, branch FROM record_issues WHERE path = ? AND kind = 'comment'",
          file.path,
        )
        .toArray()[0];
      if (gone === undefined || gone.branch !== n.branch) continue;
      noteWas(sql, file.path);
      if (gone.issue !== null) noteWas(sql, gone.issue);
      sql.exec("DELETE FROM record_issues WHERE path = ?", file.path);
      continue;
    }
    const name = file.path.slice(file.path.lastIndexOf("/") + 1);
    if (SCHEMA_NAMES.includes(name)) {
      noteSchema(sql, n, folder, file.path, file.text);
      continue;
    }
    // Only Markdown files are issues and comments.
    if (!file.path.endsWith(".md")) continue;
    const f = { path: file.path, text: file.text };
    const head = frontMatter(text16(f.text));
    const { front } = head;
    const { body, cut } = bodyOf(f.text);
    const title = titleOf(front, head.body, f.path);
    const dir = f.path.slice(0, f.path.lastIndexOf("/"));
    const parent = sql
      .exec<{ project: string; branch: string | null }>(
        "SELECT project, branch FROM record_issues WHERE path = ? AND kind = 'issue'",
        `${dir}.md`,
      )
      .toArray()[0];
    if (parent !== undefined) {
      // Only where the index reads its issue from: else this would overwrite another branch's row.
      if (parent.branch !== n.branch) continue;
      // What the record pass's diff compares with (record-notify.ts): before this note.
      // An edited comment keeps who added it (keptAdder); this commit is its last change.
      const known =
        sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM record_issues WHERE path = ? AND kind = 'comment'",
            f.path,
          )
          .one().n > 0;
      noteWas(sql, f.path);
      noteWas(sql, `${dir}.md`);
      putIssueFile(
        sql,
        "record_issues",
        {
          path: f.path,
          project: parent.project,
          kind: "comment",
          issue: `${dir}.md`,
          title,
          front,
          branch,
          body,
          body_truncated: cut,
          ...(known ? {} : { added_by: added }),
          changed_by: added,
        },
        n.at,
        n.sha,
        who,
        pusher,
      );
      continue;
    }
    const was = sql
      .exec<{ project: string; front: string; branch: string | null }>(
        "SELECT project, front, branch FROM record_issues WHERE path = ? AND kind = 'issue'",
        f.path,
      )
      .toArray()[0];
    // A new issue's project: the deepest one whose issue folder holds it.
    const project =
      was?.project ??
      sql
        .exec<{ path: string }>(
          `SELECT path FROM record_projects
           WHERE substr(?, 1, length(CASE path WHEN '' THEN ? ELSE path || '/' || ? END) + 1) = (CASE path WHEN '' THEN ? ELSE path || '/' || ? END) || '/'
           ORDER BY length(path) DESC LIMIT 1`,
          f.path,
          folder,
          folder,
          folder,
          folder,
        )
        .toArray()[0]?.path;
    // A README describes its folder: never an issue (issues.rs is_readme).
    const readme =
      f.path.slice(f.path.lastIndexOf("/") + 1).toLowerCase() === "readme.md";
    if (project === undefined || readme) continue;
    // Noted only where the index reads this project's issues from (its branch, or the default).
    if ((was !== undefined ? was.branch : readFrom(sql, project)) !== n.branch)
      continue;
    noteWas(sql, f.path);
    if (was !== undefined)
      countsAdjust(sql, was.project, JSON.parse(was.front) as Front, -1);
    putIssueFile(
      sql,
      "record_issues",
      {
        path: f.path,
        project,
        kind: "issue",
        title,
        front,
        branch,
        body,
        body_truncated: cut,
        // An existing issue keeps the adding commit it was indexed with (keptAdder).
        ...(was === undefined ? { added_by: added } : {}),
        changed_by: added,
      },
      n.at,
      n.sha,
      who,
      pusher,
    );
    countsAdjust(sql, project, front, 1);
  }
}

/** A schema file's text, kept whole up to this (issues.rs): past it, the record pass reads it. */
const SCHEMA_BYTES = 64 * 1024;

/**
 * A schema file githost committed (the board's columns), noted as the index notes a pushed one:
 * its project's row (`issue_schema`), when the file is that project's issue folder's and the index
 * reads the project from this commit's branch.
 */
function noteSchema(
  sql: SqlStorage,
  n: Noted,
  folder: string,
  path: string,
  text: string,
): void {
  if (new TextEncoder().encode(text).length > SCHEMA_BYTES) return;
  const dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const project =
    dir === folder
      ? ""
      : dir.endsWith(`/${folder}`)
        ? dir.slice(0, -folder.length - 1)
        : undefined;
  if (project === undefined) return;
  if (
    project !== "" &&
    sql.exec("SELECT 1 FROM record_projects WHERE path = ?", project).toArray()
      .length === 0
  )
    return;
  if (readFrom(sql, project) !== n.branch) return;
  putIssueFile(
    sql,
    "record_issues",
    {
      path,
      project,
      kind: "issue_schema",
      title: "",
      front: {},
      ...(n.branch !== null ? { branch: n.branch } : {}),
      body: text,
      body_truncated: false,
    },
    n.at,
    n.sha,
    () => n.author,
    undefined,
  );
}

/** The first FRONT_BYTES of a text, as issues.rs reads front matter and the title from. */
function text16(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return bytes.length <= FRONT_BYTES
    ? text
    : new TextDecoder().decode(bytes.slice(0, FRONT_BYTES));
}

/**
 * The branch the index reads `project`'s issues from: an indexed issue's, else its project branch
 * when the index read that branch (meta issues_sources), else null (the default branch).
 */
function readFrom(sql: SqlStorage, project: string): string | null {
  const row = sql
    .exec<{ branch: string | null }>(
      "SELECT branch FROM record_issues WHERE project = ? AND kind = 'issue' LIMIT 1",
      project,
    )
    .toArray()[0];
  if (row !== undefined) return row.branch;
  const named = sql
    .exec<{ branch: string | null }>(
      "SELECT json_extract(body, '$.branch.name') AS branch FROM record_projects WHERE path = ?",
      project,
    )
    .toArray()[0]?.branch;
  const read = JSON.parse(metaGet(sql, "issues_sources") ?? "{}") as Record<
    string,
    string
  >;
  return named !== null && named !== undefined && Object.hasOwn(read, named)
    ? named
    : null;
}

// ---- projects (docs/api/record.md "Projects"): GET …/projects[?path=] ----

/**
 * One project's page (GET …/projects?path=, and the Overview's read): the project, its status
 * document (rendered at the push), its plan, sub-projects, work across branches, notes, "For you"
 * lines for administrators, decisions and the viewer's issues. Each list is capped (PAGE_PROJECTS,
 * PAGE_ACTIVITY, the engine's notes, the decisions' and issues' own caps), whatever the project.
 */
export type ProjectPage = Omit<
  RecordSummary,
  "branches" | "branches_total" | "branches_truncated"
>;

/** A project's page for a viewer (`""`: the root's, which every repository has), or "no-project". DO SQL only. */
export function readProject(
  sql: SqlStorage,
  viewer: Viewer,
  path: string,
): ProjectPage | "no-project" {
  const r = readRecord(sql, viewer, path);
  if (r === "no-project") return r;
  const {
    branches: _b,
    branches_total: _t,
    branches_truncated: _x,
    ...page
  } = r;
  return page;
}

/** Projects one GET …/projects answer lists, at most (`next` past them). */
export const PROJECTS_PAGE = 100;

export type ProjectList = {
  projects: Project[];
  /** The `after` for the next page, or null on the last. */
  next: string | null;
  /** Detection stopped at its cap (500 projects): some directories aren't listed. */
  truncated: boolean;
  pending: boolean;
};

/**
 * The projects at and below `under` ("" for every one, the root first), in path order after
 * `after`, at most PROJECTS_PAGE. "no-project" when `under` names none. DO SQL only.
 */
export function readProjects(
  sql: SqlStorage,
  under: string,
  after: string | undefined,
): ProjectList | "no-project" {
  if (
    under !== "" &&
    sql.exec("SELECT 1 FROM record_projects WHERE path = ?", under).toArray()
      .length === 0
  )
    return "no-project";
  const b = below(under, "c.path");
  const rows = sql
    .exec<{ body: string; below: number }>(
      `SELECT body, (SELECT count(*) FROM record_projects d WHERE CASE WHEN c.path = '' THEN d.path != ''
         ELSE d.path > c.path || '/' AND d.path < c.path || '0' END) AS below
       FROM record_projects c WHERE (c.path = ? OR (${b.where})) AND (? IS NULL OR c.path > ?) ORDER BY c.path LIMIT ?`,
      under,
      ...b.args,
      after ?? null,
      after ?? null,
      PROJECTS_PAGE + 1,
    )
    .toArray();
  const projects = rows.slice(0, PROJECTS_PAGE).map((r) => ({
    ...(JSON.parse(r.body) as Omit<Project, "below">),
    below: r.below,
  }));
  const body = sql
    .exec<{ body: string }>("SELECT body FROM record_summary WHERE id = 1")
    .toArray()[0]?.body;
  return {
    projects,
    next:
      rows.length > PROJECTS_PAGE
        ? (projects[projects.length - 1]?.path ?? null)
        : null,
    truncated:
      body === undefined
        ? false
        : (JSON.parse(body) as { projects_truncated?: boolean })
            .projects_truncated === true,
    pending: recordStale(sql),
  };
}

/** Where a new project's status file goes: the status file name (the first `status:` name), or null when the config turns status files off. DO SQL only. */
export function statusName(sql: SqlStorage): string | null {
  const row = sql
    .exec<{ config: string | null }>(
      "SELECT config FROM record_summary WHERE id = 1",
    )
    .toArray()[0];
  const p = storedConfig(row?.config ?? null);
  return (
    listOf(p, "status")
      .map((f) => f.replace(/^\/+|\/+$/g, ""))
      .find((f) => f !== "" && !f.includes("/")) ?? null
  );
}
