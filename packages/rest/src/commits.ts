// A commit, and a commit's provenance, as REST v3 gives them (GitHub's "Get a commit"; ours,
// docs/api/record.md "Provenance"), from repo's code reads (RepoService /code/:action) on the
// caller's `code` claim. The Repo object decides who may read (contents:read; others not found),
// resolves the ref (a branch, a tag or a sha) and joins who pushed the commit; this shapes it.
//
// Bounded as the engine bounds it, and said where it is: a commit's files are its first MAX_FILES
// (by path), and with `page` and `per_page` up to FILES_MAX of them, as GitHub's; `total_files` is
// all of them and `files_truncated` says when the list stops short of them; a
// file whose patch the engine didn't make (binary, or past its size) has no `patch`, and
// `patch_too_large` says which.
import { MAX_LOOKUP, namedByIds, type Named } from "@githost/directory/read";
import { commitPeople, type Person } from "@githost/directory/people";
import { simpleUser } from "@githost/github-shapes/users";
import type {
  CodeActions,
  CodeCommit,
  CodeListedCommit,
  CodeDiffFile,
  CodeProvenance,
  CodeSignature,
} from "@githost/engine/contract";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import { codeClient } from "@githost/repo/code-client";
import type { CodeAnswered, CodeFailed, Refused } from "@githost/repo/packs";
import type { Deps } from "./deps.ts";

/**
 * Each function's subrequests at most: the code read, the people's 2 directory reads, the chain's
 * names; a commit of more files than one read lists, its page or its sums too.
 */
export const BOUNDS = {
  getCommit: 5,
  getProvenance: 2,
  listCommits: 4,
  compareCommits: 4,
  compareBranches: 1,
  listPullFiles: 1,
  listPullCommits: 4,
} as const;

/** Commits one compare page lists, at most (GitHub's). */
export const COMPARE_PER_PAGE = 250;

/** A pull request's files GitHub lists, at most (Repo's cap: past it, empty pages, truncated). */
export const PULL_FILES_MAX = 3000;
/** A pull request's commits GitHub lists, at most (Repo's PULL_COMMITS). */
export const PULL_COMMITS_MAX = 250;

/** Files a commit lists over all its pages, at most: GitHub's, and the engine's change list. */
export const FILES_MAX = 3000;
/** Files a commit lists without paging, at most: the engine's cap on one commit's diff. */
export const MAX_FILES = 300;
/** Files one page lists, at most (GitHub's per_page cap). */
export const MAX_PER_PAGE = 100;
/**
 * Commits one list request walks, at most: the engine's log and history limit. A `page` number
 * reads its page's commits and every one before it, so a page past this is refused (422) and the
 * Link header's cursor, which resumes where the last page stopped, reaches the rest.
 */
export const MAX_WALK = 500;

/** A code read's answer as REST answers it: the value, or the failure or refusal as its HttpError. */
function answered<T>(r: CodeAnswered<T> | CodeFailed | Refused): T {
  // `auth` is the code service's to a signed-out caller of a private or missing repository: 404, as on GitHub.
  if ("refused" in r)
    throw r.refused === "forbidden"
      ? new HttpError({ status: 403, type: "forbidden", message: r.message })
      : new HttpError({ status: 404, type: "not-found", message: "Not Found" });
  if (!r.ok) {
    const v = r.value;
    const message = "error" in v ? v.error : v.message;
    throw new HttpError({
      // An unknown ref is GitHub's 422 "No commit found for SHA".
      status: r.status === 404 ? 422 : r.status,
      type: r.status === 404 ? "validation" : "unavailable",
      message:
        r.status === 404 ? "No commit found for SHA: " + message : message,
    });
  }
  return r.value;
}

/** A repository's REST and page URLs. */
function linksOf(origin: string, owner: string, name: string) {
  const repo = encodeURIComponent(owner) + "/" + encodeURIComponent(name);
  return {
    origin,
    api: origin + "/api/v3/repos/" + repo,
    html: origin + "/" + repo,
  };
}

