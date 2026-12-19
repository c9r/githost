// web's code reads: what the code pages (tree, blob, raw, blame, commits, compare, branches, tags,
// README, archive) read, over repo's RepoService POST /code/:action. The Repo DO resolves refs by
// name, fills a branch or tag page's tips, and joins who pushed each commit, so each read is one
// /code call; web adds only what isn't Repo state, each a fixed join beside it:
//   - commit emails → accounts (blame, branches): the directory read (directory/people.ts), at
//     most 2 D1 reads in parallel;
//   - a page of branches → their open pull requests: collab's pulls, one call;
//   - a page of tags → their releases: the releases aspect, one call.
// The answers are the shapes the pages read today (lib/api.ts Tree, Blob, Blame, ...), as the
// gateway's code/routes.ts gave them under /api/repos/:repo/, so a page doesn't change.
//
// Bounds, in subrequests: every read 1, but blame 3 (code, directory 2), branches 5 (code, the
// directory's repository and the pulls, directory 2), tags 2 (code, releases), and a search one a
// repository it names, at most 5.

import type {
  CodeActions,
  CodeBranches,
  CodeStreams,
} from "@githost/engine/contract";
import type {
  CodeClient,
  CodeFailed,
  CodeStreamed,
  Refused,
  RepoName,
  SurfaceAccess,
} from "@githost/repo/packs";
import { HttpError } from "@githost/lib/http-error";
import type { Viewer } from "@githost/rest/deps";
import * as Search from "@githost/rest/search";
import { ApiError } from "../api-error.ts";
import type { CodeSearch, SearchCommit, SearchPage } from "../api.ts";
import { repoPath } from "../format.ts";
import type { Person } from "../directory/people.ts";
import type { TreeCommits } from "../api.ts";
import {
  INLINE,
  bodyOf,
  TREE_MAX,
  blobOut,
  readCapped,
  rawResponse,
  shortRef,
  type BlobOut,
} from "./shape.ts";

/** How many of a pull request's commits its Commits tab lists, as GitHub does. */
export const PULL_COMMITS_LISTED = 250;
/** A pull request's commits a page of its Commits tab lists (compare's perPage). */
export const PULL_COMMITS_PAGE = 100;
/** A pull request's changed files a page of its Files changed tab holds (diff's perPage). */
export const PULL_FILES_PAGE = 50;

/**
 * repo answered `grant-stale`: the claim's principal changed since auth sealed it. The caller gets
 * a fresh seal from auth and calls once more; a second one is a refusal (architect's check 3).
 */
export class GrantStale extends Error {}

/** Why a pull's head can't be read (its fork deleted, no copy kept here), when `e` is that failure; else null. */
export const headGoneWhy = (e: unknown): string | null =>
  e instanceof ApiError && e.status === 409 && e.body["type"] === "head-gone"
    ? e.message
    : null;

/** What the code reads call besides /code: each one call, injected so tests fake them without casts. */
export interface CodeJoins {
  /** For each commit email, the account it names on this host (directory/people.ts commitPeople). */
  people(emails: string[]): Promise<(email: string) => Person | null>;
  /** The open pull requests from these branches of `repo` (by short name), newest update first. */
  pullsForHeads(
    repo: string,
    heads: string[],
  ): Promise<
    {
      head: string;
      number: number;
      title: string;
      state: string;
      draft: boolean;
    }[]
  >;
  /** The published releases of these tags of `repo` (by short name). */
  releasesForTags(
    repo: string,
    tags: string[],
  ): Promise<
    { tag: string; id: number; name: string | null; prerelease: boolean }[]
  >;
}

export interface CodeReadDeps {
  client: CodeClient;
  access: SurfaceAccess;
  joins: CodeJoins;
  /** The request carried a session: what it reads may be private, so no shared cache keeps it. */
  session: boolean;
  /** Who is asking; undefined for a stranger. */
  viewer: Viewer | undefined;
}

/** `owner/name` as the pages name a repository; a bare name is the acceptance org's. */
export function repoName(handle: string): RepoName {
  const i = handle.indexOf("/");
  return i < 0
    ? { owner: "acceptance", name: handle }
    : { owner: handle.slice(0, i), name: handle.slice(i + 1) };
}

