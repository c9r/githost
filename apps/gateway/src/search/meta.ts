// Search's shared shapes: a repository result row (DB_ACCOUNTS repos_fts, src/search/repos.ts, and
// each Tenant's search_fts), an engine commit, and a parsed query with its scope. The Search DO
// that kept rows and FTS5 tables of its own was deleted in v0.3.0.
import type { MetaQuery } from "./metaquery";

export interface RepoRow {
  /** The repository's id (the merge's tie-break). */
  id?: number;
  repo: string;
  owner: string;
  name: string;
  description: string | null;
  default_branch: string | null;
  created_at: number;
  pushed_at: number | null;
}

export interface Sig {
  name: string;
  email: string;
  at: number;
}

export interface EngineCommit {
  oid: string;
  parents: string[];
  author: Sig;
  committer: Sig;
  message: string;
}

export interface Search {
  /** Readable repositories (null: all, for administrators), already intersected with repo:. */
  readable: string[] | null;
  /** Issue search only: the repositories whose pull requests may be read (`readable` is for issues). */
  readablePulls?: string[] | null;
  q: MetaQuery;
  sort: string | null;
  order: "asc" | "desc";
  offset: number;
  limit: number;
}
