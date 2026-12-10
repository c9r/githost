// GET /api/v3/search/repositories and /api/v3/search/commits (GitHub's shapes), and the
// administrators' POST /api/v3/search/reindex. Subrequests, fixed: Registry 1 (who is calling)
// + Registry 1 (readable repositories; administrators skip it) or up to MAX_REPO_QUALIFIERS
// access checks for `repo:` + Search DO 1.
import { json, publicOrigin } from "../env";
import { invalid, intParam, links, MAX_REPO_QUALIFIERS } from "./api";
import type { Action } from "../auth/actions";
import { user } from "../issues/http";
import type { IssueRow } from "./issues";
import type { CommitRow, Search as MetaSearch, RepoRow } from "./meta";
import { COMMIT_FIELDS, ISSUE_FIELDS, parseMeta, REPO_FIELDS } from "./metaquery";
import { OWNER } from "./query";
import { type SearchEnv, canReposEach, caller, readableNames, searchStub } from "./seam";

/** Readable repositories one request filters to; past that, `incomplete_results`. */
export const MAX_READABLE = 500;
/** Repositories one reindex call enqueues: two messages each (code, issues) in one sendBatch of ≤100. */
export const REINDEX_PAGE = 50;
const MAX_RESULTS = 1000;
const CANNOT = "The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.";

const iso = (ms: number | null) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export async function metaApi(req: Request, env: SearchEnv, url: URL, kind: "repositories" | "commits" | "issues" | "reindex"): Promise<Response> {
  if (kind === "reindex") {
    const p = await caller(req, env);
    if (!p) return json({ message: "Requires authentication" }, 401);
    if (req.method !== "POST") return json({ message: "Method Not Allowed" }, 405);
    if (!p.admin) return json({ message: "Must be an administrator" }, 403);
    const { names } = await readableNames(env, req, REINDEX_PAGE, "metadata:read", url.searchParams.get("after") ?? "");
    if (names.length && env.SEARCH_INDEX) await env.SEARCH_INDEX.sendBatch(names.flatMap((repo) => [{ body: { repo } }, { body: { repo, kind: "issues" as const, full: true } }]));
    return json({ queued: names, next: names.length === REINDEX_PAGE ? names.at(-1) : null }, 202);
  }
  if (req.method !== "GET" && req.method !== "HEAD") return json({ message: "Method Not Allowed" }, 405);

  const sp = url.searchParams;
  const q = sp.get("q") ?? "";
  const page = intParam(sp.get("page"), 1);
  const perPage = intParam(sp.get("per_page"), 30);
  if (page === null || perPage === null) return invalid("page and per_page must be positive integers");
  const per = Math.min(perPage, 100);
  if (!q.trim()) return invalid("Validation Failed", [{ resource: "Search", field: "q", code: "missing" }]);
  if ((page - 1) * per >= MAX_RESULTS) return invalid("Only the first 1000 search results are available");
  const order = sp.get("order") === "asc" ? "asc" : "desc";
  const sort = sp.get("sort");
  const fields = kind === "repositories" ? REPO_FIELDS : kind === "commits" ? COMMIT_FIELDS : ISSUE_FIELDS;
  const inCols = kind === "repositories" ? ["name", "description"] : kind === "issues" ? ["title", "body", "comments"] : [];
  const parsed = parseMeta(q, fields, inCols);
  if (kind !== "commits" && parsed.merge !== null) parsed.invalid.push("merge:");
  if (parsed.invalid.length) return invalid("Validation Failed", parsed.invalid.map((t) => ({ resource: "Search", field: "q", code: "invalid", message: `can't read ${t}` })));
  if (kind === "commits" && !parsed.match && !Object.keys(parsed.eq).length && !Object.keys(parsed.ranges).length && parsed.merge === null && !parsed.repos)
    return invalid("Validation Failed", [{ resource: "Search", field: "q", code: "missing", message: "a search term or qualifier is required" }]);
  if (parsed.owners?.some((o) => o !== OWNER)) return invalid("Validation Failed", [{ message: CANNOT, resource: "Search", field: "q", code: "invalid" }]);

  // Repository results need metadata:read; commits need contents:read (MODEL.md §2). Every
  // result's repository is one can() allowed: named ones through authorize(), the rest through
  // the readable set.
  // Issues need issues:read and pull requests pulls:read, each per repository; is:issue or
  // is:pr narrows it to one.
  const wantIssues = !parsed.is.includes("pr");
  const wantPulls = !parsed.is.includes("issue");
  const actions: Action[] =
    kind === "repositories" ? ["metadata:read"]
    : kind === "commits" ? ["contents:read"]
    : [...(wantIssues ? ["issues:read" as const] : []), ...(wantPulls ? ["pulls:read" as const] : [])];
  const sets = new Map<Action, string[]>();
  let more = false;
  if (parsed.repos) {
    const names = [...new Set(parsed.repos)];
    if (names.length > MAX_REPO_QUALIFIERS) return invalid(`at most ${MAX_REPO_QUALIFIERS} repo: qualifiers`);
    const a = await canReposEach(env, req, names, actions.length ? actions : ["issues:read"]);
    if (a.anonymous) return json({ message: "Requires authentication" }, 401);
    if (!a.ok) return invalid("Validation Failed", [{ message: CANNOT, resource: "Search", field: "q", code: "invalid" }]);
    for (const [act, ok] of a.allowed) sets.set(act, ok);
  } else {
    const rs = await Promise.all(actions.map((act) => readableNames(env, req, MAX_READABLE, act)));
    if (!rs.length || rs.some((r) => r.anonymous)) {
      if (!rs.length) return json({ total_count: 0, incomplete_results: false, items: [] });
      return json({ message: "Requires authentication" }, 401);
    }
    rs.forEach((r, i) => sets.set(actions[i], r.names));
    more = rs.some((r) => r.names.length === MAX_READABLE);
  }
  const readable = kind === "issues" ? (sets.get("issues:read") ?? []) : sets.get(actions[0])!;
  const s: MetaSearch = {
    readable,
    ...(kind === "issues" ? { readablePulls: sets.get("pulls:read") ?? [] } : {}),
    q: { ...parsed, repos: null }, sort, order, offset: (page - 1) * per, limit: per,
  };
  const search = searchStub(env);
  const origin = publicOrigin(env, url);
  const repoObj = (name: string) => ({
    name,
    full_name: `${OWNER}/${name}`,
    private: true,
    visibility: "private",
    owner: { login: OWNER, type: "Organization" },
    html_url: `${origin}/r/${encodeURIComponent(name)}`,
    url: `${origin}/api/v3/repos/${OWNER}/${encodeURIComponent(name)}`,
    fork: false,
  });
  let total: number;
  let items: unknown[];
  if (kind === "repositories") {
    const r = (await search.searchRepos(s)) as { total: number; rows: (RepoRow & { score: number })[] };
    total = r.total;
    items = r.rows.map((x) => ({
      ...repoObj(x.name),
      description: x.description,
      default_branch: x.default_branch,
      created_at: iso(x.created_at),
      updated_at: iso(x.pushed_at ?? x.created_at),
      pushed_at: iso(x.pushed_at),
      score: x.score,
    }));
  } else if (kind === "issues") {
    const r = (await search.searchIssues(s)) as { total: number; rows: (IssueRow & { score: number })[] };
    total = r.total;
    items = r.rows.map((x) => issueItem(origin, x, repoObj(x.repo)));
  } else {
    const r = (await search.searchCommits(s)) as { total: number; rows: (CommitRow & { score: number })[] };
    total = r.total;
    items = r.rows.map((x) => {
      const api = `${origin}/api/v3/repos/${OWNER}/${encodeURIComponent(x.repo)}`;
      const html = `${origin}/r/${encodeURIComponent(x.repo)}/commit`;
      return {
        url: `${api}/commits/${x.sha}`,
        sha: x.sha,
        html_url: `${html}/${x.sha}`,
        commit: {
          url: `${api}/git/commits/${x.sha}`,
          author: { name: x.author_name, email: x.author_email, date: iso(x.author_date) },
          committer: { name: x.committer_name, email: x.committer_email, date: iso(x.committer_date) },
          message: x.message,
          comment_count: 0,
        },
        author: null,
        committer: null,
        parents: x.parents.map((sha) => ({ sha, url: `${api}/commits/${sha}`, html_url: `${html}/${sha}` })),
        repository: repoObj(x.repo),
        score: x.score,
      };
    });
  }
  const res = json({ total_count: total, incomplete_results: more, items });
  const link = links(new URL(url.pathname + url.search, origin), page, per, Math.min(total, MAX_RESULTS));
  if (link) res.headers.set("link", link);
  return req.method === "HEAD" ? new Response(null, res) : res;
}

