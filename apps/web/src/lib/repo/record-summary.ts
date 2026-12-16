// The record summary of a repository's root or one project (RecordClient.readRecord) mapped onto the
// Record the record pages already draw (lib/record.ts). Repo carries people as account ids, so a
// page names them in one directory batch first (recordPeople, then people()).

import type * as Record_ from "@githost/repo/record";
import type {
  Card,
  Commit,
  Config,
  Decisions,
  Record,
  RecordActivity,
  RecordBranch,
  RecordProject,
  RecordStatus,
} from "../record";
import type { People } from "./collab";
import { decisionOf, recordWhoOf } from "./decision";

const iso = (ms: number): string => new Date(ms).toISOString();

/** The account ids a summary names: every commit's author, its projects' authors, its decisions' people. */
export function recordPeople(s: Record_.Summary): number[] {
  const commits: (Record_.Commit | null)[] = [
    s.status?.last ?? null,
    ...s.notes.map((n) => n.last),
    ...s.branches.map((b) => b.last),
    ...s.activity,
    ...s.projectActivity,
    ...s.forYou.map((f) => f.last),
    ...[s.project, ...s.projects].flatMap((p) =>
      p === null ? [] : [p.last, p.branch?.last ?? null],
    ),
  ];
  const signed = [
    ...(s.decisions === null
      ? []
      : [
          ...s.decisions.open,
          ...s.decisions.forYou,
          ...s.decisions.decided,
        ].flatMap((d) => [d.added, d.decision.decided, d.decision.feedback])),
  ];
  const authors = [
    ...commits.flatMap((c) => (c === null ? [] : [c.author])),
    ...signed.flatMap((x) => (x === null ? [] : [x.author])),
    // The deciding commits' pushers (decisionOf names them).
    ...(s.decisions === null
      ? []
      : [
          ...s.decisions.open,
          ...s.decisions.forYou,
          ...s.decisions.decided,
        ].flatMap((d) => {
          const p = d.decision.decided?.pushedBy ?? null;
          return p === null ? [] : [{ accountId: p.accountId }];
        })),
    ...[s.project, ...s.projects].flatMap((p) => (p === null ? [] : p.authors)),
  ];
  return [
    ...authors.flatMap((a) => (a.accountId === null ? [] : [a.accountId])),
    ...s.workers,
  ];
}

/**
 * The account ids a list of projects names: each one's last commit's author, its branch's, its
 * authors, and the agents who have worked in the repository, whose a bare assignee may be.
 */
export function projectPeople(
  l: Pick<Record_.ProjectList, "projects" | "workers">,
): number[] {
  const named = l.projects
    .flatMap((p) => [
      ...(p.last === null ? [] : [p.last.author]),
      ...(p.branch === null ? [] : [p.branch.last.author]),
      ...p.authors,
    ])
    .flatMap((a) => (a.accountId === null ? [] : [a.accountId]));
  return [...named, ...l.workers];
}

function commitOf(c: Record_.Commit, who: People): Commit {
  return {
    sha: c.sha,
    subject: c.subject,
    date: iso(c.at),
    author: recordWhoOf(c.author, who),
    ...(c.merge === true ? { merge: true } : {}),
  };
}

const commitOrNull = (c: Record_.Commit | null, who: People): Commit | null =>
  c === null ? null : commitOf(c, who);

function branchOf(b: Record_.Branch, who: People): RecordBranch {
  return {
    name: b.name,
    sha: b.sha,
    ahead: b.ahead,
    behind: b.behind,
    capped: b.capped,
    ahead_capped: b.aheadCapped,
    behind_capped: b.behindCapped,
    last: commitOf(b.last, who),
  };
}

/** A project as a page lists it. */
export function projectOf(p: Record_.ProjectPage, who: People): RecordProject {
  return {
    path: p.path,
    name: p.name,
    // A record stored before titles has none: it gets one at the next push.
    title: p.title ?? null,
    parent: p.parent,
    status_path: p.statusPath,
    status_line: p.statusLine,
    plan:
      p.plan === null ? null : { path: p.plan.path, heading: p.plan.heading },
    last: commitOrNull(p.last, who),
    authors: p.authors.map((a) => recordWhoOf(a, who)),
    branch:
      p.branch === null
        ? null
        : {
            ...branchOf(p.branch, who),
            status_line: p.branch.statusLine,
          },
    below: p.below,
  };
}

function statusOf(d: Record_.Doc, who: People): RecordStatus {
  return {
    path: d.path,
    branch: d.branch,
    markdown: d.markdown,
    truncated: d.truncated,
    ...(d.tooLarge === null ? {} : { too_large: d.tooLarge }),
    last: commitOrNull(d.last, who),
  };
}

function configOf(c: Record_.Config): Config {
  return {
    status: [...c.status],
    plan: [...c.plan],
    include: [...c.include],
    exclude: [...c.exclude],
    branch: c.branch,
  };
}

function decisionsOf(d: Record_.Decisions, who: People): Decisions {
  const of = (x: Record_.Decision) => decisionOf(x, x.decision, who);
  return {
    open: d.open.map(of),
    open_total: d.openTotal,
    for_you: d.forYou.map(of),
    decided: d.decided.map(of),
    // The decision folder's README isn't on the summary; no record page draws it.
    description: null,
  };
}

/**
 * The page's record: the root's (`project` "") or one project's. A project's page lists its own
 * activity (and its sub-projects'), the root's the repository's.
 */
export function recordOf(
  s: Record_.Summary,
  project: string,
  who: People,
  issues: (s: Record_.Issues) => Card[],
): Record {
  const activity = project === "" ? s.activity : s.projectActivity;
  return {
    config: configOf(s.config),
    config_error: s.configError,
    config_warnings: [...s.configWarnings],
    pending: s.pending,
    computed_at: s.computedAt,
    ref: s.ref,
    built_from: s.builtFrom,
    project: s.project === null ? null : projectOf(s.project, who),
    projects: s.projects.map((p) => projectOf(p, who)),
    projects_total: s.projectsTotal,
    projects_truncated: s.projectsTruncated,
    status: s.status === null ? null : statusOf(s.status, who),
    plan:
      s.plan === null ? null : { path: s.plan.path, heading: s.plan.heading },
    branches: s.branches.map((b) => branchOf(b, who)),
    branches_total: s.branchesTotal,
    branches_truncated: s.branchesTruncated,
    notes: s.notes.map((n) => ({
      path: n.path,
      project: n.project,
      heading: n.heading,
      last: commitOf(n.last, who),
    })),
    activity: activity.map((a): RecordActivity => ({
      ...commitOf(a, who),
      branch: a.branch,
      project: a.project,
    })),
    for_you: s.forYou.map((f) => ({
      path: f.path,
      branch: f.branch,
      project: f.project,
      line: f.line,
      text: f.text,
      last: commitOrNull(f.last, who),
    })),
    decisions: s.decisions === null ? null : decisionsOf(s.decisions, who),
    issues: s.issues === null ? null : { for_you: issues(s.issues) },
  };
}