/** A commit email's account as GitHub's simple user (`author` beside `commit.author`), or null. */
function personShape(origin: string, p: Person | null) {
  return p === null
    ? null
    : simpleUser(origin, {
        id: p.id,
        login: p.login,
        type: p.type,
        ...(p.owner === undefined ? {} : { owner: p.owner }),
      });
}

/** Provenance with its chain named: the chain's ids as logins, or null where one isn't found. */
function provenanceShape(p: CodeProvenance, named: Named) {
  const chain =
    p.chain !== null
      ? p.chain
      : p.chain_ids.every(
            (id) => named.accounts.has(id) || named.agents.has(id),
          )
        ? p.chain_ids.map((id) => {
            const a = named.accounts.get(id);
            const agent = named.agents.get(id);
            return a !== undefined
              ? { login: a.login, id, type: "User" }
              : { login: agent?.login ?? String(id), id, type: "Bot" };
          })
        : null;
  return { ...p, chain };
}

/** The chain ids a provenance leaves to the front to name. */
function chainIds(p: CodeProvenance): number[] {
  return p.chain === null ? p.chain_ids.slice(0, MAX_LOOKUP) : [];
}

function commitShape(
  links: {
    readonly origin: string;
    readonly api: string;
    readonly html: string;
  },
  c: CodeCommit & { readonly tree?: string | undefined },
  people: (email: string) => Person | null,
  named: Named,
) {
  const person = (s: CodeSignature) => ({
    name: s.name,
    email: s.email,
    date: iso(s.at),
  });
  return {
    sha: c.oid,
    node_id: c.oid,
    commit: {
      author: person(c.author),
      committer: person(c.committer),
      message: c.message.replace(/\n$/, ""),
      // A compare's commits carry no tree (a pull request's list): null there.
      tree:
        c.tree === undefined
          ? null
          : { sha: c.tree, url: links.api + "/git/trees/" + c.tree },
      url: links.api + "/git/commits/" + c.oid,
      comment_count: 0,
      verification: {
        verified: false,
        reason: "unsigned",
        signature: null,
        payload: null,
        verified_at: null,
      },
    },
    url: links.api + "/commits/" + c.oid,
    html_url: links.html + "/commit/" + c.oid,
    comments_url: links.api + "/commits/" + c.oid + "/comments",
    author: personShape(links.origin, people(c.author.email)),
    committer: personShape(links.origin, people(c.committer.email)),
    parents: c.parents.map((p) => ({
      sha: p,
      url: links.api + "/commits/" + p,
      html_url: links.html + "/commit/" + p,
    })),
    // Ours: who pushed it, beside who authored it, and its provenance.
    pushed_by: c.pushedBy,
    provenance: provenanceShape(c.provenance, named),
  };
}

function fileShape(
  links: { readonly api: string; readonly html: string },
  head: string,
  f: CodeDiffFile,
) {
  const path = encodeURIComponent(f.path);
  return {
    sha: f.sha,
    filename: f.path,
    status: f.status === "deleted" ? "removed" : f.status,
    // Null where the engine's diff budget didn't read the file: 0, as main's v3.ts.
    additions: f.additions ?? 0,
    deletions: f.deletions ?? 0,
    changes: f.changes ?? 0,
    blob_url: links.html + "/blob?ref=" + head + "&path=" + path,
    raw_url: links.html + "/raw?ref=" + head + "&path=" + path,
    contents_url:
      links.api + "/contents/" + path.replace(/%2F/g, "/") + "?ref=" + head,
    ...(f.patch !== null ? { patch: f.patch } : {}),
    ...(f.oldPath !== null ? { previous_filename: f.oldPath } : {}),
    // Ours: a text file whose patch the engine didn't make (past its size) says so.
    ...(f.patch === null && !f.binary && (f.changes ?? 0) > 0
      ? { patch_too_large: true }
      : {}),
  };
}