/** A refusal or a non-2xx answer, as the pages' callers read errors (lib/api.ts ApiError). */
function refusal(r: Refused): never {
  if (r.refused === "grant-stale") throw new GrantStale(r.message);
  // The Tenant hasn't received the agent's newer grant yet: lib's 503, which withGrant (grant.ts)
  // waits out, as it does when a Domain throws it.
  if (r.refused === "grant-pending")
    throw new HttpError({
      status: 503,
      type: "grant-pending",
      message: r.message,
      retryAfter: r.retryAfter,
    });
  // `auth` is git's cue to send credentials. A page says only "not found" to a signed-out reader,
  // so a private repository's pages and raw bytes don't tell whether they exist.
  if (r.refused === "forbidden") throw new ApiError(403, r.message);
  throw new ApiError(
    404,
    r.refused === "not-found" ? r.message : "repository not found",
  );
}

const isRefused = <T extends object>(r: T | Refused): r is Refused =>
  "refused" in r;

/** An action that couldn't answer: the engine's `{error}` or the Repo DO's `{message}`. A timeout's
 * 422 keeps its cap and counts in the error's body, which a page can say. */
function failed(f: CodeFailed): never {
  const message = "error" in f.value ? f.value.error : f.value.message;
  throw new ApiError(f.status, message, { ...f.value });
}

async function json<A extends keyof CodeActions>(
  d: CodeReadDeps,
  repo: string,
  action: A,
  params: CodeActions[A]["params"],
  /** The pull request the read is for: its head may be a fork's, whose packs the grant borrows. */
  pull?: number,
  /** The repository a compare's head is a branch of (`owner/name`), when it isn't `repo`. */
  headRepo?: string | null,
): Promise<CodeActions[A]["answer"]> {
  const r = await d.client.read<A>(d.access, {
    repo: repoName(repo),
    action,
    params,
    ...(headRepo === undefined || headRepo === null
      ? {}
      : { headRepo: repoName(headRepo) }),
    ...(pull === undefined ? {} : { pull }),
  });
  if (isRefused(r)) refusal(r);
  if (!r.ok) failed(r);
  return r.value;
}

async function stream<A extends keyof CodeStreams>(
  d: CodeReadDeps,
  repo: string,
  action: A,
  params: CodeStreams[A],
): Promise<CodeStreamed> {
  const r = await d.client.stream<A>(d.access, {
    repo: repoName(repo),
    action,
    params,
  });
  if (isRefused(r)) refusal(r);
  if (!r.ok) failed(r);
  return r;
}

/** `T` without its absent members: what JSON sends of it. */
type Given<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<
    T[K],
    undefined
  >;
};

/** Drop absent parameters, so the body names only what the caller gave. */
function given<T extends object>(o: T): Given<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as Given<T>;
}

/**
 * Where a README's relative links go: the blob and tree pages at the ref, and raw bytes for
 * images, next to the page (`{path}` is the engine's to fill).
 */
export function readmeLinks(
  repo: string,
  ref: string,
): { blob: string; tree: string; raw: string } {
  const at = new URLSearchParams({ ref }).toString();
  const page = repoPath(repo);
  return {
    blob: `${page}/blob?${at}&path={path}`,
    tree: `${page}/tree?${at}&path={path}`,
    raw: `${page}/raw?${at}&path={path}`,
  };
}

