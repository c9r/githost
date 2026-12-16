// A repository's record page (docs/api/projects.md, the record summary): where a program's
// repository stands, from its own files. The Repo object computes it (repo/record-ops.ts); this is
// its answer as the fronts give it, snake_case as the gateway's, with logins for the commits'
// authors (one directory batch, at most MAX_LOOKUP of them; past that an author keeps only its git
// name). api's GET /api/repos/:owner/:repo/record and mcp's `record` tool answer it alike.
import {
  MAX_LOOKUP,
  namedByIds,
  repoByName,
  type Named,
} from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import * as Record_ from "@githost/repo/record";
import * as RecordClient from "@githost/repo/record-client";
import type { Deps } from "./deps.ts";
import { notFound, signedIn } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getRecord: 3,
  getProjects: 3,
  createProject: 2,
  changeColumns: 2,
  getIssueSchema: 2,
  getValueCounts: 2,
  openConversations: 2,
} as const;

/** An id's login, else its id as text (an account the directory no longer has). */
function loginOf(named: Named, id: number | null): string | null {
  if (id === null) return null;
  return (
    named.accounts.get(id)?.login ?? named.agents.get(id)?.login ?? String(id)
  );
}

/** The account ids a summary names: its commits' authors, its projects' authors. */
export function authorIds(s: Record_.Summary): number[] {
  const ids: number[] = [];
  const add = (c: Record_.Commit | null): void => {
    if (c !== null && c.author.accountId !== null) ids.push(c.author.accountId);
  };
  const project = (p: Record_.Project): void => {
    ids.push(...projectIds(p));
  };
  add(s.status?.last ?? null);
  if (s.project !== null) project(s.project);
  for (const p of s.projects) project(p);
  for (const n of s.notes) add(n.last);
  for (const b of s.branches) add(b.last);
  for (const a of s.activity) add(a);
  for (const a of s.projectActivity) add(a);
  for (const f of s.forYou) add(f.last);
  const signed = (x: Record_.Signed | null): void => {
    if (x !== null && x.author.accountId !== null) ids.push(x.author.accountId);
  };
  const d = s.decisions;
  for (const x of d === null ? [] : [...d.open, ...d.decided]) {
    signed(x.added);
    signed(x.decision.decided);
    signed(x.decision.feedback);
    const pusher = x.decision.decided?.pushedBy?.accountId;
    if (pusher !== undefined) ids.push(pusher);
  }
  return [...new Set(ids)].slice(0, MAX_LOOKUP);
}

/** A project as a page or list gives it: its facts, its branch, and how many projects are below. */
function projectShape(
  p: Record_.ProjectPage,
  who: (w: Record_.Who) => { login: string | null; name: string },
) {
  const commit = (c: Record_.Commit) => ({
    sha: c.sha,
    subject: c.subject,
    date: iso(c.at),
    author: who(c.author),
    ...(c.merge === true ? { merge: true } : {}),
  });
  return {
    path: p.path,
    name: p.name,
    parent: p.parent,
    status_path: p.statusPath,
    status_line: p.statusLine,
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
            ahead_capped: p.branch.aheadCapped,
            behind_capped: p.branch.behindCapped,
            last: commit(p.branch.last),
            status_line: p.branch.statusLine,
          },
    below: p.below,
  };
}

/** The account ids a project names: its last commit's, its branch's and its authors. */
function projectIds(p: Record_.Project): number[] {
  const ids: number[] = [];
  for (const c of [p.last, p.branch?.last ?? null])
    if (c !== null && c.author.accountId !== null) ids.push(c.author.accountId);
  for (const a of p.authors) if (a.accountId !== null) ids.push(a.accountId);
  return ids;
}

