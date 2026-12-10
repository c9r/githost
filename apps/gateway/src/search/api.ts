// GET /api/v3/search/code: GitHub's /search/code, over the engine's code index.
// Subrequests, fixed: Registry 1 (who is calling) + Registry 1 (readable repositories, or up to
// MAX_REPO_QUALIFIERS access checks for `repo:`) + Search DO 1 (manifests) + engine 1 (query).
import { engineFetch } from "../budget";
import { json, publicOrigin } from "../env";
import type { Manifest } from "./do";
import { metaApi } from "./metaapi";
import { OWNER, parseQuery } from "./query";
import { type SearchEnv, canRepos, readableNames, searchStub } from "./seam";

/** Repositories one request searches without `repo:`; past that, `incomplete_results`. */
export const MAX_REPOS = 50;
export const MAX_REPO_QUALIFIERS = 5;
/** As GitHub: only the first 1000 results of a search are available. */
const MAX_RESULTS = 1000;
const DOCS = "https://docs.github.com/rest/search/search#search-code";
const TEXT_MATCH = "application/vnd.github.text-match+json";

/** The engine's answer to `POST /repos/<repo>/search/query` (design.md, "Engine interface"). */
export interface EngineQueryResult {
  total_count: number;
  incomplete_results: boolean;
  items: {
    repo: string;
    path: string;
    sha: string;
    language: string | null;
    score: number;
    matches: { line: number; text: string; ranges: [number, number][] }[];
  }[];
}

export const invalid = (message: string, errors: unknown[] = []) =>
  json({ message, errors, documentation_url: DOCS, status: "422" }, 422);

export function intParam(v: string | null, def: number): number | null {
  if (v === null || v === "") return def;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export async function searchApi(req: Request, env: SearchEnv, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "");
  const ix = /^\/api\/v3\/search\/index\/([^/]+)$/.exec(path);
  if (ix && req.method === "GET") return indexStatus(req, env, decodeURIComponent(ix[1]));
  if (["/api/v3/search/repositories", "/api/v3/search/commits", "/api/v3/search/issues", "/api/v3/search/reindex"].includes(path))
    return metaApi(req, env, url, path.slice("/api/v3/search/".length) as "repositories" | "commits" | "issues" | "reindex");
  if (path !== "/api/v3/search/code") return json({ message: "Not Found", documentation_url: DOCS }, 404);
  if (req.method !== "GET" && req.method !== "HEAD") return json({ message: "Method Not Allowed" }, 405);
  const sp = url.searchParams;
  const q = sp.get("q") ?? "";
  const page = intParam(sp.get("page"), 1);
  const perPage = intParam(sp.get("per_page"), 30);
  if (page === null || perPage === null) return invalid("page and per_page must be positive integers");
  const per = Math.min(perPage, 100);
  if (!q.trim()) return invalid("Validation Failed", [{ resource: "Search", field: "q", code: "missing" }]);
  if ((page - 1) * per >= MAX_RESULTS)
    return invalid("Only the first 1000 search results are available");
  const parsed = parseQuery(q);
  if (!parsed.text.trim()) return invalid("Validation Failed", [{ resource: "Search", field: "q", code: "missing", message: "a search term is required besides qualifiers" }]);

  // Which repositories: those named by repo: (each must be readable, as GitHub), else a page of
  // the readable ones; org:/user: narrow to an owner (today, only `acceptance` owns any).
  let repos: string[];
  let more = false;
  if (parsed.owners && parsed.owners.some((o) => o !== OWNER))
    return invalid("Validation Failed", [{ message: "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.", resource: "Search", field: "q", code: "invalid" }]);
  if (parsed.repos) {
    const names = [...new Set(parsed.repos)];
    if (names.length > MAX_REPO_QUALIFIERS) return invalid(`at most ${MAX_REPO_QUALIFIERS} repo: qualifiers`);
    const a = await canRepos(env, req, names, "contents:read");
    if (a.anonymous) return json({ message: "Requires authentication", documentation_url: DOCS }, 401);
    if (!a.ok)
      return invalid("Validation Failed", [{ message: "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.", resource: "Search", field: "q", code: "invalid" }]);
    repos = names;
  } else {
    const r = await readableNames(env, req, MAX_REPOS + 1, "contents:read");
    if (r.anonymous) return json({ message: "Requires authentication", documentation_url: DOCS }, 401);
    repos = r.names;
    more = repos.length > MAX_REPOS;
    repos = repos.slice(0, MAX_REPOS);
  }

  const idx = repos.length ? ((await searchStub(env).codeIndex(repos)) as { manifests: Manifest[]; empty: string[] }) : { manifests: [], empty: [] };
  const all = idx.manifests;
  // The engine knows a repository by its storage key (`r<id>`), the middle of its segment keys.
  const engineKey = (m: Manifest) => /^search\/([^/]+)\//.exec(m.segments[0]?.key ?? "")?.[1] ?? null;
  const manifests = all.filter((m) => engineKey(m) !== null);
  const handleOf = new Map(manifests.map((m) => [engineKey(m)!, m.repo]));
  // Readable repositories with code but no index yet (named in the answer, our addition).
  const known = new Set([...all.map((m) => m.repo), ...idx.empty]);
  const unindexed = repos.filter((r) => !known.has(r));
  let result: EngineQueryResult = { total_count: 0, incomplete_results: false, items: [] };
  {
    // Always asked, even with nothing indexed, so an unreadable query is a 422 either way.
    const at = manifests.length ? engineKey(manifests[0])! : "r0";
    const res = await engineFetch(env, `${env.ENGINE_URL}/repos/${encodeURIComponent(at)}/search/query`, {
      method: "POST",
      headers: { "x-githost-secret": env.INTERNAL_SECRET ?? "", "content-type": "application/json" },
      body: JSON.stringify({
        repos: manifests.map((m) => ({ repo: engineKey(m), commit: m.indexed, segments: m.segments.map((s) => s.key) })),
        q: parsed.text,
        page,
        per_page: per,
      }),
    });
    if (res.status === 400 || res.status === 422) {
      const e = (await res.json().catch(() => ({}))) as { error?: string };
      return invalid(e.error ?? "invalid query", [{ resource: "Search", field: "q", code: "invalid", message: e.error }]);
    }
    if (!res.ok) return json({ message: `search engine unavailable (${res.status})` }, 503);
    result = (await res.json()) as EngineQueryResult;
    result.items = result.items.map((it) => ({ ...it, repo: handleOf.get(it.repo) ?? it.repo }));
  }
  const commits = new Map(manifests.map((m) => [m.repo, m.indexed]));
  const origin = publicOrigin(env, url);
  const textMatch = (req.headers.get("accept") ?? "").includes(TEXT_MATCH);
  const body = {
    total_count: result.total_count,
    // Also incomplete when some readable repositories weren't searched (past MAX_REPOS), or
    // when a named repository has no index yet.
    incomplete_results: result.incomplete_results || more || unindexed.length > 0,
    ...(unindexed.length ? { unindexed: unindexed.map((r) => `${OWNER}/${r}`) } : {}),
    items: result.items.map((it) => {
      const api = `${origin}/api/v3/repos/${OWNER}/${encodeURIComponent(it.repo)}`;
      const ref = commits.get(it.repo) ?? "";
      const contents = `${api}/contents/${it.path.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`;
      return {
        name: it.path.split("/").at(-1),
        path: it.path,
        sha: it.sha,
        url: contents,
        git_url: `${api}/git/blobs/${it.sha}`,
        html_url: `${origin}/r/${encodeURIComponent(it.repo)}/blob?${new URLSearchParams({ ref, path: it.path })}`,
        repository: {
          name: it.repo,
          full_name: `${OWNER}/${it.repo}`,
          private: true,
          owner: { login: OWNER, type: "Organization" },
          html_url: `${origin}/r/${encodeURIComponent(it.repo)}`,
          url: api,
          fork: false,
        },
        score: it.score,
        language: it.language,
        ...(textMatch
          ? {
              text_matches: it.matches.map((m) => ({
                object_url: contents,
                object_type: "FileContent",
                property: "content",
                fragment: m.text,
                line: m.line,
                matches: m.ranges.map(([s, e]) => ({ text: m.text.slice(s, e), indices: [s, e] })),
              })),
            }
          : {}),
      };
    }),
  };
  const res = json(body);
  if (textMatch) res.headers.set("x-github-media-type", "github.v3; param=text-match; format=json");
  const link = links(new URL(url.pathname + url.search, origin), page, per, Math.min(result.total_count, MAX_RESULTS));
  if (link) res.headers.set("link", link);
  return req.method === "HEAD" ? new Response(null, res) : res;
}

