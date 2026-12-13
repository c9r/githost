// A search's scope (docs/SEARCH.md): code, commits and issue and pull request text are searched
// per repository, so a query names them with `repo:` (up to MAX_REPO_QUALIFIERS). Each is one
// Repo DO call, which checks the caller's access in the same call (Repo.search), so a scoped
// search costs the caller's verify, ≤5 Repo DO calls and at most one engine call: 7 subrequests.
import { askerOf, type Authenticated } from "../auth/authorize";
import { repoStub } from "../env";
import type { MetaQuery } from "./metaquery";
import type { RepoSearchReq, RepoSearchRes } from "./repo";
import { invalid } from "./api";
import { repoFullName } from "./seam";
import type { SearchEnv } from "./seam";
import { json } from "../env";

export const MAX_REPO_QUALIFIERS = 5;

export const CANNOT =
  "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.";

/** What a scopeless query is told, by kind of search. */
const HINTS: Record<"code" | "commits" | "issues", string> = {
  code: "Code search needs a repository: add repo:owner/name (up to 5).",
  commits: "Commit search needs a repository: add repo:owner/name (up to 5).",
  issues:
    "Issue and pull request search needs a scope: add repo:owner/name (up to 5), or involves:@me (author:, assignee:, mentions:, commenter: and review-requested: take @me or one of your agents too).",
};

/** GitHub's Validation Failed for a query without a scope, with the qualifiers that would give it one. */
export const missingScope = (kind: keyof typeof HINTS): Response =>
  invalid("Validation Failed", [
    { resource: "Search", field: "q", code: "missing", message: HINTS[kind] },
  ]);

export type Answered = {
  ok: true;
  repo: string;
  incomplete: boolean;
} & Extract<RepoSearchRes, { ok: true }>;

/**
 * Ask each repository `repo:` names (handles; `\0…` for a malformed one) for its part of the
 * search (`ask` builds the request once the caller is known: `@me`). A Response when the search can't run: more than MAX_REPO_QUALIFIERS (422), a credential
 * that didn't verify (401), a stranger naming a repository that isn't public (404, as its pages
 * answer), or a signed-in caller naming one they can't read (422, as GitHub).
 */
export async function askRepos(
  env: SearchEnv,
  req: Request,
  handles: string[],
  ask: (auth: Authenticated) => RepoSearchReq | undefined,
): Promise<{ auth: Authenticated; results: Answered[] } | Response> {
  const names = [...new Set(handles)];
  if (names.length > MAX_REPO_QUALIFIERS)
    return invalid(`at most ${MAX_REPO_QUALIFIERS} repo: qualifiers`);
  const asked = await askerOf(env, req);
  const { auth, asker } = asked;
  if (auth.badCredentials) return json({ message: "Bad credentials" }, 401);
  // A stranger is told what a repository's own pages tell them: a private repository answers
  // exactly as a missing one (404). Signed in, GitHub's 422.
  const cannot = () =>
    auth.subject.type === "Anonymous"
      ? json(
          {
            message: "Not Found",
            documentation_url: "https://docs.github.com/rest",
            status: "404",
          },
          404,
        )
      : invalid("Validation Failed", [
          { message: CANNOT, resource: "Search", field: "q", code: "invalid" },
        ]);
  if (names.some((n) => n.startsWith("\0"))) return cannot();
  const body = ask(auth);
  if (body === undefined)
    return json({ message: "Requires authentication" }, 401);
  const results = await Promise.all(
    names.map(
      (n) =>
        repoStub(env, repoFullName(n)).search(
          asker,
          body,
        ) as Promise<RepoSearchRes>,
    ),
  );
  for (const r of results) asked.charged(r.rate, r.ok ? r.repo : "");
  if (results.some((r) => !r.ok)) return cannot();
  return { auth, results: results as Answered[] };
}

/** Replace `@me` in person qualifiers with the caller's login. Undefined when the caller is anonymous and asked for @me. */
export function withMe<T extends Pick<MetaQuery, "people">>(
  q: T,
  auth: Authenticated,
): T | undefined {
  if (!q.people.some((p) => p.login === "@me")) return q;
  if (auth.subject.type === "Anonymous") return undefined;
  return {
    ...q,
    people: q.people.map((p) =>
      p.login === "@me" ? { ...p, login: auth.subject.login.toLowerCase() } : p,
    ),
  };
}

/**
 * Merge each repository's sorted rows into one page: `rows` sorted by `before(a, b)` (a sorts
 * first), then `offset`…`offset + limit`. Each repository returned its first offset + limit.
 */
export function mergePage<T>(
  lists: T[][],
  before: (a: T, b: T) => number,
  offset: number,
  limit: number,
): T[] {
  return lists
    .flat()
    .sort(before)
    .slice(offset, offset + limit);
}