/** A record page as the tool answers it; `brief`, the top of it (the gateway's briefOf). */
export function recordShape(
  s: Record_.Summary,
  named: Named,
  page: string,
  brief: boolean,
): Readonly<Record<string, unknown>> {
  const who = (w: Record_.Who) => ({
    login: loginOf(named, w.accountId),
    name: w.name,
  });
  const commit = (c: Record_.Commit) => ({
    sha: c.sha,
    subject: c.subject,
    date: iso(c.at),
    author: who(c.author),
    ...(c.merge === true ? { merge: true } : {}),
  });
  const last = (c: Record_.Commit | null) => (c === null ? null : commit(c));
  const activity = (a: Record_.Activity) => ({
    ...commit(a),
    branch: a.branch,
    project: a.project,
  });
  const project = (p: Record_.ProjectPage) => projectShape(p, who);
  const slim = (p: Record_.ProjectPage) => ({
    path: p.path,
    name: p.name,
    status_line: p.statusLine,
    last: p.last === null ? null : iso(p.last.at),
    branch:
      p.branch === null
        ? null
        : {
            name: p.branch.name,
            ahead: p.branch.ahead,
            behind: p.branch.behind,
          },
    below: p.below,
  });
  const forYou = s.forYou.map((f) => ({
    path: f.path,
    branch: f.branch,
    project: f.project,
    line: f.line,
    text: f.text,
    last: last(f.last),
  }));
  const values = (v: string | readonly string[] | undefined) =>
    v === undefined ? [] : typeof v === "string" ? [v] : [...v];
  const first = (v: string | readonly string[] | undefined) =>
    values(v)[0] ?? null;
  const asker = (x: Record_.Signed | null) =>
    x === null ? null : { ...who(x.author), at: iso(x.at), pushed_by: null };
  // Who pushed the deciding commit is kept, and the app they answered through; who pushed an ask or
  // feedback isn't, so asked_by's and feedback's pushed_by are null.
  const decision = (x: Record_.Decision) => {
    const value = first(x.front["decided"])?.trim() ?? "";
    const assumer = first(x.front["assumed_by"])?.replace(/^@/, "") ?? null;
    const decided = value === "" ? null : value;
    const by = x.decision.decided;
    return {
      path: x.path,
      project: x.project,
      title: x.title,
      options: values(x.front["options"]),
      recommend: first(x.front["recommend"]),
      for: values(x.front["for"]),
      decided,
      // Why it was answered so, as `decision` gives it: what an agent judges from.
      because: decided === null ? null : first(x.front["because"]),
      reported: first(x.front["reported"]) === "true",
      updated: iso((x.changed ?? x.added)?.at ?? null),
      decided_by:
        decided === null || by === null
          ? null
          : {
              sha: by.sha,
              at: iso(by.at),
              author: who(by.author),
              pusher:
                by.pushedBy === null
                  ? null
                  : { login: loginOf(named, by.pushedBy.accountId) },
              app: by.app,
            },
      known: decided === null || x.decision.known,
      // An answer to something an agent was assuming: nobody asked, whoever wrote the file answered,
      // and the agent that assumed hears it first, as an asker would.
      assumed_by: assumer,
      asked_by: assumer === null ? asker(x.added) : null,
      feedback: decided === null ? asker(x.decision.feedback) : null,
    };
  };
  const decisions =
    s.decisions === null
      ? null
      : {
          open: s.decisions.open.map(decision),
          open_total: s.decisions.openTotal,
          for_you: s.decisions.forYou.map(decision),
          decided: s.decisions.decided.map(decision),
          decided_more: s.decisions.decidedMore,
        };
  // An assigned issue: the index's facts, and where its project's schema puts it. Its parent,
  // children and schema are the board's to give.
  const issues =
    s.issues === null
      ? null
      : {
          for_you: s.issues.forYou.map((f) => ({
            path: f.path,
            project: f.project,
            number: f.number,
            title: f.title,
            state: f.state,
            column: f.column,
            rank: f.rank,
            due: f.due,
            past_due: f.pastDue,
            comments: f.comments,
            assignees: values(f.front["assignees"]),
            labels: values(f.front["labels"]),
            updated: iso((f.changed ?? f.added)?.at ?? null),
            branch: f.branch,
            diverged: f.diverged,
          })),
          for_you_more: s.issues.forYouMore,
        };
  if (brief)
    return {
      brief: true,
      config: s.config,
      config_error: s.configError,
      pending: s.pending,
      computed_at: iso(s.computedAt),
      built_from: s.builtFrom,
      project: s.project === null ? null : slim(s.project),
      status:
        s.status === null
          ? null
          : { path: s.status.path, branch: s.status.branch },
      plan: s.plan,
      projects: s.projects.map(slim),
      projects_total: s.projectsTotal,
      for_you: forYou,
      issues,
      decisions,
      page,
    };
  const root = s.project === null || s.project.path === "";
  return {
    config: s.config,
    config_error: s.configError,
    config_warnings: s.configWarnings,
    ref: s.ref,
    built_from: s.builtFrom,
    computed_at: iso(s.computedAt),
    pending: s.pending,
    project: s.project === null ? null : project(s.project),
    status:
      s.status === null
        ? null
        : {
            path: s.status.path,
            branch: s.status.branch,
            markdown: s.status.markdown,
            html: s.status.html,
            truncated: s.status.truncated,
            too_large: s.status.tooLarge,
            last: last(s.status.last),
          },
    plan: s.plan,
    projects: s.projects.map(project),
    projects_total: s.projectsTotal,
    projects_truncated: s.projectsTruncated,
    notes: s.notes.map((n) => ({
      path: n.path,
      project: n.project,
      heading: n.heading,
      last: commit(n.last),
    })),
    branches: s.branches.map((b) => ({
      name: b.name,
      sha: b.sha,
      ahead: b.ahead,
      behind: b.behind,
      capped: b.capped,
      ahead_capped: b.aheadCapped,
      behind_capped: b.behindCapped,
      last: commit(b.last),
    })),
    branches_total: s.branchesTotal,
    branches_truncated: s.branchesTruncated,
    activity: (root ? s.activity : s.projectActivity).map(activity),
    activity_more: s.activityMore,
    for_you: forYou,
    decisions,
    issues,
    page,
  };
}

