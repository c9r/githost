// GET /api/v3/search/code and /search/commits, GitHub's "Search code" and "Search commits" (main's
// search/api.ts, metaapi.ts and scoped.ts), over each named repository's own index: repo's code
// reads (RepoService /code/search and /code/searchCommits), one call a repository, each deciding
// the caller's access and reading the index in the same call.
//
// A search names its repositories with repo: (at most MAX_REPO_QUALIFIERS), as main's did. A
// stranger naming one they can't read is told what its pages tell them, 404; a signed-in caller,
// GitHub's 422. Each repository answers its own first results and they're merged by score. With one
// repository that's exactly its page; with several, main asked the engine once over all their
// segments, and here each is asked for the merged page's end, so a page past the first
// MAX_PER_PAGE results across several repositories is refused (422) rather than guessed.
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { codeClient } from "@githost/repo/code-client";
import type {
  CodeAnswered,
  CodeClient,
  CodeFailed,
  Refused,
} from "@githost/repo/packs";
import {
  accountsByIds,
  namedByIds,
  reposAndLogins,
  reposByIds,
  type DirectoryRepo,
} from "@githost/directory/read";
import { issueId, nodeId } from "@githost/github-shapes/ids";
import { repoMinimalShape } from "@githost/github-shapes/repos";
import type { Account } from "@githost/github-shapes/users";
import * as ReadsClient from "@githost/repo/reads";
import type { Deps } from "./deps.ts";
import { answered as codeAnswered } from "./code.ts";
import { cloneUrl } from "./names.ts";
import { issueQuery, repoQuery, type IssueQuery } from "./search-query.ts";

/** repo: qualifiers one search takes, at most (main's MAX_REPO_QUALIFIERS). */
export const MAX_REPO_QUALIFIERS = 5;
/**
 * Repositories one issue search reads, at most: each costs its access and its reviews, and api's
 * busiest route (GraphQL's) sets every request's ceiling. Code and commit search take
 * MAX_REPO_QUALIFIERS.
 */
export const MAX_ISSUE_REPOS = 2;
/** As GitHub: only the first 1,000 results of a search are available. */
export const MAX_RESULTS = 1000;
/** Results a page lists by default, and at most. */
export const PER_PAGE = 30;
export const MAX_PER_PAGE = 100;
/**
 * Subrequests at most: one code read a named repository; an issue search's are its names, each
 * named repository's access and its reviews, and who and where the results are.
 */
export const BOUNDS = {
  searchCode: MAX_REPO_QUALIFIERS,
  searchCommits: MAX_REPO_QUALIFIERS,
  searchIssues: 1 + 2 * MAX_ISSUE_REPOS + 2,
  searchRepositories: 2,
  searchIndex: 1,
} as const;

/** GitHub's message for a scope the caller can't search (main's CANNOT). */
export const CANNOT =
  "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.";

export interface CodeSearchQuery {
  /** `q` as given. */
  readonly q: string;
  /** `page` and `per_page` as given; null when absent. */
  readonly page: string | null;
  readonly perPage: string | null;
  /** The caller asked for text matches (Accept: application/vnd.github.text-match+json). */
  readonly textMatch: boolean;
}

/**
 * Refuses a query with qualifiers it can't apply, naming them: searching without one answers more
 * than was asked for, and nothing in GitHub's answer could say so.
 */
function applied(ignored: readonly string[]): void {
  if (ignored.length > 0)
    failed(
      "invalid",
      "This search can't apply " +
        ignored.join(", ") +
        ': leave it out, or put it in "quotes" to search for the words',
    );
}

/** A 422, as the port's other REST validation failures answer it: the reason in the message. */
function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

/**
 * GitHub's Validation Failed for the query: `{message: "Validation Failed", errors: [{resource:
 * "Search", field: "q", code, message}]}`, where `code` is `missing` for something the query
 * lacks and `invalid` for something it can't have (docs/api/code.md, "Code search").
 */
function failed(code: "missing" | "invalid", message: string): never {
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "Validation Failed",
    errors: [{ resource: "Search", field: "q", code, message }],
  });
}