/** `?page=&per_page=` of a commit's files: the first MAX_FILES without them. */
export interface FilesPage {
  readonly page: number | null;
  readonly perPage: number | null;
}

/** A commit, and where its list of files goes on. */
export interface CommitPage {
  readonly body: Readonly<Record<string, unknown>>;
  /** The page this is, of `listed` files in all; without paging, the pages of 100 it holds. */
  readonly paging: {
    readonly page: number;
    readonly perPage: number;
    readonly listed: number;
  };
  /** The commit changes more files than any page lists. */
  readonly beyond: boolean;
}

/**
 * `GET /api/v3/repos/:owner/:repo/commits/:ref`: the commit at `ref` with its stats, over every
 * file, and its files: the first MAX_FILES, or the page asked for of the first FILES_MAX. 5 calls:
 * the code read, the authors' accounts (2), the provenance chain's names, and for a commit of more
 * than MAX_FILES files one read more, of the page or the sums.
 */
export async function getCommit(
  deps: Deps,
  owner: string,
  name: string,
  ref: string,
  q: FilesPage,
): Promise<CommitPage> {
  const c = answered<CodeActions["commit"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "commit",
      params: { oid: ref },
    }),
  );
  const paged = q.page !== null || q.perPage !== null;
  const perPage = Math.min(Math.max(q.perPage ?? 30, 1), MAX_PER_PAGE);
  const page = Math.max(q.page ?? 1, 1);
  const from = (page - 1) * perPage;
  const cut = c.filesTruncated || c.totalFiles > c.files.length;
  // Past what the first read lists, the page asked for (none past FILES_MAX), and every file's sums.
  const inReach = paged && from < FILES_MAX;
  const [people, named, more] = await Promise.all([
    commitPeople(deps.directory, deps.origin, [
      c.author.email,
      c.committer.email,
    ]),
    namedByIds(deps.directory, chainIds(c.provenance)),
    cut
      ? deps
          .code()
          .then((code) =>
            codeClient.read(code, {
              repo: { owner, name },
              action: "diff",
              params: {
                head: c.oid,
                page: inReach ? page : 1,
                perPage: inReach ? perPage : 0,
                stats: true,
              },
            }),
          )
          .then((r) => answered<CodeActions["diff"]["answer"]>(r))
      : undefined,
  ]);
  const links = linksOf(deps.origin, owner, name);
  const files = !paged
    ? c.files.slice(0, MAX_FILES)
    : more === undefined
      ? c.files.slice(from, from + perPage)
      : more.files.slice(0, Math.max(0, FILES_MAX - from));
  const additions = more?.additions ?? c.stats.additions;
  const deletions = more?.deletions ?? c.stats.deletions;
  const total = more?.totalFiles ?? c.totalFiles;
  const beyond = more?.truncated === true || total > FILES_MAX;
  return {
    body: {
      ...commitShape(links, c, people, named),
      stats: { additions, deletions, total: additions + deletions },
      files: files.map((f) => fileShape(links, c.oid, f)),
      // Ours: how many files the commit changes (at least this many, past FILES_MAX), and whether
      // the list, or all its pages when paged, stops short of them.
      total_files: total,
      files_truncated: paged ? beyond : cut,
    },
    paging: {
      page: paged ? page : MAX_FILES / MAX_PER_PAGE,
      perPage: paged ? perPage : MAX_PER_PAGE,
      listed: Math.min(total, FILES_MAX),
    },
    beyond,
  };
}

/** A page by GitHub's numbers (`page`, `per_page`): the pull lists page as the engine does. */
export interface NumberedPage {
  readonly page: number;
  readonly perPage: number;
}

/** A page of a pull request's list, and whether another follows. */
export interface PullPage<T> {
  readonly items: readonly T[];
  readonly more: boolean;
}

/**
 * `GET /api/v3/repos/:owner/:repo/pulls/:number/files`: a page of the pull request's files (its
 * head against its merge base with its base), the engine building only this page; at most 3000,
 * past which pages are empty. 1 call.
 */
