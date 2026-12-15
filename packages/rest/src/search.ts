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
import type { CodeAnswered, CodeFailed, Refused } from "@githost/repo/packs";
import type { Deps } from "./deps.ts";

/** repo: qualifiers one search takes, at most (main's MAX_REPO_QUALIFIERS). */
export const MAX_REPO_QUALIFIERS = 5;
/** As GitHub: only the first 1,000 results of a search are available. */
export const MAX_RESULTS = 1000;
/** Results a page lists by default, and at most. */
export const PER_PAGE = 30;
export const MAX_PER_PAGE = 100;
/** Subrequests at most: one code read a named repository. */
export const BOUNDS = {
  searchCode: MAX_REPO_QUALIFIERS,
  searchCommits: MAX_REPO_QUALIFIERS,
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

/** A 422, as the port's other REST validation failures answer it: the reason in the message. */
function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

/** A positive integer, or `def` when absent; null when it isn't one. */
function positive(v: string | null, def: number): number | null {
  if (v === null || v === "") return def;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** The words, and the repositories repo: names (`owner/name`; null for a malformed one). */
function parse(q: string): {
  readonly text: string;
  readonly repos: readonly (string | null)[];
} {
  const words: string[] = [];
  const repos: (string | null)[] = [];
  for (const t of q.trim().split(/\s+/)) {
    const m = /^repo:(.*)$/i.exec(t);
    if (m === null) {
      // fork: chose among the named repositories on main; a named repository is searched anyway.
      if (!/^fork:/i.test(t)) words.push(t);
      continue;
    }
    const name = (m[1] ?? "").replaceAll('"', "");
    repos.push(/^[\w.-]+\/[\w.-]+$/.test(name) ? name : null);
  }
  return { text: words.join(" "), repos };
}

/**
 * What a search costs the caller's rate: one a distinct repository it names (main charged each
 * repo:), at least 1 and at most MAX_REPO_QUALIFIERS, since a search naming more is refused.
 */
export function chargeOf(q: string): number {
  const n = new Set(parse(q).repos).size;
  return Math.min(Math.max(n, 1), MAX_REPO_QUALIFIERS);
}

type SearchAnswer = CodeActions["search"]["answer"];

/** What a search's `repo:` scope and paging come to, once checked. */
interface Scope {
  readonly page: number;
  readonly per: number;
  /** `q` less its repo: and fork: qualifiers. */
  readonly text: string;
  readonly named: readonly string[];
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
  deps: Deps,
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
  if (query.q.trim() === "") return invalid("Validation Failed: q is missing");
  if ((page - 1) * per >= MAX_RESULTS)
    return invalid(
      "Only the first " + String(MAX_RESULTS) + " search results are available",
    );
  const { text, repos } = parse(query.q);
  if (text === "")
    return invalid(
      what === "code"
        ? "Validation Failed: a search term is required besides qualifiers"
        : "Validation Failed: a search term or a qualifier besides repo: is required",
    );
  if (repos.length === 0)
    return invalid(
      "Validation Failed: " +
        what +
        " search needs a repository: add repo:owner/name (up to " +
        String(MAX_REPO_QUALIFIERS) +
        ")",
    );
  const names = [...new Set(repos)];
  if (names.length > MAX_REPO_QUALIFIERS)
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
    return invalid("Validation Failed: " + CANNOT);
  };
  const named: string[] = [];
  for (const n of names) {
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
  return { page, per, text, named, several, cannot };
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

/** The page of code search `query` asks for, as GitHub's /search/code body. */
export async function searchCode(
  deps: Deps,
  query: CodeSearchQuery,
): Promise<Readonly<Record<string, unknown>>> {
  const s = scope(deps, query, "code");
  const access = await deps.code();
  const answers = await Promise.all(
    s.named.map(async (full) => ({
      full,
      r: await codeClient.read(access, {
        repo: repoOf(full),
        action: "search",
        params: { q: s.text, ...pageOf(s) },
      }),
    })),
  );
  const found: { full: string; a: SearchAnswer }[] = [];
  for (const { full, r } of answers)
    found.push({ full, a: answered(r, s.cannot) });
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
  const unindexed = found
    .filter(({ a }) => a.indexed === null && a.behind)
    .map(({ full }) => full);
  return {
    total_count: Math.min(
      found.reduce((n, { a }) => n + a.total_count, 0),
      MAX_RESULTS,
    ),
    incomplete_results: found.some(({ a }) => a.incomplete_results),
    // Ours: named repositories with code their index doesn't cover yet.
    ...(unindexed.length > 0 ? { unindexed } : {}),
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

/**
 * The page of commit search `query` asks for, as GitHub's /search/commits body: each named
 * repository's own commit index (RepoService /code/searchCommits), one call a repository, merged
 * best match first, or by `sort`'s date. A repository whose history isn't wholly indexed yet makes
 * the answer `incomplete_results`.
 */
export async function searchCommits(
  deps: Deps,
  query: CommitSearchQuery,
): Promise<Readonly<Record<string, unknown>>> {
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
      r: await codeClient.read(access, {
        repo: repoOf(full),
        action: "searchCommits",
        params: {
          q: s.text,
          ...(sort === undefined ? {} : { sort }),
          order,
          ...pageOf(s),
        },
      }),
    })),
  );
  const found: { full: string; a: CommitAnswer }[] = [];
  for (const { full, r } of answers)
    found.push({ full, a: answered(r, s.cannot) });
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

/** A signature as GitHub's git commit names it. */
function signature(
  sig: CommitItem["author"],
): Readonly<Record<string, unknown>> {
  return {
    name: sig.name,
    email: sig.email,
    date: new Date(sig.at).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

/** One commit as GitHub's commit search item. */
function commitShape(
  origin: string,
  full: string,
  it: CommitItem,
): Readonly<Record<string, unknown>> {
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

/** A repository's search answer, or the refusal as `cannot` says it, or the failure as its error. */
function answered<T>(
  r: CodeAnswered<T> | CodeFailed | Refused,
  cannot: () => never,
): T {
  if ("refused" in r) {
    // A credential that doesn't open is the caller's to fix, whatever it searched.
    if (r.refused === "auth")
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
): Readonly<Record<string, unknown>> {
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
    ...(textMatch
      ? {
          text_matches: it.matches.map((m) => ({
            object_url: api + "/contents/" + path + "?ref=" + ref,
            object_type: "FileContent",
            property: "content",
            fragment: m.text,
            matches: m.ranges.map(([s, e]) => ({
              text: m.text.slice(s, e),
              indices: [s, e],
            })),
          })),
        }
      : {}),
  };
}