/**
 * `GET /api/repos/:owner/:repo/record?project=&brief=`: the root's page, or `project`'s, `brief` its
 * top. The page's URL is `page` under the repository. 3 calls: the repository, the summary, the names.
 */
export async function getRecord(
  deps: Deps,
  owner: string,
  name: string,
  project: string,
  brief: boolean,
): Promise<Readonly<Record<string, unknown>>> {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const summary = await RecordClient.readRecord(deps.collab, repo.id, project);
  const named = await namedByIds(deps.directory, authorIds(summary));
  return recordShape(summary, named, pageOf(deps.origin, repo, project), brief);
}

/**
 * `GET /api/repos/:owner/:repo/issues/schema?project=`: the schema a project's issues follow, its
 * text, and where the project's own file goes (the Repo's GET /record/schema, contents:read there).
 * 2 calls: the repository, the schema.
 */
export async function getIssueSchema(
  deps: Deps,
  owner: string,
  name: string,
  project: string,
): Promise<Readonly<Record<string, unknown>>> {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const { writeTo, ...schema } = await RecordClient.readSchema(
    deps.collab,
    repo.id,
    project,
  );
  return { ...schema, write_to: writeTo };
}

/**
 * `GET /api/repos/:owner/:repo/issues/counts?project=`: what a project's issues' front matter
 * holds, counted (the Repo's GET /record/counts, contents:read there). 2 calls: the repository,
 * the counts.
 */
export async function getValueCounts(
  deps: Deps,
  owner: string,
  name: string,
  project: string,
): Promise<Record_.ValueCounts> {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  return RecordClient.readCounts(deps.collab, repo.id, project);
}

/** A record page's URL: the repository's Record tab, or a project's. */
export function pageOf(
  origin: string,
  repo: { readonly owner: string; readonly name: string },
  project: string,
): string {
  return (
    origin +
    "/" +
    repo.owner +
    "/" +
    repo.name +
    "/record" +
    (project === "" ? "" : "?project=" + encodeURIComponent(project))
  );
}

/**
 * `GET /api/repos/:owner/:repo/projects`: with `path` (`""` the root), that project's page, the
 * record page without the root's branches (the gateway's readProject); without it, the projects at
 * and below `under`, a page of PROJECTS_PAGE in path order after `after`. 3 calls: the repository,
 * the Repo's read, the names.
 */
export async function getProjects(
  deps: Deps,
  owner: string,
  name: string,
  q: {
    readonly path: string | null;
    readonly under: string;
    readonly after: string | null;
  },
): Promise<Readonly<Record<string, unknown>>> {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  if (q.path !== null) {
    const summary = await RecordClient.readRecord(deps.collab, repo.id, q.path);
    const named = await namedByIds(deps.directory, authorIds(summary));
    const {
      branches: _branches,
      branches_total: _total,
      branches_truncated: _truncated,
      ...page
    } = recordShape(summary, named, pageOf(deps.origin, repo, q.path), false);
    return page;
  }
  const list = await RecordClient.listProjects(
    deps.collab,
    repo.id,
    q.under,
    q.after,
  );
  const named = await namedByIds(
    deps.directory,
    [...new Set(list.projects.flatMap(projectIds))].slice(0, MAX_LOOKUP),
  );
  const who = (w: Record_.Who) => ({
    login: loginOf(named, w.accountId),
    name: w.name,
  });
  return {
    projects: list.projects.map((p) => projectShape(p, who)),
    next: list.next,
    truncated: list.truncated,
    pending: list.pending,
  };
}

/**
 * `POST /api/repos/:owner/:repo/projects` `{name, parent?}`: a new project, its status file one
 * commit by the caller on the default branch (the Repo object decides, as for any commit). 201
 * `{path, commit}`. 2 calls: the repository, the commit.
 */
export async function createProject(
  deps: Deps,
  owner: string,
  name: string,
  body: Readonly<Record<string, unknown>>,
): Promise<Record_.ProjectMade> {
  signedIn(deps);
  const project = body["name"];
  const parent = body["parent"] ?? "";
  if (typeof project !== "string")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "name must be a project's name",
    });
  if (typeof parent !== "string")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "parent must be a folder's path",
    });
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  return RecordClient.createProject(deps.collab, repo.id, {
    name: project,
    parent,
  });
}