export async function listPullFiles(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  q: NumberedPage,
): Promise<
  PullPage<ReturnType<typeof fileShape>> & { readonly total: number }
> {
  const d = answered<CodeActions["diff"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "diff",
      params: { page: q.page, perPage: q.perPage },
      pull: number,
    }),
  );
  const links = linksOf(deps.origin, owner, name);
  const listed = Math.min(d.totalFiles, PULL_FILES_MAX);
  // The diff names no head commit: the pull's own ref names it for the files' links.
  const head = "refs/pull/" + String(number) + "/head";
  return {
    items: d.files.map((f) => fileShape(links, head, f)),
    more: q.page * q.perPage < listed,
    // How many files its pages can list (at most PULL_FILES_MAX).
    total: listed,
  };
}

/**
 * `GET /api/v3/repos/:owner/:repo/pulls/:number/commits`: a page of the pull request's commits,
 * oldest first; at most 250, past which pages are empty. 4 calls: the code read, the authors'
 * accounts (2), the provenance chains' names.
 */
export async function listPullCommits(
  deps: Deps,
  owner: string,
  name: string,
  number: number,
  q: NumberedPage,
): Promise<
  PullPage<ReturnType<typeof commitShape>> & { readonly total: number }
> {
  const c = answered<CodeActions["compare"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "compare",
      params: { page: q.page, perPage: q.perPage, files: false },
      pull: number,
    }),
  );
  const [people, named] = await Promise.all([
    commitPeople(
      deps.directory,
      deps.origin,
      c.commits.flatMap((m) => [m.author.email, m.committer.email]),
    ),
    namedByIds(
      deps.directory,
      [...new Set(c.commits.flatMap((m) => chainIds(m.provenance)))].slice(
        0,
        MAX_LOOKUP,
      ),
    ),
  ]);
  const links = linksOf(deps.origin, owner, name);
  const listed = Math.min(c.totalCommits, PULL_COMMITS_MAX);
  return {
    items: c.commits.map((m) => commitShape(links, m, people, named)),
    more: q.page * q.perPage < listed,
    // How many commits the pull request has, though its pages list PULL_COMMITS_MAX at most.
    total: c.totalCommits,
  };
}

/**
 * `GET /api/v3/repos/:owner/:repo/provenance/:ref`: who pushed the commit at `ref`, for whom, and
 * its sessions, without the commit (the gateway's). 2 calls: the code read, the chain's names.
 */
export async function getProvenance(
  deps: Deps,
  owner: string,
  name: string,
  ref: string,
): Promise<Readonly<Record<string, unknown>>> {
  const [c] = answered<CodeActions["log"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "log",
      params: { ref, limit: 1 },
    }),
  );
  if (c === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "No commit found for SHA: " + ref,
    });
  const named = await namedByIds(deps.directory, chainIds(c.provenance));
  return {
    sha: c.oid,
    commit_url: linksOf(deps.origin, owner, name).api + "/commits/" + c.oid,
    ...provenanceShape(c.provenance, named),
  };
}

/** A list of commits' request: where it starts, the path it follows, and which page. */
export interface CommitsQuery {
  /** A branch, tag or commit; absent: the default branch. */
  readonly sha: string | undefined;
  /** Only commits that change this path. */
  readonly path: string | undefined;
  readonly perPage: number;
  /** 1-based; a page past MAX_WALK commits is refused. */
  readonly page: number;
  /** Where the page before stopped (the Link header's), in place of `page`. */
  readonly cursor: string | undefined;
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

/** A list's code read as REST answers it: an unknown ref is GitHub's 404 here, not 422. */
function listed<T>(r: CodeAnswered<T> | CodeFailed | Refused): T {
  if (!("refused" in r) && !r.ok && r.status === 404)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No commit found for SHA",
    });
  return answered(r);
}

/**
 * The page's commits and the cursor after it: one walk of at most MAX_WALK commits. A log's cursor
 * is the last commit listed (the walk resumes after it); a path's history keeps the engine's own.
 */
