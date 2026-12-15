// Search's shared shapes: a repository result row (the accounts D1 repos_fts, src/search/repos.ts, and
// each Tenant's search_fts), an engine commit, and a parsed query with its scope. The Search DO
// that kept rows and FTS5 tables of its own was deleted in v0.3.0.
import type { MetaQuery } from "./metaquery";

export type RepoRow = {
  /** The repository's id (the merge's tie-break). */
  id?: number;
  repo: string;
  owner: string;
  name: string;
  description: string | null;
  default_branch: string | null;
  created_at: number;
  pushed_at: number | null;
};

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
  /** The repositories to search, already intersected with repo:; "all" for every one the searcher reads. */
  readable: string[] | "all";
  q: MetaQuery;
  sort: string | undefined;
  order: "asc" | "desc";
  offset: number;
  limit: number;
}
