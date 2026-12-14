// GET /api/v3/search/repositories, /commits and /issues (GitHub's shapes), and the
// administrators' POST /api/v3/search/reindex. Commits and issues are per repository, for the
// repositories `repo:` names (src/search/scoped.ts): Account DO 1 (verify) + ≤5 Repo DO (access
// and the query, one call each) + for commits engine 1 (display data from git) = ≤7.
// Repositories: Account DO 1 + the caller's Tenant 1 (readable repositories) + DB_ACCOUNTS 1 (repos_fts,
// src/search/repos.ts) = 3; with repo: the readable check is authorizeAll's instead of the Tenant's.
import type { Authenticated } from "../auth/authorize";
import { engineFetch } from "../budget";
import { json, publicOrigin } from "../env";
import { invalid, intParam, links } from "./api";
import { queryParam } from "../api/param";
import { authorUser, user } from "../issues/http";
import type { EngineCommit } from "./meta";
import { searchRepos } from "./repos";
import {
  COMMIT_FIELDS,
  ISSUE_FIELDS,
  type MetaQuery,
  parseMeta,
  REPO_FIELDS,
} from "./metaquery";
import { apiUrl, handleOf, htmlUrl, repoObject } from "./names";
import type { IssueRow, Page, RepoSearchReq } from "./repo";
import {
  askRepos,
  CANNOT,
  MAX_REPO_QUALIFIERS,
  mergePage,
  missingScope,
  withMe,
} from "./scoped";
import {
  type SearchEnv,
  canReposEach,
  caller,
  readableNames,
  searchHome,
} from "./seam";
import { readableEach } from "../auth/readable";
import { lookupAccounts } from "../registry-client";
import { inboxStub } from "../events/notify";

/** Readable repositories one request filters to; past that, `incomplete_results`. */
export const MAX_READABLE = 500;
/** Repositories one reindex call enqueues: one message each (code, then commits) in one sendBatch of ≤100. */
export const REINDEX_PAGE = 50;
const MAX_RESULTS = 1000;

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