async function walk(
  deps: Deps,
  owner: string,
  name: string,
  q: CommitsQuery,
): Promise<{
  readonly commits: CodeListedCommit[];
  readonly next: string | null;
}> {
  const repo = { owner, name };
  const skip = q.cursor === undefined ? (q.page - 1) * q.perPage : 0;
  // One more than the page: whether it was there says whether a next page is.
  const limit = skip + q.perPage + 1;
  if (limit > MAX_WALK)
    throw invalid(
      "page " +
        String(q.page) +
        " is past the first " +
        String(MAX_WALK) +
        " commits: follow the Link header's next",
    );
  const code = await deps.code();
  if (q.path === undefined) {
    if (q.cursor !== undefined && !/^[0-9a-f]{40}$/.test(q.cursor))
      throw invalid("cursor must be the Link header's");
    const all = listed<CodeActions["log"]["answer"]>(
      await codeClient.read(code, {
        repo,
        action: "log",
        params: {
          ...(q.sha !== undefined ? { ref: q.sha } : {}),
          limit,
          ...(q.cursor !== undefined ? { after: q.cursor } : {}),
        },
      }),
    );
    const commits = all.slice(skip, skip + q.perPage);
    const last = commits.at(-1);
    return {
      commits,
      next:
        all.length > skip + q.perPage && last !== undefined ? last.oid : null,
    };
  }
  const h = listed<CodeActions["history"]["answer"]>(
    await codeClient.read(code, {
      repo,
      action: "history",
      params: {
        ...(q.sha !== undefined ? { ref: q.sha } : {}),
        path: q.path,
        limit: skip + q.perPage,
        ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      },
    }),
  );
  return { commits: h.commits.slice(skip, skip + q.perPage), next: h.next };
}

/**
 * `GET /api/v3/repos/:owner/:repo/commits?sha=&path=&per_page=&page=`: newest first, as GitHub's
 * list, each with its authors' accounts and ours (pushed_by, provenance). A page is read in one
 * bounded walk (MAX_WALK); `next` is the cursor the Link header carries. 4 calls: the code read,
 * the authors' accounts (2), the provenance chains' names.
 */
export async function listCommits(
  deps: Deps,
  owner: string,
  name: string,
  q: CommitsQuery,
): Promise<{ readonly items: unknown[]; readonly next: string | null }> {
  const { commits, next } = await walk(deps, owner, name, q);
  const [people, named] = await Promise.all([
    commitPeople(
      deps.directory,
      deps.origin,
      commits.flatMap((c) => [c.author.email, c.committer.email]),
    ),
    namedByIds(
      deps.directory,
      [...new Set(commits.flatMap((c) => chainIds(c.provenance)))].slice(
        0,
        MAX_LOOKUP,
      ),
    ),
  ]);
  const links = linksOf(deps.origin, owner, name);
  return {
    items: commits.map((c) => commitShape(links, c, people, named)),
    next,
  };
}

/**
 * How far branch `head` is ahead of and behind branch `base`, by their names alone (no `...` read
 * out of them): the counts of a compare, without its commits' people. 1 call.
 */
export async function compareBranches(
  deps: Deps,
  owner: string,
  name: string,
  base: string,
  head: string,
) {
  const c = listed<CodeActions["compare"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "compare",
      params: { base, head, page: 1, perPage: 1, files: false },
    }),
  );
  return { ahead_by: c.aheadBy, behind_by: c.behindBy, status: c.status };
}

/**
 * A comparison's side as GitHub names it, read in repository `at`: a ref there, `owner:branch` in that
 * owner's repository of the same name, or `owner:repo:branch`. A ref name never holds a colon (git
 * check-ref-format), so the split is exact. `repo` null: `at` itself, however it was written.
 */
