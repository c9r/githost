// Issue and pull request search inside the Search DO: the metadata pattern (src/search/meta.ts),
// one row table and one FTS5 table, plus side tables for the people and labels qualifiers filter
// on (projects/search/notebooks/metadata.md, "issues and pull requests").

/** An issue's search document, as the Search DO stored them (the Repo DO's own tables replace it: src/search/repo.ts). */
export interface IssueDoc {
  number: number;
  pull: boolean;
  title: string;
  body: string;
  author: string;
  state: "open" | "closed";
  state_reason: string | null;
  merged: boolean;
  draft: boolean;
  labels: { name: string; color: string }[];
  assignees: string[];
  commenters: string[];
  comment_text: string;
  comments: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}
import { run, type Search } from "./meta";

// Frozen: version 1 of the Search DO's migrations (search/do.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/UPGRADING.md).
export const ISSUE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS issues (
    repo TEXT NOT NULL, number INTEGER NOT NULL, pull INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
    author TEXT NOT NULL, state TEXT NOT NULL, state_reason TEXT, merged INTEGER NOT NULL, draft INTEGER NOT NULL,
    labels TEXT NOT NULL, assignees TEXT NOT NULL, comments INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER, merged_at INTEGER,
    PRIMARY KEY (repo, number)
  );
  CREATE INDEX IF NOT EXISTS issues_by_updated ON issues (updated_at);
  CREATE VIRTUAL TABLE IF NOT EXISTS issues_fts USING fts5(title, body, comments, content='', contentless_delete=1);
  CREATE TABLE IF NOT EXISTS issue_people (
    repo TEXT NOT NULL, number INTEGER NOT NULL, login TEXT NOT NULL, role TEXT NOT NULL,
    PRIMARY KEY (repo, number, login, role)
  );
  CREATE INDEX IF NOT EXISTS issue_people_login ON issue_people (login, role);
  CREATE TABLE IF NOT EXISTS issue_labels (
    repo TEXT NOT NULL, number INTEGER NOT NULL, name TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (repo, number, name)
  );
  CREATE INDEX IF NOT EXISTS issue_labels_name ON issue_labels (name);
  CREATE TABLE IF NOT EXISTS issue_walk (
    repo TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0, number INTEGER
  );
`;

export interface IssueRow {
  repo: string;
  number: number;
  pull: number;
  title: string;
  body: string;
  author: string;
  state: string;
  state_reason: string | null;
  merged: number;
  draft: number;
  labels: { name: string; color: string }[];
  assignees: string[];
  comments: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  merged_at: number | null;
}

/** `@login` mentions in text, lowercased (GitHub's login characters, plus our `-<suffix>`). */
export function mentionsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|[^\w@/.-])@([A-Za-z0-9][A-Za-z0-9_-]{0,98})/g)) out.add(m[1].toLowerCase());
  return [...out];
}

/** Replace `repo`'s documents for these issues. */
export function upsertIssues(sql: SqlStorage, repo: string, docs: IssueDoc[]): void {
  for (const d of docs) {
    const old = sql.exec<{ rowid: number }>("SELECT rowid FROM issues WHERE repo = ? AND number = ?", repo, d.number).toArray()[0];
    if (old) {
      sql.exec("DELETE FROM issues_fts WHERE rowid = ?", old.rowid);
      sql.exec("DELETE FROM issues WHERE rowid = ?", old.rowid);
    }
    sql.exec("DELETE FROM issue_people WHERE repo = ? AND number = ?", repo, d.number);
    sql.exec("DELETE FROM issue_labels WHERE repo = ? AND number = ?", repo, d.number);
    sql.exec(
      `INSERT INTO issues (repo, number, pull, title, body, author, state, state_reason, merged, draft, labels, assignees, comments, created_at, updated_at, closed_at, merged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      repo, d.number, d.pull ? 1 : 0, d.title, d.body, d.author, d.state, d.state_reason, d.merged ? 1 : 0, d.draft ? 1 : 0,
      JSON.stringify(d.labels), JSON.stringify(d.assignees), d.comments, d.created_at, d.updated_at, d.closed_at, d.merged ? d.closed_at : null,
    );
    const rowid = sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
    sql.exec("INSERT INTO issues_fts (rowid, title, body, comments) VALUES (?, ?, ?, ?)", rowid, d.title, d.body, d.comment_text);
    const people: [string, string][] = [[d.author, "author"]];
    for (const a of d.assignees) people.push([a, "assignee"]);
    for (const c of d.commenters) people.push([c, "commenter"]);
    for (const m of mentionsIn(`${d.title}\n${d.body}\n${d.comment_text}`)) people.push([m, "mention"]);
    for (const [login, role] of people)
      sql.exec("INSERT OR IGNORE INTO issue_people (repo, number, login, role) VALUES (?, ?, ?, ?)", repo, d.number, login.toLowerCase(), role);
    for (const l of d.labels) sql.exec("INSERT OR IGNORE INTO issue_labels (repo, number, name) VALUES (?, ?, ?)", repo, d.number, l.name);
  }
}