export async function metaApi(
  req: Request,
  env: SearchEnv,
  url: URL,
  kind: "repositories" | "commits" | "issues" | "reindex",
): Promise<Response> {
  if (kind === "reindex") {
    const p = await caller(req, env);
    if (p === null) return json({ message: "Requires authentication" }, 401);
    if (req.method !== "POST")
      return json({ message: "Method Not Allowed" }, 405);
    if (!p.admin) return json({ message: "Must be an administrator" }, 403);
    const { names } = await readableNames(
      env,
      req,
      REINDEX_PAGE,
      "metadata:read",
      url.searchParams.get("after") ?? "",
    );
    if (names.length > 0 && env.SEARCH_INDEX !== undefined)
      await env.SEARCH_INDEX.sendBatch(
        names.map((repo) => ({ body: { repo } })),
      );
    return json(
      {
        queued: names,
        next: names.length === REINDEX_PAGE ? names.at(-1) : null,
      },
      202,
    );
  }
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
  const order = sp.get("order") === "asc" ? "asc" : "desc";
  const sort = queryParam(sp, "sort");
  const fields =
    kind === "repositories"
      ? REPO_FIELDS
      : kind === "commits"
        ? COMMIT_FIELDS
        : ISSUE_FIELDS;
  const inCols =
    kind === "repositories"
      ? ["name", "description"]
      : kind === "issues"
        ? ["title", "body", "comments"]
        : [];
  const parsed = parseMeta(q, fields, inCols);
  if (kind !== "commits" && parsed.merge !== undefined)
    parsed.invalid.push("merge:");
  if (parsed.invalid.length > 0)
    return invalid(
      "Validation Failed",
      parsed.invalid.map((t) => ({
        resource: "Search",
        field: "q",
        code: "invalid",
        message: `can't read ${t}`,
      })),
    );

  const origin = publicOrigin(env, url);
  const offset = (page - 1) * per;
  if (kind === "repositories")
    return repositories(req, env, url, parsed, {
      sort,
      order,
      offset,
      per,
      page,
    });

  // Commits and issues: per repository, for the repositories repo: names (src/search/scoped.ts);
  // issues without repo: but about the caller or its agents, from the caller's Inbox DO.
  if (parsed.repos === undefined)
    return kind === "issues" && parsed.people.length > 0
      ? involvement(req, env, url, parsed, { sort, order, offset, per, page })
      : missingScope(kind);
  const one = new Set(parsed.repos).size === 1;
  // One repository pages itself; several each return their first offset + per, merged here.
  const p: Page = one
    ? { offset, limit: per, sort, order }
    : { offset: 0, limit: offset + per, sort, order };
  const mq: MetaQuery = { ...parsed, repos: undefined };
  const asked = await askRepos(
    env,
    req,
    parsed.repos,
    (auth): RepoSearchReq | undefined => {
      const mine = withMe(mq, auth);
      if (mine === undefined) return undefined;
      return kind === "issues"
        ? {
            kind: "issues",
            q: mine,
            page: p,
            issues: !parsed.is.includes("pr"),
            pulls: !parsed.is.includes("issue"),
          }
        : { kind: "commits", q: mine, page: p };
    },
  );
  if (asked instanceof Response) return asked;
  const rs = asked.results;
  const total = rs.reduce((n, r) => n + (r.total ?? 0), 0);
  const incomplete = rs.some((r) => r.incomplete);
  const dir = order === "asc" ? 1 : -1;
  let items: unknown[];
  if (kind === "issues") {
    const col =
      sort === "created"
        ? "created_at"
        : sort === "updated"
          ? "updated_at"
          : sort === "comments"
            ? "comments"
            : undefined;
    const lists = rs.map((r) =>
      (r.issues ?? []).map((x) => ({ ...x, repo: handleOf(r.repo) })),
    );
    // One repository paged itself; none answered: no rows.
    const rows = one
      ? (lists[0] ?? [])
      : mergePage(
          lists,
          (a, b) =>
            col !== undefined
              ? dir * (a[col] - b[col])
              : b.score - a.score !== 0
                ? b.score - a.score
                : b.updated_at - a.updated_at,
          offset,
          per,
        );
    items = rows.map((x) => issueItem(origin, x, repoObject(origin, x.repo)));
  } else {
    const col =
      sort === "author-date"
        ? "author_date"
        : sort === "committer-date"
          ? "committer_date"
          : undefined;
    const lists = rs.map((r) =>
      (r.commits ?? []).map((x) => ({
        ...x,
        repo: handleOf(r.repo),
        key: r.key ?? "",
        packs: r.packs ?? [],
      })),
    );
    const rows = one
      ? (lists[0] ?? [])
      : mergePage(
          lists,
          (a, b) =>
            col !== undefined
              ? dir * (a[col] - b[col])
              : b.score - a.score !== 0
                ? b.score - a.score
                : b.committer_date - a.committer_date,
          offset,
          per,
        );
    const shown = await commitDetails(env, rows);
    if (shown instanceof Response) return shown;
    items = rows.flatMap((x) => {
      const c = shown.get(`${x.key}:${x.oid}`);
      if (c === undefined) return [];
      const api = apiUrl(origin, x.repo);
      const html = `${htmlUrl(origin, x.repo)}/commit`;
      return [
        {
          url: `${api}/commits/${x.oid}`,
          sha: x.oid,
          html_url: `${html}/${x.oid}`,
          commit: {
            url: `${api}/git/commits/${x.oid}`,
            author: {
              name: c.author.name,
              email: c.author.email,
              date: iso(c.author.at),
            },
            committer: {
              name: c.committer.name,
              email: c.committer.email,
              date: iso(c.committer.at),
            },
            message: c.message,
            comment_count: 0,
          },
          author: null,
          committer: null,
          parents: c.parents.map((sha) => ({
            sha,
            url: `${api}/commits/${sha}`,
            html_url: `${html}/${sha}`,
          })),
          repository: repoObject(origin, x.repo),
          score: x.score,
        },
      ];
    });
  }
  return page_(req, url, origin, page, per, total, incomplete, items);
}