/** A branch's short name: collab names pulls' heads without `refs/heads/`. */
const shortHead = (name: string): string => name.replace(/^refs\/heads\//, "");

/** The code reads, each named and shaped as lib/api.ts's (which they replace at the switch). */
export function codeReads(d: CodeReadDeps) {
  return {
    /** Markdown bodies to sanitized HTML, a page's in one call (@githost/rest/bodies' render). */
    markdown: (r: string, params: CodeActions["markdown"]["params"]) =>
      json(d, r, "markdown", params),
    /** Commits from `ref` (HEAD when absent), newest first; an empty repository has none. */
    commits: async (
      r: string,
      q: {
        ref?: string | undefined;
        limit?: number | undefined;
        after?: string | undefined;
        /** Leave merge commits out of the list (they're still walked through). */
        noMerges?: boolean | undefined;
      } = {},
    ) => {
      try {
        return await json(
          d,
          r,
          "log",
          given({
            ref: q.ref,
            limit: q.limit ?? 50,
            after: q.after,
            noMerges: q.noMerges === true ? true : undefined,
          }),
        );
      } catch (e) {
        if (
          e instanceof ApiError &&
          e.status === 404 &&
          q.ref === undefined &&
          e.message === "repository is empty"
        )
          return [];
        throw e;
      }
    },
    /**
     * A commit. `pull`: the pull request it's read from, whose fork may be where it is. `w`:
     * whitespace changes hidden (lib/diff-view.ts), sent only then.
     */
    commit: (
      r: string,
      oid: string,
      q?: { hl?: 1; pull?: number | undefined; w?: boolean },
    ) =>
      json(
        d,
        r,
        "commit",
        {
          oid,
          ...(q?.hl === 1 ? { hl: true } : {}),
          ...(q?.w === true ? { ignoreWhitespace: true } : {}),
        },
        q?.pull,
      ),
    history: async (
      r: string,
      q: {
        ref?: string | undefined;
        path: string;
        limit?: number | undefined;
        cursor?: string | undefined;
      },
    ) => {
      const h = await json(
        d,
        r,
        "history",
        given({
          ref: q.ref,
          path: q.path,
          limit: q.limit ?? 50,
          cursor: q.cursor,
        }),
      );
      return { commits: h.commits, next: h.next };
    },
    tree: (
      r: string,
      q: {
        ref?: string | undefined;
        path?: string | undefined;
        limit?: number | undefined;
        /** Every file under `path`, not just its own entries (a wiki's page list). */
        recursive?: boolean | undefined;
      },
    ) =>
      json(
        d,
        r,
        "tree",
        given({
          ref: q.ref,
          path: q.path ?? "",
          recursive: q.recursive,
          limit: Math.min(q.limit ?? TREE_MAX, TREE_MAX),
        }),
      ),
    /**
     * Each entry's last commit in the folder at `ref`: one bounded engine walk. Past its bound
     * `complete` is false and the rows it didn't reach are absent, each older than `before`.
     */
    treeCommits: (
      r: string,
      q: { ref?: string | undefined; path?: string | undefined },
    ): Promise<TreeCommits> =>
      json(d, r, "treeCommits", given({ ref: q.ref, path: q.path ?? "" })),
    /** The directory's README, or null when it has none. */
    readme: async (
      r: string,
      q: {
        ref?: string | undefined;
        path?: string | undefined;
        /** Where its relative links go, when not the repository's blob and tree pages (a wiki's pages). */
        links?: { blob: string; tree: string; raw: string } | undefined;
      },
    ) => {
      try {
        return await json(
          d,
          r,
          "readme",
          given({
            ref: q.ref,
            path: q.path ?? "",
            file: true,
            // The links name the ref as asked: the Repo DO resolves it the same way for both.
            links: q.links ?? readmeLinks(r, q.ref ?? "HEAD"),
          }),
        );
      } catch (e) {
        if (
          e instanceof ApiError &&
          e.status === 404 &&
          /README/.test(e.message)
        )
          return null;
        throw e;
      }
    },
    /** A file, inline up to INLINE bytes (web never holds more than INLINE + 1 of it). */
    blob: async (
      r: string,
      q: { ref?: string | undefined; path: string },
    ): Promise<BlobOut> => {
      const s = await stream(
        d,
        r,
        "blob",
        given({ ref: q.ref, path: q.path, head: INLINE + 1 }),
      );
      if (s.body === null)
        throw new ApiError(502, "code blob answered no body");
      const { head, size } = await readCapped(s.body, s.size, INLINE);
      return blobOut(q.path, s.oid, head, size);
    },
    /**
     * A file's raw bytes, streamed, as nothing that can run (shape.ts rawHeaders). Its route answers
     * these bytes and nothing else: it never sets, refreshes or drops a cookie, and never redirects
     * into the app (plat-d1), whatever the middleware does for pages.
     */
    raw: async (
      r: string,
      q: { ref?: string | undefined; path: string },
    ): Promise<Response> => {
      const s = await stream(d, r, "blob", given({ ref: q.ref, path: q.path }));
      if (s.body === null)
        throw new ApiError(502, "code blob answered no body");
      return rawResponse(s.body, q.path, s.oid, d.session);
    },
    highlight: async (
      r: string,
      q: { ref?: string | undefined; path: string },
    ) => {
      const h = await json(
        d,
        r,
        "highlight",
        given({ ref: q.ref, path: q.path }),
      );
      return {
        ref: h.ref,
        path: q.path,
        oid: h.oid,
        language: h.language,
        lines: h.lines,
      };
    },
    /**
     * `path`: that one file's diff alone, under the engine's one-file budget (a "Load diff"). `w`:
     * whitespace changes hidden (lib/diff-view.ts).
     */
    compare: (
      r: string,
      q: {
        base: string;
        head: string;
        page?: number;
        hl?: 1;
        path?: string;
        w?: boolean;
        /** `head` is a branch of this repository (`owner/name`), in the same fork network. */
        headRepo?: string | null;
      },
    ) =>
      json(
        d,
        r,
        "compare",
        given({
          base: q.base,
          head: q.head,
          page: q.page,
          perPage: 250,
          hl: q.hl === 1 ? true : undefined,
          path: q.path,
          ignoreWhitespace: q.w === true ? true : undefined,
        }),
        undefined,
        q.headRepo,
      ),
    /**
     * A pull request's commits, oldest first: compare's from `base` (the base branch's name for an
     * open pull, so the merge base moves with it; the stored base commit for a closed one) to its
     * head, PULL_COMMITS_PAGE a page, each with the account its author's email names (the
     * directory, one batch). Past the first PULL_COMMITS_LISTED none are listed (GitHub's limit),
     * so the last page is cut there. `pull` names the pull request, so a fork's head is found
     * (the grant borrows the fork's packs). 2 subrequests.
     */
    pullCommits: async (
      r: string,
      q: { base: string; head: string; page: number; pull: number },
    ) => {
      const out = await json(
        d,
        r,
        "compare",
        given({
          base: q.base,
          head: q.head,
          page: q.page,
          perPage: PULL_COMMITS_PAGE,
          // Commits only: no file is diffed for a list that shows none.
          files: false,
        }),
        q.pull,
      );
      const listed = Math.min(out.totalCommits, PULL_COMMITS_LISTED);
      const shown = out.commits.slice(
        0,
        Math.max(0, listed - (out.page - 1) * PULL_COMMITS_PAGE),
      );
      const person = await d.joins.people(shown.map((c) => c.author.email));
      return {
        // Every commit it brings, and how many of them are listed.
        total: out.totalCommits,
        listed,
        page: out.page,
        commits: shown.map((c) => ({
          ...c,
          account: person(c.author.email),
        })),
      };
    },
    /**
     * A page of a pull request's changed files, PULL_FILES_PAGE at a time, from the merge base of
     * `base` (the base branch's name for an open pull; the stored base commit for a closed one) and
     * its head, with highlighting tokens: diff's. `last` is the last page; `pull` as pullCommits';
     * `w` whitespace changes hidden (lib/diff-view.ts).
     * One subrequest.
     */
    pullFiles: async (
      r: string,
      q: {
        base: string;
        head: string;
        page: number;
        pull: number;
        w?: boolean;
      },
    ) => {
      const out = await json(
        d,
        r,
        "diff",
        given({
          base: q.base,
          head: q.head,
          page: q.page,
          perPage: PULL_FILES_PAGE,
          hl: true,
          ignoreWhitespace: q.w === true ? true : undefined,
        }),
        q.pull,
      );
      return {
        files: out.files,
        total: out.totalFiles,
        page: q.page,
        last: Math.max(1, Math.ceil(out.totalFiles / PULL_FILES_PAGE)),
      };
    },
    /** Blame, each commit with the account its author's email names (the directory, one batch). */
    blame: async (
      r: string,
      q: {
        ref?: string | undefined;
        path: string;
        ranges?: [number, number][] | null;
      },
    ) => {
      const out = await json(
        d,
        r,
        "blame",
        given({ ref: q.ref, path: q.path, ranges: q.ranges }),
      );
      const person = await d.joins.people(
        Object.values(out.commits).map((x) => x.author.email),
      );
      const commits = Object.fromEntries(
        Object.entries(out.commits).map(([oid, x]) => [
          oid,
          { ...x, account: person(x.author.email) },
        ]),
      );
      return { ...out, commits };
    },
    /** Up to `limit` branch names containing `q`, latest pushed first: the branch picker's search
     *  of every branch, one read and none of the page's joins. */
    branchNames: async (r: string, q: string, limit: number) => {
      const out = await json(
        d,
        r,
        "branches",
        given({ page: 1, perPage: limit, q }),
      );
      return out.branches.map((b) => shortHead(b.name));
    },
    /** A page of branches: each with protection, its tip author's account and its open pull request. */
    branches: async (
      r: string,
      q: { page?: number; per_page?: number; q?: string | undefined } = {},
    ) => {
      const out = await json(
        d,
        r,
        "branches",
        given({ page: q.page ?? 1, perPage: q.per_page ?? 30, q: q.q }),
      );
      const [pulls, person] = await Promise.all([
        out.total > 1 && out.branches.length > 0
          ? d.joins.pullsForHeads(
              r,
              out.branches.map((b) => shortHead(b.name)),
            )
          : Promise.resolve([]),
        d.joins.people(out.branches.map((b) => b.author.email)),
      ]);
      const byHead = new Map<
        string,
        { number: number; title: string; state: string; draft: boolean }
      >();
      for (const p of pulls)
        if (!byHead.has(p.head))
          byHead.set(p.head, {
            number: p.number,
            title: p.title,
            state: p.state,
            draft: p.draft,
          });
      return {
        default: out.default,
        total: out.total,
        listed: out.listed,
        page: out.page,
        perPage: out.perPage,
        branches: out.branches.map((x) => ({
          ...x,
          default: x.name === out.default,
          account: person(x.author.email),
          pull: byHead.get(shortHead(x.name)) ?? null,
        })),
      };
    },
    /** A page of tags, newest commit first, each with its published release. */
    tags: async (r: string, q: { page?: number; per_page?: number } = {}) => {
      const out: CodeBranches = await json(
        d,
        r,
        "tags",
        given({ page: q.page ?? 1, perPage: q.per_page ?? 30 }),
      );
      const tagOf = (x: { name: string }) =>
        x.name.replace(/^refs\/tags\//, "");
      const rel = new Map(
        out.branches.length > 0
          ? (await d.joins.releasesForTags(r, out.branches.map(tagOf))).map(
              (x) => [x.tag, x],
            )
          : [],
      );
      return {
        total: out.total,
        listed: out.listed,
        page: out.page,
        perPage: out.perPage,
        tags: out.branches.map((x) => {
          const name = tagOf(x);
          const release = rel.get(name);
          return {
            name,
            oid: x.oid,
            author: x.author,
            committedAt: x.committedAt,
            release:
              release !== undefined
                ? {
                    id: release.id,
                    name: release.name,
                    prerelease: release.prerelease,
                  }
                : null,
          };
        }),
      };
    },
    /** A download of the tree at `ref`: GET streams it, HEAD answers its headers. */
    archive: async (
      r: string,
      ref: string,
      format: "zip" | "tar.gz",
      method: "GET" | "HEAD" = "GET",
    ): Promise<Response> => {
      const s = await stream(d, r, "archive", {
        ref,
        format,
        ...(method === "HEAD" ? { head: true } : {}),
      });
      // `<owner>-<name>-<ref>`, or `<name>-<ref>` for an acceptance repository: the gateway's name.
      const file = `${r.replace("/", "-")}-${shortRef(s.ref ?? ref, s.oid)}`;
      const headers: Record<string, string> = {
        "content-type":
          format === "zip" ? "application/zip" : "application/x-gzip",
        "content-disposition": `attachment; filename=${file}.${format}`,
        etag: `"${s.oid}.${format}"`,
      };
      if (s.size !== null) headers["content-length"] = String(s.size);
      return new Response(
        method === "HEAD" || s.body === null ? null : bodyOf(s.body),
        { headers },
      );
    },
    /**
     * A page of code search in `r` and the repositories the query names with repo: (at most 5 in
     * all), each read as the viewer: @githost/rest's GET /search/code, one call a repository. What
     * it refuses is its HttpError: a query that can't be read, or a repository the viewer can't.
     */
    searchCode: (
      r: string,
      q: SearchPaging,
      origin: string,
    ): Promise<CodeSearch> =>
      Search.searchCode(
        searchDeps(d, origin),
        { ...asked(r, q), textMatch: true },
        d.client,
      ),
    /** A page of commit search, as searchCode's: GET /search/commits over the same repositories. */
    searchCommits: (
      r: string,
      q: SearchPaging,
      origin: string,
    ): Promise<SearchPage<SearchCommit>> =>
      Search.searchCommits(
        searchDeps(d, origin),
        { ...asked(r, q), sort: null, order: null },
        d.client,
      ),
  };
}

export interface SearchPaging {
  q: string;
  page: number;
  per_page: number;
}

/** A repository page's search as the API's query: its own repository first, then those `q` names. */
export const inRepo = (r: string, q: string): string => {
  const { owner, name } = repoName(r);
  return `repo:${owner}/${name} ${q}`;
};

const asked = (r: string, q: SearchPaging) => ({
  q: inRepo(r, q.q),
  page: String(q.page),
  perPage: String(q.per_page),
});

const searchDeps = (
  d: CodeReadDeps,
  origin: string,
): Search.CodeSearchDeps => ({
  origin,
  code: () => Promise.resolve(d.access),
  viewer: d.viewer,
});

export type CodeReads = ReturnType<typeof codeReads>;