/**
 * A board's columns changed (main's /api/repos/:repo/board/columns[/:value]): POST adds `value`
 * (before `before`, else the closed one); PATCH …/<value> renames it (`value`, its issues moved)
 * or sets its color, description and limit (null clears one); DELETE …/<value> deletes an empty
 * column. One commit as the caller; the Repo object decides contents:write and checks the details.
 * The repository's row 1, the Repo 1.
 */
export async function changeColumns(
  deps: Deps,
  owner: string,
  name: string,
  project: string,
  change:
    | { readonly op: "add"; readonly body: Readonly<Record<string, unknown>> }
    | {
        readonly op: "edit";
        readonly value: string;
        readonly body: Readonly<Record<string, unknown>>;
      }
    | { readonly op: "delete"; readonly value: string },
): Promise<Record_.ColumnsWritten> {
  signedIn(deps);
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  if (change.op === "delete")
    return RecordClient.deleteBoardColumn(
      deps.collab,
      repo.id,
      project,
      change.value,
    );
  const { value, before, color, description, limit } = change.body;
  if (change.op === "add")
    return RecordClient.addBoardColumn(deps.collab, repo.id, project, {
      value: typeof value === "string" ? value : "",
      ...(typeof before === "string" ? { before } : {}),
    });
  return RecordClient.editBoardColumn(deps.collab, repo.id, project, {
    from: change.value,
    ...(value !== undefined ? { to: value } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
}

/** One new issue as the gateway's POST /conversations takes it (markdown its body). */
function newIssueOf(
  v: unknown,
): Pick<Record_.NewIssue, "title"> &
  Partial<Omit<Record_.NewIssue, "project" | "title">> {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw invalid("each of issues must be an object with a title");
  const o = v as Readonly<Record<string, unknown>>;
  const str = (k: string): string | undefined => {
    const x = o[k];
    if (x === undefined || x === null) return undefined;
    if (typeof x !== "string") throw invalid(k + " must be a string");
    return x;
  };
  const list = (k: string): string[] | undefined => {
    const x = o[k];
    if (x === undefined || x === null) return undefined;
    if (!Array.isArray(x) || !x.every((n) => typeof n === "string"))
      throw invalid(k + " must be a list of names");
    return x;
  };
  const title = (str("title") ?? "").trim();
  if (title === "") throw invalid("title cannot be blank");
  const state = str("state");
  const parent = str("parent");
  const assignees = list("assignees");
  const labels = list("labels");
  return {
    title,
    body: str("markdown") ?? "",
    ...(state === undefined ? {} : { state }),
    ...(parent === undefined ? {} : { parent }),
    ...(assignees === undefined ? {} : { assignees }),
    ...(labels === undefined ? {} : { labels }),
  };
}

function invalid(message: string): HttpError {
  return new HttpError({ status: 422, type: "validation", message });
}

/**
 * The gateway's POST /api/repos/:repo/conversations: `{project?, title, markdown, assignees?,
 * labels?, state?, parent?}` opens one issue file, `{project?, issues: [...]}` 1 to ISSUES_BATCH
 * in one commit, as the caller (the Repo object decides contents:write on the default branch).
 * `similar` is a hint the gateway gave; empty here.
 */
export async function openConversations(
  deps: Deps,
  owner: string,
  name: string,
  body: Readonly<Record<string, unknown>>,
): Promise<
  | { subject: string; commit: string; similar: [] }
  | { subjects: string[]; commit: string; similar: [][] }
> {
  signedIn(deps);
  const raw = body["project"] ?? "";
  if (typeof raw !== "string")
    throw invalid("project must be a project's path");
  const project = raw.replace(/^\/+|\/+$/g, "");
  const list = body["issues"];
  if (
    list !== undefined &&
    (!Array.isArray(list) ||
      list.length === 0 ||
      list.length > Record_.ISSUES_BATCH)
  )
    throw invalid(
      `issues must be a list of 1 to ${String(Record_.ISSUES_BATCH)} issues`,
    );
  const issues = Array.isArray(list) ? list.map(newIssueOf) : null;
  const one = issues === null ? newIssueOf(body) : null;
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  if (one !== null) {
    const w = await RecordClient.openIssueFile(deps.collab, repo.id, {
      project,
      ...one,
    });
    return { subject: "file:" + w.path, commit: w.commit, similar: [] };
  }
  const made = await RecordClient.openIssueFiles(
    deps.collab,
    repo.id,
    project,
    issues ?? [],
  );
  return {
    subjects: made.issues.map((w) => "file:" + w.path),
    commit: made.commit,
    similar: made.issues.map((): [] => []),
  };
}