/** A GitHub issue search item (the issue object, with `pull_request` for pull requests, and `score`). */
function issueItem(origin: string, x: IssueRow & { score: number }, repository: Record<string, unknown>) {
  const api = `${origin}/api/v3/repos/${OWNER}/${encodeURIComponent(x.repo)}`;
  const html = `${origin}/r/${encodeURIComponent(x.repo)}`;
  const url = `${api}/issues/${x.number}`;
  const ctx = { origin };
  const assignees = x.assignees.map((a) => user(ctx, a, null));
  return {
    url,
    repository_url: api,
    labels_url: `${url}/labels{/name}`,
    comments_url: `${url}/comments`,
    events_url: `${url}/events`,
    html_url: `${html}/${x.pull ? "pull" : "issues"}/${x.number}`,
    id: x.number,
    number: x.number,
    title: x.title,
    user: user(ctx, x.author, null),
    labels: x.labels.map((l) => ({ name: l.name, color: l.color, url: `${api}/labels/${encodeURIComponent(l.name)}`, default: false })),
    state: x.state,
    state_reason: x.state_reason,
    locked: false,
    assignee: assignees[0] ?? null,
    assignees,
    comments: x.comments,
    created_at: iso(x.created_at),
    updated_at: iso(x.updated_at),
    closed_at: iso(x.closed_at),
    body: x.body || null,
    ...(x.pull
      ? {
          draft: x.draft === 1,
          pull_request: {
            url: `${api}/pulls/${x.number}`,
            html_url: `${html}/pull/${x.number}`,
            diff_url: `${html}/pull/${x.number}.diff`,
            patch_url: `${html}/pull/${x.number}.patch`,
            merged_at: iso(x.merged_at),
          },
        }
      : {}),
    repository,
    score: x.score,
  };
}
