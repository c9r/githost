// GET /api/v3/search/code: GitHub's /search/code, over the engine's code index, for the
// repositories `repo:` names (src/search/scoped.ts). Subrequests, fixed: Account DO 1 (verify) +
// ≤5 Repo DO (access and manifest, one call each) + engine 1 (query) = 7.
import { engineFetch } from "../budget";
import { json, publicOrigin } from "../env";
import type { Manifest } from "./repo";
import { metaApi } from "./metaapi";
import { apiUrl, blobUrl, fullOf, handleOf, repoObject } from "./names";
import { parseQuery } from "./query";
import { askRepos, MAX_REPO_QUALIFIERS, missingScope } from "./scoped";
import type { SearchEnv } from "./seam";

export { MAX_REPO_QUALIFIERS };
/** As GitHub: only the first 1000 results of a search are available. */
const MAX_RESULTS = 1000;
const DOCS = "https://docs.github.com/rest/search/search#search-code";
const TEXT_MATCH = "application/vnd.github.text-match+json";

/** The engine's answer to `POST /repos/<repo>/search/query` (design.md, "Engine interface"). */
export interface EngineQueryResult {
  total_count: number;
  incomplete_results: boolean;
  /** Files in what was searched indexed by path only (over 1 MiB, binary or minified). */
  path_only?: number | undefined;
  items: {
    repo: string;
    path: string;
    sha: string;
    language: string | null;
    score: number;
    matches: { line: number; text: string; ranges: [number, number][] }[];
    /** Every matching line, of which `matches` shows the first 5. */
    match_lines?: number | undefined;
    /** False when the file is indexed by path only: its content can't match. */
    content_indexed?: boolean | undefined;
  }[];
}

export const invalid = (message: string, errors: unknown[] = []) =>
  json({ message, errors, documentation_url: DOCS, status: "422" }, 422);

export function intParam(v: string | null, def: number): number | null {
  if (v === null || v === "") return def;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export async function searchApi(
  req: Request,
  env: SearchEnv,
  url: URL,
): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "");
  const ix = /^\/api\/v3\/search\/index\/([^/]+(?:\/[^/]+)?)$/.exec(path)?.[1];
  if (ix !== undefined && req.method === "GET")
    return indexStatus(req, env, decodeURIComponent(ix));
  if (
    [
      "/api/v3/search/repositories",
      "/api/v3/search/commits",
      "/api/v3/search/issues",
      "/api/v3/search/reindex",
    ].includes(path)
  )
    return metaApi(
      req,
      env,
      url,
      path.slice("/api/v3/search/".length) as
        | "repositories"
        | "commits"
        | "issues"
        | "reindex",
    );
  if (path !== "/api/v3/search/code")
    return json({ message: "Not Found", documentation_url: DOCS }, 404);
  if (req.method !== "GET" && req.method !== "HEAD")
    return json({ message: "Method Not Allowed" }, 405);
  const sp = url.searchParams;
  const q = sp.get("q") ?? "";
  const page = intParam(sp.get("page"), 1);
  const perPage = intParam(sp.get("per_page"), 30);
  if (page === null || perPage === null)
    return invalid("page and per_page must be positive integers");
  const per = Math.min(perPage, 100);
  if (q.trim() === "")
    return invalid("Validation Failed", [
      { resource: "Search", field: "q", code: "missing" },
    ]);
  if ((page - 1) * per >= MAX_RESULTS)
    return invalid("Only the first 1000 search results are available");
  const parsed = parseQuery(q);
  if (parsed.text.trim() === "")
    return invalid("Validation Failed", [
      {
        resource: "Search",
        field: "q",
        code: "missing",
        message: "a search term is required besides qualifiers",
      },
    ]);

  // Which repositories: those named by repo: (each must be readable, as GitHub); one Repo DO call
  // each, which checks access and returns the code index's manifest. Forks named by repo: are
  // searched; fork:only keeps only those (fork:true is accepted: a named fork is searched anyway).
  if (parsed.repos === undefined) return missingScope("code");
  const asked = await askRepos(env, req, parsed.repos, () => ({
    kind: "code",
  }));
  if (asked instanceof Response) return asked;
  const answers = asked.results.filter(
    (r) => parsed.fork !== "only" || r.fork === true,
  );
  // The engine knows a repository by its storage key (`r<id>`), the middle of its segment keys.
  const engineKey = (m: Manifest) =>
    /^search\/([^/]+)\//.exec(m.segments[0]?.key ?? "")?.[1] ?? null;
  // Every indexed manifest has an engine key.
  const manifests = answers.flatMap((r) => {
    const key = r.manifest !== undefined ? engineKey(r.manifest) : null;
    return r.manifest !== undefined && key !== null
      ? [{ repo: handleOf(r.repo), key, ...r.manifest }]
      : [];
  });
  const handleByKey = new Map(manifests.map((m) => [m.key, m.repo]));
  // Repositories with code but no current index yet (named in the answer, our addition).
  const unindexed = answers
    .filter((r) => r.empty !== true && r.manifest === undefined)
    .map((r) => handleOf(r.repo));
  const behind = answers.some((r) => r.incomplete);
  let result: EngineQueryResult = {
    total_count: 0,
    incomplete_results: false,
    items: [],
  };
  // Nothing indexed: nothing to search, and no engine to ask. (This once asked a fixed engine,
  // `r0`, to parse the query, which sent every tenant's unindexed searches to one Container:
  // notebooks/choke-points.md.) The answer says which repositories aren't indexed yet; a query the
  // engine can't read is a 422 once there's something to read it against.
  const [first] = manifests;
  if (first !== undefined) {
    // The engine of the first repository asked for: the query reads every named repository's
    // segments there (≤ 100, each named, so its load follows traffic about that repository).
    const at = first.key;
    const res = await engineFetch(
      env,
      `${env.ENGINE_URL}/repos/${encodeURIComponent(at)}/search/query`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          repos: manifests.map((m) => ({
            repo: m.key,
            commit: m.indexed,
            segments: m.segments.map((s) => s.key),
          })),
          q: parsed.text,
          page,
          per_page: per,
        }),
      },
    );
    if (res.status === 400 || res.status === 422) {
      const e = (await res.json().catch(() => ({}))) as { error?: string };
      return invalid(e.error ?? "invalid query", [
        { resource: "Search", field: "q", code: "invalid", message: e.error },
      ]);
    }
    if (!res.ok)
      return json(
        { message: `search engine unavailable (${res.status})` },
        503,
      );
    result = await res.json<EngineQueryResult>();
    result.items = result.items.map((it) => ({
      ...it,
      repo: handleByKey.get(it.repo) ?? it.repo,
    }));
  }
  const commits = new Map(manifests.map((m) => [m.repo, m.indexed]));
  const origin = publicOrigin(env, url);
  const textMatch = (req.headers.get("accept") ?? "").includes(TEXT_MATCH);
  const body = {
    total_count: result.total_count,
    // Also incomplete while a named repository's index is missing or behind its default branch.
    incomplete_results:
      result.incomplete_results || behind || unindexed.length > 0,
    ...(unindexed.length > 0 ? { unindexed: unindexed.map(fullOf) } : {}),
    // Ours: files a content query can't match, indexed by path only (docs/api/code.md).
    ...((result.path_only ?? 0) > 0
      ? { path_only_files: result.path_only }
      : {}),
    items: result.items.map((it) => {
      const api = apiUrl(origin, it.repo);
      const ref = commits.get(it.repo) ?? "";
      const contents = `${api}/contents/${it.path.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`;
      return {
        name: it.path.split("/").at(-1),
        path: it.path,
        sha: it.sha,
        url: contents,
        git_url: `${api}/git/blobs/${it.sha}`,
        html_url: blobUrl(origin, it.repo, ref, it.path),
        repository: repoObject(origin, it.repo),
        score: it.score,
        language: it.language,
        ...(it.content_indexed === false ? { path_only: true } : {}),
        ...(textMatch &&
        it.match_lines !== undefined &&
        it.match_lines > it.matches.length
          ? { text_matches_omitted: it.match_lines - it.matches.length }
          : {}),
        ...(textMatch
          ? {
              text_matches: it.matches.map((m) => ({
                object_url: contents,
                object_type: "FileContent",
                property: "content",
                fragment: m.text,
                line: m.line,
                matches: m.ranges.map(([s, e]) => ({
                  text: m.text.slice(s, e),
                  indices: [s, e],
                })),
              })),
            }
          : {}),
      };
    }),
  };
  const res = json(body);
  if (textMatch)
    res.headers.set(
      "x-github-media-type",
      "github.v3; param=text-match; format=json",
    );
  const link = links(
    new URL(url.pathname + url.search, origin),
    page,
    per,
    Math.min(result.total_count, MAX_RESULTS),
  );
  if (link !== null) res.headers.set("link", link);
  return req.method === "HEAD" ? new Response(null, res) : res;
}