/** The response, with GitHub's Link header; HEAD without the body. */
function page_(
  req: Request,
  url: URL,
  origin: string,
  page: number,
  per: number,
  total: number,
  incomplete: boolean,
  items: unknown[],
): Response {
  const res = json({
    total_count: total,
    incomplete_results: incomplete,
    items,
  });
  const link = links(
    new URL(url.pathname + url.search, origin),
    page,
    per,
    Math.min(total, MAX_RESULTS),
  );
  if (link !== null) res.headers.set("link", link);
  return req.method === "HEAD" ? new Response(null, res) : res;
}

/**
 * Commit search's display data, read from git: one engine call for the page's commits across
 * every repository (`POST …/search/commits`), keyed `<storage key>:<oid>`.
 */
async function commitDetails(
  env: SearchEnv,
  rows: { oid: string; key: string; packs: string[] }[],
): Promise<Map<string, EngineCommit> | Response> {
  const out = new Map<string, EngineCommit>();
  const [first] = rows;
  if (first === undefined) return out;
  const byKey = new Map<
    string,
    { repo: string; packs: string[]; oids: string[] }
  >();
  for (const r of rows) {
    const g = byKey.get(r.key) ?? { repo: r.key, packs: r.packs, oids: [] };
    g.oids.push(r.oid);
    byKey.set(r.key, g);
  }
  const res = await engineFetch(
    env,
    `${env.ENGINE_URL}/repos/${encodeURIComponent(first.key)}/search/commits`,
    {
      method: "POST",
      headers: {
        "x-githost-secret": env.INTERNAL_SECRET ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify({ repos: [...byKey.values()] }),
    },
  );
  if (!res.ok)
    return json({ message: `search engine unavailable (${res.status})` }, 503);
  const v = await res.json<{
    repos: Record<string, (EngineCommit | null)[]>;
  }>();
  for (const g of byKey.values())
    (v.repos[g.repo] ?? []).forEach((c, i) => {
      if (c !== null) out.set(`${g.repo}:${g.oids[i]}`, c);
    });
  return out;
}

/**
 * GET /search/repositories: the caller's home Tenant (search_fts over the name and description of
 * every repository they hold a role on, own and fed): one call, an exact best match and total. A
 * site administrator searches the directory (DB_ACCOUNTS repos_fts), each query an index walk of
 * at most DIRECTORY_WALK rows and a count of at most 1,000 (search/repos.ts), with
 * incomplete_results where that left something out. With repo: (≤ 5, each
 * authorized), the named repositories the home doesn't hold (public ones read without a role)
 * come from the directory, merged in the order the query asked for, then by id (best match
 * across the two is approximate: their scores come from different indexes).
 */
async function repositories(
  req: Request,
  env: SearchEnv,
  url: URL,
  parsed: MetaQuery,
  o: {
    sort: string | undefined;
    order: "asc" | "desc";
    offset: number;
    per: number;
    page: number;
  },
): Promise<Response> {
  // The repositories repo: names, each authorized; "all" without repo:.
  let readable: string[] | "all" = "all";
  let who: Authenticated | undefined;
  if (parsed.repos !== undefined) {
    const names = [...new Set(parsed.repos)];
    if (names.length > MAX_REPO_QUALIFIERS)
      return invalid(`at most ${MAX_REPO_QUALIFIERS} repo: qualifiers`);
    const a = await canReposEach(env, req, names, ["metadata:read"]);
    if (a.anonymous) return json({ message: "Requires authentication" }, 401);
    if (!a.ok)
      return invalid("Validation Failed", [
        { message: CANNOT, resource: "Search", field: "q", code: "invalid" },
      ]);
    who = a.who;
    readable = names;
  }
  const base = {
    q: { ...parsed, repos: undefined },
    sort: o.sort,
    order: o.order,
  };
  const home = await searchHome(
    env,
    req,
    {
      ...base,
      readable,
      ...(readable !== "all"
        ? { offset: 0, limit: MAX_REPO_QUALIFIERS }
        : { offset: o.offset, limit: o.per }),
    },
    who,
  );
  if ("anonymous" in home)
    return json({ message: "Requires authentication" }, 401);
  type Rows = Awaited<ReturnType<typeof searchRepos>>["rows"];
  // The order the query asked for, as each side ordered its own rows, then the id: merged rows
  // from two sources keep it (best match across them is approximate: their scores come from
  // different indexes).
  const asc = o.order === "asc" ? 1 : -1;
  const recency = o.sort === "updated" || parsed.match === undefined;
  const key = (x: Rows[number]) =>
    asc * (recency ? (x.pushed_at ?? x.created_at) : x.score);
  const merged = (a: Rows, b: Rows) =>
    [...a, ...b].sort((x, y) =>
      key(x) !== key(y) ? key(x) - key(y) : (x.id ?? 0) - (y.id ?? 0),
    );
  let r: { total: number; rows: Rows; incomplete: boolean };
  if (readable === "all" && !("admin" in home))
    r = { ...home, incomplete: false };
  else if (readable === "all") {
    // A site administrator: the directory's public repositories and their home's private ones
    // (disjoint), each the first offset + per, merged.
    const dir = await searchRepos(env, {
      ...base,
      readable: "all",
      offset: 0,
      limit: o.offset + o.per,
    });
    r = {
      total: home.total + dir.total,
      rows: merged(home.rows, dir.rows).slice(o.offset, o.offset + o.per),
      incomplete: dir.incomplete,
    };
  } else if ("admin" in home) {
    // A site administrator's named repositories, each from its own tenant.
    const all = merged(home.rows, []);
    r = {
      total: all.length,
      rows: all.slice(o.offset, o.offset + o.per),
      incomplete: false,
    };
  } else {
    const missing = readable.filter(
      (n) => !home.rows.some((x) => x.repo.toLowerCase() === n.toLowerCase()),
    );
    const dir =
      missing.length > 0
        ? await searchRepos(env, {
            ...base,
            readable: missing,
            offset: 0,
            limit: MAX_REPO_QUALIFIERS,
          })
        : { total: 0, rows: [], incomplete: false };
    const seen = new Set(home.rows.map((x) => x.repo.toLowerCase()));
    const all = merged(
      home.rows,
      dir.rows.filter((x) => !seen.has(x.repo.toLowerCase())),
    );
    r = {
      total: all.length,
      rows: all.slice(o.offset, o.offset + o.per),
      incomplete: dir.incomplete,
    };
  }
  const more = r.incomplete;
  const origin = publicOrigin(env, url);
  const items = r.rows.map((x) => ({
    ...repoObject(origin, x.repo),
    description: x.description,
    default_branch: x.default_branch,
    created_at: iso(x.created_at),
    updated_at: iso(x.pushed_at ?? x.created_at),
    pushed_at: iso(x.pushed_at),
    score: x.score,
  }));
  return page_(req, url, origin, o.page, o.per, r.total, more, items);
}

/**
 * GET /search/issues without repo:, for the caller's own involvement (search/involve.ts): every
 * person qualifier must be @me, the caller, or an agent the caller owns. Verify + the readable
 * repositories (one Tenant DO call) + DB_ACCOUNTS 1 (only when a login other than the caller's
 * is named) + the caller's Inbox DO: ≤4. Repositories past MAX_READABLE: incomplete_results.
 */
async function involvement(
  req: Request,
  env: SearchEnv,
  url: URL,
  parsed: MetaQuery,
  o: {
    sort: string | undefined;
    order: "asc" | "desc";
    offset: number;
    per: number;
    page: number;
  },
): Promise<Response> {
  if (parsed.owners !== undefined) return missingScope("issues");
  const page = await readableEach(env, req, ["issues:read", "pulls:read"], {
    limit: MAX_READABLE,
  });
  const s = page.subject;
  if (s.type === "Anonymous")
    return json({ message: "Requires authentication" }, 401);
  const me = s.login.toLowerCase();
  const q: MetaQuery = {
    ...parsed,
    people: parsed.people.map((p) => ({
      ...p,
      login: p.login === "@me" ? me : p.login.toLowerCase(),
    })),
  };
  const others = [
    ...new Set(q.people.map((p) => p.login).filter((l) => l !== me)),
  ];
  if (others.length > 0) {
    const mine = new Set(
      (await lookupAccounts(env, others))
        .filter((a) => a.type === "Bot" && a.owner?.toLowerCase() === me)
        .map((a) => a.login.toLowerCase()),
    );
    if (others.some((l) => !mine.has(l))) return missingScope("issues");
  }
  const issues = (page.repos["issues:read"] ?? []).map((r) =>
    handleOf(r.full_name),
  );
  const pulls = (page.repos["pulls:read"] ?? []).map((r) =>
    handleOf(r.full_name),
  );
  const kinds = {
    issues: !parsed.is.includes("pr"),
    pulls: !parsed.is.includes("issue"),
  };
  // Issues from repositories whose issues the caller reads, pull requests from those whose pulls it reads.
  const ask = (k: "issues" | "pulls") =>
    inboxStub(env, me).searchInvolved(
      q,
      k === "issues" ? issues : pulls,
      { issues: k === "issues", pulls: k === "pulls" },
      { offset: 0, limit: o.offset + o.per, sort: o.sort, order: o.order },
    );
  const same =
    issues.length === pulls.length && issues.every((n, i) => n === pulls[i]);
  const parts = same
    ? [
        await inboxStub(env, me).searchInvolved(q, issues, kinds, {
          offset: o.offset,
          limit: o.per,
          sort: o.sort,
          order: o.order,
        }),
      ]
    : await Promise.all(
        [
          kinds.issues ? ask("issues") : null,
          kinds.pulls ? ask("pulls") : null,
        ].filter((x) => x !== null),
      );
  const total = parts.reduce((n, r) => n + r.total, 0);
  const col =
    o.sort === "created"
      ? "created_at"
      : o.sort === "comments"
        ? "comments"
        : "updated_at";
  const dir = o.order === "asc" ? 1 : -1;
  const [only] = parts;
  const rows =
    same && only !== undefined
      ? only.rows
      : mergePage(
          parts.map((r) => r.rows),
          (a, b) => dir * (a[col] - b[col]),
          o.offset,
          o.per,
        );
  const origin = publicOrigin(env, url);
  const items = rows.map((x) =>
    issueItem(origin, { ...x, body: "", score: 1 }, repoObject(origin, x.repo)),
  );
  return page_(
    req,
    url,
    origin,
    o.page,
    o.per,
    total,
    page.next !== null,
    items,
  );
}

/** A GitHub issue search item (the issue object, with `pull_request` for pull requests, and `score`). */
function issueItem(
  origin: string,
  x: IssueRow & { repo: string },
  repository: Record<string, unknown>,
) {
  const api = apiUrl(origin, x.repo);
  const html = htmlUrl(origin, x.repo);
  const url = `${api}/issues/${x.number}`;
  const ctx = { origin };
  const assignees = x.assignees.map((a) => user(ctx, a, null));
  return {
    url,
    repository_url: api,
    labels_url: `${url}/labels{/name}`,
    comments_url: `${url}/comments`,
    events_url: `${url}/events`,
    html_url: `${html}/${x.pull !== 0 ? "pull" : "issues"}/${x.number}`,
    id: x.number,
    number: x.number,
    title: x.title,
    user: authorUser(ctx, x.author, x.author_kind, {
      id: x.author_id,
      owner: x.author_owner,
      ownerType: x.author_owner_type,
    }),
    labels: x.labels.map((l) => ({
      name: l.name,
      color: l.color,
      url: `${api}/labels/${encodeURIComponent(l.name)}`,
      default: false,
    })),
    state: x.state,
    state_reason: x.state_reason,
    locked: false,
    assignee: assignees[0] ?? null,
    assignees,
    comments: x.comments,
    created_at: iso(x.created_at),
    updated_at: iso(x.updated_at),
    closed_at: iso(x.closed_at),
    // GitHub's empty body is null.
    body: x.body !== "" ? x.body : null,
    ...(x.pull !== 0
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
