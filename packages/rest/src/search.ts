// GET /api/v3/search/code, GitHub's "Search code" (main's search/api.ts and search/scoped.ts), over
// each named repository's own code index: repo's code reads (RepoService /code/search), one call a
// repository, each deciding the caller's access and reading the index in the same call.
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
export const BOUNDS = { searchCode: MAX_REPO_QUALIFIERS } as const;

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

/** The page of code search `query` asks for, as GitHub's /search/code body. */
export async function searchCode(
  deps: Deps,
  query: CodeSearchQuery,
): Promise<Readonly<Record<string, unknown>>> {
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
      "Validation Failed: a search term is required besides qualifiers",
    );
  if (repos.length === 0)
    return invalid(
      "Validation Failed: code search needs a repository: add repo:owner/name (up to " +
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
  const access = await deps.code();
  const answers = await Promise.all(
    named.map(async (full) => {
      const [owner = "", name = ""] = full.split("/");
      return {
        full,
        r: await codeClient.read(access, {
          repo: { owner, name },
          action: "search",
          params: several
            ? { q: text, page: 1, per_page: page * per }
            : { q: text, page, per_page: per },
        }),
      };
    }),
  );
  const found: { full: string; a: SearchAnswer }[] = [];
  for (const { full, r } of answers)
    found.push({ full, a: answered(r, cannot) });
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
  const listed = several ? items.slice((page - 1) * per, page * per) : items;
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

/** A repository's search answer, or the refusal as `cannot` says it, or the failure as its error. */
function answered(
  r: CodeAnswered<SearchAnswer> | CodeFailed | Refused,
  cannot: () => never,
): SearchAnswer {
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