/** GitHub's pagination Link header: next, last, first, prev. */
export function links(url: URL, page: number, per: number, total: number): string | null {
  const last = Math.max(1, Math.ceil(total / per));
  const at = (n: number) => {
    const u = new URL(url);
    u.searchParams.set("page", String(n));
    u.searchParams.set("per_page", String(per));
    return `<${u.href}>`;
  };
  const out: string[] = [];
  if (page > 1) out.push(`${at(page - 1)}; rel="prev"`);
  if (page < last) out.push(`${at(page + 1)}; rel="next"`, `${at(last)}; rel="last"`);
  if (page > 1) out.push(`${at(1)}; rel="first"`);
  return out.length ? out.join(", ") : null;
}

/**
 * `GET /api/v3/search/index/<repo>` (our addition): what the code index holds for a repository
 * the caller reads, so an agent can tell whether its push is searchable yet. Subrequests:
 * Registry 2 + Search DO 1.
 */
async function indexStatus(req: Request, env: SearchEnv, repo: string): Promise<Response> {
  const name = repo.startsWith(`${OWNER}/`) ? repo.slice(OWNER.length + 1) : repo;
  const a = await canRepos(env, req, [name], "contents:read");
  if (a.anonymous) return json({ message: "Requires authentication" }, 401);
  if (!a.ok) return json({ message: "Not Found" }, 404);
  const m = (await searchStub(env).manifest(name)) as Manifest | null;
  return json({
    repository: `${OWNER}/${name}`,
    indexed: m?.indexed ?? null,
    updated_at: m ? new Date(m.updatedAt).toISOString() : null,
    segments: m?.segments.length ?? 0,
    documents: m?.segments.reduce((n, s) => n + s.docs, 0) ?? 0,
    bytes: m?.segments.reduce((n, s) => n + s.bytes, 0) ?? 0,
    stats: m?.stats ?? null,
  });
}