export function headIn(
  side: string,
  at: { readonly owner: string; readonly name: string },
): {
  readonly ref: string;
  readonly repo: { readonly owner: string; readonly name: string } | null;
} {
  const [first = "", second, third] = side.split(":", 3);
  if (second === undefined) return { ref: side, repo: null };
  const repo = { owner: first, name: third === undefined ? at.name : second };
  const here =
    repo.owner.toLowerCase() === at.owner.toLowerCase() &&
    repo.name.toLowerCase() === at.name.toLowerCase();
  return { ref: third ?? second, repo: here ? null : repo };
}

/**
 * `GET /api/v3/repos/:owner/:repo/compare/:basehead?page=&per_page=`: `base...head` (or
 * `base..head`), each a branch, tag or sha here; head may be a branch of another repository in the
 * fork network, `owner:branch` or `owner:repo:branch` (headIn), whose links its commits take. The
 * commits from the merge base to head, a page of at most COMPARE_PER_PAGE, and the files changed.
 * The engine's caps are said: counts stop at 100,000 commits (`counts_capped`), the file list at its
 * 300 (`files_truncated`, `total_files`). 404 for a basehead that doesn't parse, an unknown ref, or
 * no common ancestor. 4 calls: the code read, the authors' accounts (2), the chains' names.
 */
export async function compareCommits(
  deps: Deps,
  owner: string,
  name: string,
  basehead: string,
  q: { readonly page: number; readonly perPage: number },
): Promise<{
  readonly body: Readonly<Record<string, unknown>>;
  readonly next: boolean;
}> {
  const m = /^(.+?)(\.\.\.?)(.+)$/.exec(basehead);
  const [, baseName, , headName] = m ?? [];
  if (baseName === undefined || headName === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const base = headIn(baseName, { owner, name });
  if (base.repo !== null)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `the base must be in ${owner}/${name}: compare from ${base.repo.owner}/${base.repo.name} to name a branch there as the base`,
    });
  const head = headIn(headName, { owner, name });
  const perPage = Math.min(q.perPage, COMPARE_PER_PAGE);
  const c = listed<CodeActions["compare"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "compare",
      params: {
        base: base.ref,
        head: head.ref,
        page: q.page,
        perPage,
      },
      ...(head.repo === null ? {} : { headRepo: head.repo }),
    }),
  );
  if (c.mergeBase === null && c.base !== c.head)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message:
        "No common ancestor between " + baseName + " and " + headName + ".",
    });
  const [people, named] = await Promise.all([
    commitPeople(
      deps.directory,
      deps.origin,
      c.commits.flatMap((x) => [x.author.email, x.committer.email]),
    ),
    namedByIds(
      deps.directory,
      [...new Set(c.commits.flatMap((x) => chainIds(x.provenance)))].slice(
        0,
        MAX_LOOKUP,
      ),
    ),
  ]);
  const links = linksOf(deps.origin, owner, name);
  // Another repository's commits and files open there, not here.
  const there =
    head.repo === null
      ? links
      : linksOf(deps.origin, head.repo.owner, head.repo.name);
  const commitUrl = (sha: string) => ({
    sha,
    url: links.api + "/commits/" + sha,
  });
  return {
    body: {
      url: links.api + "/compare/" + basehead,
      html_url: links.html + "/compare/" + basehead,
      permalink_url: links.api + "/compare/" + c.base + "..." + c.head,
      diff_url: links.html + "/compare/" + basehead + ".diff",
      patch_url: links.html + "/compare/" + basehead + ".patch",
      base_commit: commitUrl(c.base),
      merge_base_commit: c.mergeBase === null ? null : commitUrl(c.mergeBase),
      status: c.status,
      ahead_by: c.aheadBy,
      behind_by: c.behindBy,
      total_commits: c.totalCommits,
      commits: c.commits.map((x) => commitShape(there, x, people, named)),
      ...(c.files !== null
        ? { files: c.files.map((f) => fileShape(there, c.head, f)) }
        : {}),
      // Ours: where the engine's caps stopped the counts and the file list.
      counts_capped: c.countsCapped,
      files_truncated: c.filesTruncated,
      total_files: c.totalFiles,
    },
    next: q.page * perPage < c.totalCommits,
  };
}