/** A positive integer, or `def` when absent; null when it isn't one. */
function positive(v: string | null, def: number): number | null {
  if (v === null || v === "") return def;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** A word of a query: what's between spaces, a quoted phrase's own spaces included. */
export const TERM = /(?:[^\s"]|"[^"]*"?)+/g;

/**
 * The words, the repositories repo: names (`owner/name`, each once whatever its case; null for a
 * malformed one), and fork:'s value (null without one).
 */
function parse(q: string): {
  readonly text: string;
  readonly repos: readonly (string | null)[];
  readonly fork: string | null;
} {
  const repos = new Map<string | null, string | null>();
  let fork: string | null = null;
  const text = q.replace(TERM, (t) => {
    const m = /^(repo|fork):(.*)$/i.exec(t);
    if (m === null) return t;
    const v = (m[2] ?? "").replaceAll('"', "");
    if (m[1]?.toLowerCase() === "fork") fork = v.toLowerCase();
    else {
      const name = /^[\w.-]+\/[\w.-]+$/.test(v) ? v : null;
      const key = name?.toLowerCase() ?? null;
      if (!repos.has(key)) repos.set(key, name);
    }
    return "";
  });
  return { text: text.trim(), repos: [...repos.values()], fork };
}

/** How many repositories a search's repo: qualifiers name. */
export const reposNamed = (q: string): number => parse(q).repos.length;

/**
 * How many of a search's results its pages of `per` can reach, for the Link header's `last`. Code
 * and commit search in one repository answer any page that starts within the first MAX_RESULTS;
 * across several, and issue and repository search, a page must end within the first MAX_PER_PAGE,
 * so only whole pages of them count.
 */
export function reachableOf(
  what: "code" | "commits" | "meta",
  q: string,
  per: number,
): number {
  if (what !== "meta" && reposNamed(q) <= 1) return MAX_RESULTS;
  return Math.floor(MAX_PER_PAGE / per) * per;
}

/**
 * What a search costs the caller's rate: one a distinct repository it names (main charged each
 * repo:), at least 1 and at most MAX_REPO_QUALIFIERS, since a search naming more is refused.
 */
export function chargeOf(q: string): number {
  const n = reposNamed(q);
  return Math.min(Math.max(n, 1), MAX_REPO_QUALIFIERS);
}

type SearchAnswer = CodeActions["search"]["answer"];

/** What a code or commit search reads with: api's Deps, or a page's own. */
export type CodeSearchDeps = Pick<Deps, "origin" | "code" | "viewer">;

/** What a search's `repo:` scope and paging come to, once checked. */
interface Scope {
  readonly page: number;
  readonly per: number;
  /** `q` less its repo: and fork: qualifiers. */
  readonly text: string;
  readonly named: readonly string[];
  /** fork:only: each repository that isn't a fork answers nothing (repo's `fork` param). */
  readonly forks: { readonly fork?: "only" };
  /** More than one repository: each is asked for the merged page's end. */
  readonly several: boolean;
  /** The refusal for a repository the caller can't read. */
  readonly cannot: () => never;
}

/**
 * The search's scope and page, or the 422 that says why it has none, before any call. `words`:
 * code search wants a term besides its qualifiers; commit search's qualifiers are terms.
 */
function scope(
  deps: CodeSearchDeps,
  query: {
    readonly q: string;
    readonly page: string | null;
    readonly perPage: string | null;
  },
  what: "code" | "commit",
): Scope {
  const page = positive(query.page, 1);
  const perPage = positive(query.perPage, PER_PAGE);
  if (page === null || perPage === null)
    return invalid("page and per_page must be positive integers");
  const per = Math.min(perPage, MAX_PER_PAGE);
  if (query.q.trim() === "") return failed("missing", "q is missing.");
  if ((page - 1) * per >= MAX_RESULTS)
    return invalid(
      "Only the first " + String(MAX_RESULTS) + " search results are available",
    );
  const { text, repos, fork } = parse(query.q);
  if (text === "")
    return failed(
      "missing",
      what === "code"
        ? "A search term is required besides qualifiers."
        : "A search term or a qualifier besides repo: is required.",
    );
  if (repos.length === 0)
    return failed(
      "missing",
      (what === "code" ? "Code" : "Commit") +
        " search needs a repository: add repo:owner/name (up to " +
        String(MAX_REPO_QUALIFIERS) +
        ").",
    );
  if (fork !== null && fork !== "true" && fork !== "only")
    return failed("invalid", "fork: is true or only.");
  if (repos.length > MAX_REPO_QUALIFIERS)
    return invalid(
      "at most " + String(MAX_REPO_QUALIFIERS) + " repo: qualifiers",
    );
  // A stranger is told what the repository's pages tell them; signed in, GitHub's 422.
  const cannot = (): never => {
    if (deps.viewer === undefined)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
    return failed("invalid", CANNOT);
  };
  const named: string[] = [];
  for (const n of repos) {
    if (n === null) return cannot();
    named.push(n);
  }
  const several = named.length > 1;
  if (several && page * per > MAX_PER_PAGE)
    return invalid(
      "With more than one repo:, only the first " +
        String(MAX_PER_PAGE) +
        " results are available",
    );
  const forks: Scope["forks"] = fork === "only" ? { fork: "only" } : {};
  return { page, per, text, named, forks, several, cannot };
}

/** `owner/name` as a code read names it. */
function repoOf(full: string): { owner: string; name: string } {
  const [owner = "", name = ""] = full.split("/");
  return { owner, name };
}

/** The page params each repository is asked: its own page, or the merged page's end. */
function pageOf(s: Scope): { page: number; per_page: number } {
  return s.several
    ? { page: 1, per_page: s.page * s.per }
    : { page: s.page, per_page: s.per };
}

/** GitHub's /search/code body, with ours. */
export type CodeSearchBody = {
  total_count: number;
  incomplete_results: boolean;
  /** Ours: named repositories with code their index doesn't cover yet. */
  unindexed?: string[];
  /** Ours: files among those searched whose content isn't indexed, only their path. */
  path_only_files?: number;
  items: ReturnType<typeof itemShape>[];
};

/**
 * The page of code search `query` asks for, as GitHub's /search/code body. `client` makes the
 * reads: a page passes its own, which counts each and asks again on a fresh seal.
 */
export async function searchCode(
  deps: CodeSearchDeps,
  query: CodeSearchQuery,
  client: Pick<CodeClient, "read"> = codeClient,
): Promise<CodeSearchBody> {
  const s = scope(deps, query, "code");
  const access = await deps.code();
  const answers = await Promise.all(
    s.named.map(async (full) => ({
      full,
      r: await client.read(access, {
        repo: repoOf(full),
        action: "search",
        params: { q: s.text, ...s.forks, ...pageOf(s) },
      }),
    })),
  );
  const found: { full: string; a: SearchAnswer }[] = [];
  for (const { full, r } of answers)
    found.push({
      full,
      a: answered(r, s.cannot, deps.viewer !== undefined),
    });
  const items = found
    .flatMap(({ full, a }) =>
      a.items.map((it) => ({ full, ref: a.indexed ?? "", it })),
    )
    .sort((x, y) =>
      y.it.score !== x.it.score
        ? y.it.score - x.it.score
        : x.full === y.full
          ? x.it.path < y.it.path
            ? -1
            : 1
          : x.full < y.full
            ? -1
            : 1,
    );
  const listed = s.several
    ? items.slice((s.page - 1) * s.per, s.page * s.per)
    : items;
  const pathOnly = found.reduce((n, { a }) => n + (a.path_only ?? 0), 0);
  const unindexed = found
    .filter(({ a }) => a.indexed === null && a.behind)
    .map(({ full }) => full);
  return {
    total_count: Math.min(
      found.reduce((n, { a }) => n + a.total_count, 0),
      MAX_RESULTS,
    ),
    incomplete_results: found.some(({ a }) => a.incomplete_results),
    ...(unindexed.length > 0 ? { unindexed } : {}),
    // Ours: files among those searched whose content isn't, only their path.
    ...(pathOnly > 0 ? { path_only_files: pathOnly } : {}),
    items: listed.map(({ full, ref, it }) =>
      itemShape(deps.origin, full, ref, it, query.textMatch),
    ),
  };
}

export interface CommitSearchQuery {
  /** `q`, `page`, `per_page`, `sort` and `order` as given; null when absent. */
  readonly q: string;
  readonly page: string | null;
  readonly perPage: string | null;
  readonly sort: string | null;
  readonly order: string | null;
}

type CommitAnswer = CodeActions["searchCommits"]["answer"];
type CommitItem = CommitAnswer["items"][number];

/** GitHub's /search/commits body. */
export type CommitSearchBody = {
  total_count: number;
  incomplete_results: boolean;
  items: ReturnType<typeof commitShape>[];
};

/**
 * The page of commit search `query` asks for, as GitHub's /search/commits body: each named
 * repository's own commit index (RepoService /code/searchCommits), one call a repository, merged
 * best match first, or by `sort`'s date. A repository whose history isn't wholly indexed yet makes
 * the answer `incomplete_results`.
 */
export async function searchCommits(
  deps: CodeSearchDeps,
  query: CommitSearchQuery,
  client: Pick<CodeClient, "read"> = codeClient,
): Promise<CommitSearchBody> {
  const sort =
    query.sort === null || query.sort === ""
      ? undefined
      : query.sort === "author-date" || query.sort === "committer-date"
        ? query.sort
        : invalid("sort must be author-date or committer-date");
  const order =
    query.order === null || query.order === ""
      ? "desc"
      : query.order === "asc" || query.order === "desc"
        ? query.order
        : invalid("order must be asc or desc");
  const s = scope(deps, query, "commit");
  const access = await deps.code();
  const answers = await Promise.all(
    s.named.map(async (full) => ({
      full,
      r: await client.read(access, {
        repo: repoOf(full),
        action: "searchCommits",
        params: {
          q: s.text,
          ...s.forks,
          ...(sort === undefined ? {} : { sort }),
          order,
          ...pageOf(s),
        },
      }),
    })),
  );
  const found: { full: string; a: CommitAnswer }[] = [];
  for (const { full, r } of answers)
    found.push({
      full,
      a: answered(r, s.cannot, deps.viewer !== undefined),
    });
  const dir = order === "asc" ? 1 : -1;
  const dateOf = (it: CommitItem): number =>
    sort === "author-date" ? it.author.at : it.committer.at;
  const items = found
    .flatMap(({ full, a }) => a.items.map((it) => ({ full, it })))
    .sort((x, y) =>
      sort !== undefined && dateOf(x.it) !== dateOf(y.it)
        ? dir * (dateOf(x.it) - dateOf(y.it))
        : y.it.score !== x.it.score
          ? y.it.score - x.it.score
          : y.it.committer.at - x.it.committer.at,
    );
  const listed = s.several
    ? items.slice((s.page - 1) * s.per, s.page * s.per)
    : items;
  return {
    total_count: Math.min(
      found.reduce((n, { a }) => n + a.total_count, 0),
      MAX_RESULTS,
    ),
    incomplete_results: found.some(({ a }) => a.incomplete_results),
    items: listed.map(({ full, it }) => commitShape(deps.origin, full, it)),
  };
}

/**
 * `GET /api/v3/search/index/:owner/:repo` (ours): what the code index holds for a repository the
 * caller reads, so an agent can tell whether its push is searchable yet (`indexed` against the
 * commit it pushed). The Repo's own manifest, one call; 404 for one the caller can't read.
 */
export async function searchIndex(
  deps: Deps,
  owner: string,
  name: string,
): Promise<Readonly<Record<string, unknown>>> {
  const a = codeAnswered<CodeActions["searchIndex"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "searchIndex",
      params: {},
    }),
  );
  return {
    repository: owner + "/" + name,
    indexed: a.indexed,
    updated_at:
      a.updatedAt === null
        ? null
        : new Date(a.updatedAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
    segments: a.segments,
    documents: a.documents,
    bytes: a.bytes,
    stats: a.stats,
  };
}

/** A signature as GitHub's git commit names it. */
function signature(sig: CommitItem["author"]) {
  return {
    name: sig.name,
    email: sig.email,
    date: new Date(sig.at).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

/** One commit as GitHub's commit search item. */
function commitShape(origin: string, full: string, it: CommitItem) {
  const [owner = "", name = ""] = full.split("/");
  const api = origin + "/api/v3/repos/" + full;
  const html = origin + "/" + full;
  return {
    url: api + "/commits/" + it.oid,
    sha: it.oid,
    html_url: html + "/commit/" + it.oid,
    comments_url: api + "/commits/" + it.oid + "/comments",
    commit: {
      url: api + "/git/commits/" + it.oid,
      author: signature(it.author),
      committer: signature(it.committer),
      message: it.message,
      tree: { url: api + "/git/trees/" + it.tree, sha: it.tree },
      comment_count: 0,
    },
    // GitHub's accounts for the signatures: the index keeps names and emails, not accounts.
    author: null,
    committer: null,
    parents: it.parents.map((sha) => ({
      url: api + "/commits/" + sha,
      html_url: html + "/commit/" + sha,
      sha,
    })),
    repository: {
      name,
      full_name: full,
      html_url: html,
      url: api,
      owner: { login: owner },
    },
    score: it.score,
  };
}

/**
 * A repository's search answer, or the refusal as `cannot` says it, or the failure as its error.
 * `signedIn`: the caller has a credential. The code read answers a stranger's private or missing
 * repository as "auth" (git's prompt for credentials); search tells a stranger it's missing, as
 * the repository's pages do (docs/api/code.md, "Code search").
 */
function answered<T>(
  r: CodeAnswered<T> | CodeFailed | Refused,
  cannot: () => never,
  signedIn: boolean,
): T {
  if ("refused" in r) {
    // A credential that doesn't open is the caller's to fix, whatever it searched.
    if (r.refused === "auth" && signedIn)
      throw new HttpError({ status: 401, type: "auth", message: r.message });
    return cannot();
  }
  if (!r.ok) {
    const v = r.value;
    const message = "error" in v ? v.error : v.message;
    if (r.status === 422) return invalid(message);
    throw new HttpError({ status: r.status, type: "unavailable", message });
  }
  return r.value;
}

/** One match as GitHub's code search item (main's search/api.ts, and web's code reads). */
function itemShape(
  origin: string,
  full: string,
  ref: string,
  it: SearchAnswer["items"][number],
  textMatch: boolean,
) {
  const [owner = "", name = ""] = full.split("/");
  const api = origin + "/api/v3/repos/" + full;
  const path = it.path.split("/").map(encodeURIComponent).join("/");
  return {
    name: it.path.split("/").at(-1) ?? it.path,
    path: it.path,
    sha: it.sha,
    url: api + "/contents/" + path + "?ref=" + ref,
    git_url: api + "/git/blobs/" + it.sha,
    html_url: origin + "/" + full + "/blob/" + ref + "/" + path,
    score: it.score,
    language: it.language,
    repository: {
      name,
      full_name: full,
      html_url: origin + "/" + full,
      url: api,
      owner: { login: owner },
    },
    ...(it.content_indexed === false ? { path_only: true } : {}),
    ...(textMatch
      ? {
          // Ours: matching lines past those listed.
          ...(it.match_lines !== undefined && it.match_lines > it.matches.length
            ? { text_matches_omitted: it.match_lines - it.matches.length }
            : {}),
          text_matches: it.matches.map((m) => ({
            object_url: api + "/contents/" + path + "?ref=" + ref,
            object_type: "FileContent",
            property: "content",
            fragment: m.text,
            // Ours: the line the fragment is.
            line: m.line,
            matches: m.ranges.map(([s, e]) => ({
              text: m.text.slice(s, e),
              indices: [s, e] as [number, number],
            })),
          })),
        }
      : {}),
  };
}

// ---- issues and repositories (main's search/metaapi.ts), on repo's merged reads ----

/** GET /search/issues and /search/repositories as given: `q`, and the paging and order params. */
export interface MetaSearchQuery {
  readonly q: string;
  readonly page: string | null;
  readonly perPage: string | null;
  readonly sort: string | null;
  readonly order: string | null;
}

/**
 * The page and its window: repo's merged reads page by cursor, so a page past the first is read
 * as the first `page × per` (at most MAX_PER_PAGE, one read) and cut here.
 */
function windowOf(query: MetaSearchQuery): {
  readonly page: number;
  readonly per: number;
  readonly order: "asc" | "desc";
} {
  const page = positive(query.page, 1);
  const perPage = positive(query.perPage, PER_PAGE);
  if (page === null || perPage === null)
    return invalid("page and per_page must be positive integers");
  const per = Math.min(perPage, MAX_PER_PAGE);
  if (query.q.trim() === "") return failed("missing", "q is missing.");
  if ((page - 1) * per >= MAX_RESULTS)
    return invalid(
      "Only the first " + String(MAX_RESULTS) + " search results are available",
    );
  if (page * per > MAX_PER_PAGE)
    return invalid(
      "Only the first " +
        String(MAX_PER_PAGE) +
        " results of this search are available: narrow it with qualifiers",
    );
  const order =
    query.order === null || query.order === ""
      ? "desc"
      : query.order === "asc" || query.order === "desc"
        ? query.order
        : invalid("order must be asc or desc");
  return { page, per, order };
}

/** GitHub's issue search sorts: best match (none) and these. */
const ISSUE_SORTS = new Set(["created", "updated", "comments"]);

/** The people qualifiers an issue query names, as IssueQuery holds them. */
const PEOPLE = [
  "author",
  "assignee",
  "requested",
  "mentions",
  "commenter",
  "involves",
  // user: or org:, the account owning the repository.
  "owner",
] as const;

const isMe = (login: string): boolean => login.toLowerCase() === "@me";

/** The logins an issue search's qualifiers name, for the directory: @me is the caller's, not a login. */
export const loginsIn = (q: IssueQuery): string[] =>
  PEOPLE.map((k) => q[k]).filter((l): l is string => l !== null && !isMe(l));

/**
 * An issue search's qualifiers as repo's reviews read narrows by them, with the matches counted.
 * `idOf` gives a login's account, null for one nobody has; undefined when such a login (or @me
 * signed out) means nothing can match.
 */
export function narrowOf(
  q: IssueQuery,
  viewerId: number | undefined,
  idOf: (login: string) => number | null,
): ReadsClient.ReviewsQuery["narrow"] | undefined {
  const ids = new Map<(typeof PEOPLE)[number], number>();
  for (const k of PEOPLE) {
    const login = q[k];
    if (login === null) continue;
    const id = isMe(login) ? (viewerId ?? null) : idOf(login);
    if (id === null) return undefined;
    ids.set(k, id);
  }
  return {
    authorId: ids.get("author"),
    involvedId: ids.get("assignee"),
    noAssignee: q.noAssignee ? true : undefined,
    requestedId: ids.get("requested"),
    mentionedId: ids.get("mentions"),
    commenterId: ids.get("commenter"),
    involvesId: ids.get("involves"),
    ownerId: ids.get("owner"),
    labels: q.labels.length > 0 ? q.labels : undefined,
    noLabel: q.noLabel ? true : undefined,
    parent: q.parent?.number,
    type: q.issueType ?? undefined,
    hasParent: q.hasParent,
    typed: q.typed,
    subIssues: q.subIssues,
    merged: q.merged,
    draft: q.draft,
    // GitHub's search includes archived repositories unless archived: says otherwise.
    archived: q.archived ?? "any",
    comments: q.comments,
    updated: q.updated,
    created: q.created,
    closed: q.closed,
    mergedAt: q.mergedAt,
    count: true,
  };
}

/**
 * GET /search/issues: issues and pull requests the caller reads, as web's search reads them (repo's
 * merged reviews, the query's qualifiers narrowing them, user: and org: to an owner's repositories),
 * newest update first, or by `sort`'s
 * column over the window read. repo: names the repositories to look in, at most
 * MAX_REPO_QUALIFIERS, each read to the page's end and merged; a signed-in caller naming one it
 * can't read is GitHub's 422, a stranger's 404. A qualifier it can't apply is refused. A login the
 * directory doesn't know matches nothing. Calls: the names (1, when the query names any), each
 * repository's access (1, with repo:) and reviews (1), their authors and repositories (2).
 */
export async function searchIssues(
  deps: Deps,
  query: MetaSearchQuery,
): Promise<Readonly<Record<string, unknown>>> {
  const { page, per, order } = windowOf(query);
  const sort =
    query.sort === null || query.sort === ""
      ? null
      : ISSUE_SORTS.has(query.sort)
        ? query.sort
        : invalid("sort must be created, updated or comments");
  const q = issueQuery(query.q, { filter: "all", kind: null, state: "all" });
  const named0 = [
    ...new Set(parse(query.q).repos.map((r) => r?.toLowerCase() ?? null)),
  ];
  // parent-issue: reads its parent's repository alone (a sub-issue is in it): with a repo: that
  // isn't that one, nothing matches.
  const parentRepo = q.parent?.repo.toLowerCase() ?? null;
  if (parentRepo !== null && named0.some((r) => r !== parentRepo))
    return { total_count: 0, incomplete_results: false, items: [] };
  const repos = parentRepo === null ? named0 : [parentRepo];
  if (repos.length > MAX_REPO_QUALIFIERS)
    return failed(
      "invalid",
      "A search takes at most " +
        String(MAX_REPO_QUALIFIERS) +
        " repo: qualifiers.",
    );
  const cannot = (): never => {
    if (deps.viewer === undefined)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
    return failed("invalid", CANNOT);
  };
  const named = repos.map((r) => {
    const [owner = "", name = ""] = (r ?? cannot()).split("/");
    return { owner, name };
  });
  applied(q.ignored);
  const logins = loginsIn(q);
  const none = { total_count: 0, incomplete_results: false, items: [] };
  const found =
    logins.length > 0 || named.length > 0
      ? await reposAndLogins(deps.directory, named, logins)
      : undefined;
  // An old name and the new one are one repository.
  const repoIds = [
    ...new Set((found?.repos ?? []).map((r) => r?.id ?? cannot())),
  ];
  if (repoIds.length > MAX_ISSUE_REPOS)
    return failed(
      "invalid",
      "An issue search reads at most " +
        String(MAX_ISSUE_REPOS) +
        " repositories.",
    );
  // Each Repo decides whether the caller reads it: its refusal is the search's.
  await Promise.all(
    repoIds.map(async (repoId) => {
      try {
        await deps.repo.get({ repoId });
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return cannot();
        throw error;
      }
    }),
  );
  const narrow = narrowOf(
    q,
    deps.viewer?.accountId,
    (login) =>
      found?.accounts.get(login.toLowerCase())?.id ??
      found?.agents.get(login.toLowerCase())?.id ??
      null,
  );
  if (narrow === undefined) return none;
  // A sort other than the read's own (newest update) orders the window read, so the window is
  // every result there can be (MAX_PER_PAGE), not just this page's end: with per_page=1 and
  // sort=comments, the first item is the most commented of them all, not the newest.
  const resorted = !(sort === null || (sort === "updated" && order === "desc"));
  const window = resorted ? MAX_PER_PAGE : page * per;
  const reviewsIn = (repoId: number | null) =>
    ReadsClient.reviews(deps.reads, {
      filter: q.filter,
      state: q.state,
      kind: q.kind,
      q: q.words,
      repoId,
      narrow,
      cursor: null,
      limit: window,
    });
  const answers = await Promise.all(
    repoIds.length === 0 ? [reviewsIn(null)] : repoIds.map(reviewsIn),
  );
  // Each read is its repository's newest, to the page's end: the newest of them all are among them.
  const read = answers
    .flatMap((a) => a.reviews)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, window);
  const dir = order === "asc" ? 1 : -1;
  const keyOf = (e: (typeof read)[number]): number =>
    sort === "created"
      ? e.createdAt
      : sort === "comments"
        ? e.comments
        : e.updatedAt;
  const sorted = resorted
    ? [...read].sort((a, b) => dir * (keyOf(a) - keyOf(b)))
    : read;
  const listed = sorted.slice((page - 1) * per, page * per);
  const total = answers.reduce(
    (n, a) => n + (a.total?.count ?? a.reviews.length),
    0,
  );
  const withheld = [...new Set(answers.flatMap((a) => a.withheld ?? []))];
  const [people, names] = await Promise.all([
    namedByIds(
      deps.directory,
      listed.map((e) => e.authorId),
    ),
    reposByIds(
      deps.directory,
      listed.map((e) => e.repoId),
    ),
  ]);
  return {
    total_count: Math.min(total, MAX_RESULTS),
    // A sort other than the read's own orders only the window read: said so when more matched.
    incomplete_results:
      answers.some((a) => a.total?.capped === true || (a.omitted ?? 0) > 0) ||
      (sorted !== read && total > read.length),
    // githost's own: a search that finds nothing for want of a permission isn't taken for "none".
    ...(withheld.length === 0 ? {} : { withheld }),
    items: listed.flatMap((e) => {
      const r = names.get(e.repoId);
      if (r === undefined) return [];
      const agent = people.agents.get(e.authorId);
      const account = people.accounts.get(e.authorId);
      return [
        issueShape(deps.origin, r, e, {
          login: agent?.login ?? account?.login ?? "ghost",
          id: e.authorId,
          type: agent !== undefined ? "Bot" : "User",
          // A Bot's owner, as GET /users/:login shows it (a stranger's answer drops it).
          ...(agent === undefined
            ? {}
            : { agent_owner: { login: agent.owner, type: agent.ownerType } }),
        }),
      ];
    }),
  };
}

type Listed = ReadsClient.ReviewsAnswer["reviews"][number];

/** One issue or pull request as GitHub's issue search item. */
function issueShape(
  origin: string,
  r: DirectoryRepo,
  e: Listed,
  user: {
    readonly login: string;
    readonly id: number;
    readonly type: string;
    readonly agent_owner?:
      | { readonly login: string; readonly type: string }
      | undefined;
  },
): Readonly<Record<string, unknown>> {
  const full = r.owner + "/" + r.name;
  const api = origin + "/api/v3/repos/" + full;
  const html = origin + "/" + full;
  const iso = (ms: number): string =>
    new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  const pull = e.kind === "pull";
  return {
    id: issueId(r.id, e.number),
    url: api + "/issues/" + String(e.number),
    repository_url: api,
    labels_url: api + "/issues/" + String(e.number) + "/labels{/name}",
    comments_url: api + "/issues/" + String(e.number) + "/comments",
    html_url: html + (pull ? "/pull/" : "/issues/") + String(e.number),
    node_id: nodeId(
      pull ? "PullRequest" : "Issue",
      { id: r.id, owner: r.owner, name: r.name },
      e.number,
    ),
    number: e.number,
    title: e.title,
    user: {
      login: user.login,
      id: user.id,
      type: user.type,
      ...(user.agent_owner === undefined
        ? {}
        : { agent_owner: user.agent_owner }),
    },
    labels: e.labels.map((l) => ({ name: l.name, color: l.color })),
    state: e.state === "open" ? "open" : "closed",
    locked: false,
    assignees: [],
    comments: e.comments,
    created_at: iso(e.createdAt),
    updated_at: iso(e.updatedAt),
    closed_at: e.closedAt === null ? null : iso(e.closedAt),
    author_association: "NONE",
    ...(pull
      ? {
          draft: e.pull?.draft ?? false,
          pull_request: {
            url: api + "/pulls/" + String(e.number),
            html_url: html + "/pull/" + String(e.number),
            merged_at: e.mergedAt === null ? null : iso(e.mergedAt),
          },
        }
      : {}),
    body: null,
    score: 1,
  };
}

/**
 * GET /search/repositories: every public repository and the caller's own, as web's search reads
 * them (repo's merged reads, rank=bm25: BM25 over the public corpus, the exact name first), with
 * in:, user: and org:, and pushed:; sort=updated is the latest push first. GitHub's other sorts
 * (stars, forks, help-wanted-issues) have nothing here to order by: best match, said so as
 * incomplete. Calls: the search (1), the owners (1).
 */
export async function searchRepositories(
  deps: Deps,
  query: MetaSearchQuery,
): Promise<Readonly<Record<string, unknown>>> {
  const { page, per, order } = windowOf(query);
  const asked =
    query.sort === null || query.sort === "" ? null : query.sort.toLowerCase();
  if (
    asked !== null &&
    asked !== "updated" &&
    asked !== "stars" &&
    asked !== "forks" &&
    asked !== "help-wanted-issues"
  )
    return invalid("sort must be stars, forks, help-wanted-issues or updated");
  const q = repoQuery(query.q);
  applied(q.ignored);
  const updated = asked === "updated" || q.sort === "updated";
  const answer = await ReadsClient.search(deps.reads, {
    q: q.words,
    narrow: {
      ...(q.in === undefined ? {} : { in: q.in }),
      ...(q.owner === null ? {} : { owner: q.owner }),
      ...(q.pushed === undefined ? {} : { pushed: q.pushed }),
      count: true,
    },
    cursor: null,
    limit: page * per,
    rank: "bm25",
    ...(updated ? { sort: "updated" } : {}),
  });
  const read =
    updated && order === "asc" ? [...answer.repos].reverse() : answer.repos;
  const listed = read.slice((page - 1) * per, page * per);
  const owners = await accountsByIds(
    deps.directory,
    listed.map((r) => r.ownerId),
  );
  const total = answer.total?.count ?? answer.repos.length;
  return {
    total_count: Math.min(total, MAX_RESULTS),
    incomplete_results:
      answer.total?.capped === true ||
      (answer.omitted ?? 0) > 0 ||
      (asked !== null && asked !== "updated") ||
      (updated && order === "asc" && total > answer.repos.length),
    items: listed.map((r) => {
      const o = owners.get(r.ownerId);
      const owner: Account = {
        id: r.ownerId,
        login: r.ownerLogin,
        type: o?.type ?? "User",
      };
      const iso = (ms: number | null): string | null =>
        ms === null
          ? null
          : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
      return {
        ...repoMinimalShape(r, {
          origin: deps.origin,
          owner,
          cloneUrl: cloneUrl(deps.origin, r.ownerLogin, r.name),
        }),
        description: r.description,
        fork: r.parentId !== null,
        created_at: iso(r.createdAt),
        updated_at: iso(r.updatedAt),
        pushed_at: iso(r.pushedAt),
        default_branch: r.defaultBranch,
        open_issues_count: r.openPulls,
        score: 1,
      };
    }),
  };
}