/** GitHub's pagination Link header: next, last, first, prev. */
export function links(
  url: URL,
  page: number,
  per: number,
  total: number,
): string | null {
  const last = Math.max(1, Math.ceil(total / per));
  const at = (n: number) => {
    const u = new URL(url);
    u.searchParams.set("page", String(n));
    u.searchParams.set("per_page", String(per));
    return `<${u.href}>`;
  };
  const out: string[] = [];
  if (page > 1) out.push(`${at(page - 1)}; rel="prev"`);
  if (page < last)
    out.push(`${at(page + 1)}; rel="next"`, `${at(last)}; rel="last"`);
  if (page > 1) out.push(`${at(1)}; rel="first"`);
  return out.length > 0 ? out.join(", ") : null;
}

/**
 * `GET /api/v3/search/index/<repo>` (our addition): what the code index holds for a repository
 * the caller reads, so an agent can tell whether its push is searchable yet. Subrequests:
 * Account DO 1 + Repo DO 1.
 */
async function indexStatus(
  req: Request,
  env: SearchEnv,
  repo: string,
): Promise<Response> {
  const name = handleOf(repo);
  const asked = await askRepos(env, req, [name], () => ({ kind: "index" }));
  if (asked instanceof Response)
    return asked.status === 422 ? json({ message: "Not Found" }, 404) : asked;
  const [r] = asked.results;
  if (r === undefined)
    throw new Error("askRepos answers each repository asked");
  const m = r.manifest;
  return json({
    repository: fullOf(name),
    indexed: m?.indexed ?? null,
    updated_at: m !== undefined ? new Date(m.updatedAt).toISOString() : null,
    segments: m?.segments.length ?? 0,
    documents: m?.segments.reduce((n, s) => n + s.docs, 0) ?? 0,
    bytes: m?.segments.reduce((n, s) => n + s.bytes, 0) ?? 0,
    stats: m?.stats ?? null,
  });
}