/** The filters only issues have, as SQL over alias `t`. */
function issueWhere(s: Search, args: unknown[]): string[] {
  const w: string[] = [];
  const q = s.q;
  if (s.readablePulls !== undefined) {
    // Issues need issues:read and pull requests pulls:read, per repository.
    const inSet = (set: string[] | null) => (set === null ? "1" : (args.push(JSON.stringify(set)), "t.repo IN (SELECT value FROM json_each(?))"));
    const issuesIn = inSet(s.readable);
    const pullsIn = inSet(s.readablePulls);
    w.push(`((t.pull = 0 AND ${issuesIn}) OR (t.pull = 1 AND ${pullsIn}))`);
  }
  for (const p of q.people) {
    args.push(p.login);
    let roles = "";
    if (p.roles) (roles = ` AND p.role IN (${p.roles.map(() => "?").join(",")})`), args.push(...p.roles);
    w.push(`EXISTS (SELECT 1 FROM issue_people p WHERE p.repo = t.repo AND p.number = t.number AND p.login = ?${roles})`);
  }
  for (const l of q.labels) (w.push("EXISTS (SELECT 1 FROM issue_labels l WHERE l.repo = t.repo AND l.number = t.number AND l.name = ?)"), args.push(l));
  const IS: Record<string, string> = {
    issue: "t.pull = 0",
    pr: "t.pull = 1",
    open: "t.state = 'open'",
    closed: "t.state = 'closed'",
    merged: "t.merged = 1",
    unmerged: "(t.pull = 1 AND t.merged = 0 AND t.state = 'closed')",
    draft: "t.draft = 1",
  };
  for (const v of q.is) w.push(IS[v]);
  for (const v of q.no) w.push(v === "label" ? "t.labels = '[]'" : "t.assignees = '[]'");
  for (const [col, r] of Object.entries(q.nums)) {
    if (r.lo !== null) (w.push(`t.${col} >= ?`), args.push(r.lo));
    if (r.hi !== null) (w.push(`t.${col} < ?`), args.push(r.hi));
  }
  return w;
}

export function searchIssues(sql: SqlStorage, s: Search): { total: number; rows: (IssueRow & { score: number })[] } {
  const r = run<Omit<IssueRow, "labels" | "assignees"> & { labels: string; assignees: string }>(
    sql, s, "issues", "issues_fts", "t.*", { created: "created_at", updated: "updated_at", comments: "comments" }, "updated_at",
    (args) => issueWhere(s, args),
  );
  return { total: r.total, rows: r.rows.map((x) => ({ ...x, labels: JSON.parse(x.labels) as IssueRow["labels"], assignees: JSON.parse(x.assignees) as string[] })) };
}
