import { engineFetch } from "./budget";
import { enqueueIndex } from "./search/seam";
import { importRoutes } from "./imports";
// The JSON API for people and agents: docs/API.md.
import { type Env, json, publicOrigin, registry, repoStub, sha256Hex, timingSafeEqual, validAgentName, validRepoName } from "./env";
import { matchesAny, normalizePattern, validPattern } from "./patterns";
import type { EventQuery, Kind, Principal, WriterSpec } from "./registry";
import type { Action } from "./auth/actions";
import { ACCEPTANCE_ORG, type Authorized, authorize, legacyRole } from "./auth/authorize";
import { type Actor, type MergeMethod, type ReviewRow, reviewRef } from "./repo";
import { type CollabCtx, dispatch } from "./issues/http";
import { issueRoutes } from "./issues/routes";
import { pullRoutes } from "./pulls/routes";

const ADMIN: Principal = { name: "admin", kind: "admin", admin: true };
const COOKIE = "githost_session";
const HEX40 = /^[0-9a-f]{40}$/;
/** Page cap for name-keyed lists (`/api/repos`, `/api/agents`). */
const PAGE = 500;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
const fail = (status: number, message: string, extra?: Record<string, unknown>): never => {
  throw new HttpError(status, message, extra);
};

export function newToken(prefix = "ghat_"): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return prefix + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** Who is calling, and whether by cookie (subject to CSRF checks). */
export async function authenticate(req: Request, env: Env): Promise<{ p: Principal; viaCookie: boolean; session: string | null } | null> {
  const h = req.headers.get("authorization") ?? "";
  const bearer = /^Bearer (.+)$/i.exec(h)?.[1];
  if (bearer) {
    if (env.ACCEPTANCE_TOKEN && timingSafeEqual(bearer, env.ACCEPTANCE_TOKEN)) return { p: ADMIN, viaCookie: false, session: null };
    const p = await registry(env).byToken(await sha256Hex(bearer));
    return p ? { p, viaCookie: false, session: bearer } : null;
  }
  const basic = /^Basic (.+)$/i.exec(h)?.[1];
  if (basic) {
    let d: string;
    try {
      d = atob(basic);
    } catch {
      return null;
    }
    const i = d.indexOf(":");
    if (i < 0) return null;
    const p = await registry(env).byNameAndToken(d.slice(0, i), await sha256Hex(d.slice(i + 1)));
    return p ? { p, viaCookie: false, session: null } : null;
  }
  const c = cookie(req, COOKIE);
  if (c) {
    const p = await registry(env).byToken(await sha256Hex(c));
    return p ? { p, viaCookie: true, session: c } : null;
  }
  return null;
}

async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const v = await req.json();
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  return fail(400, "body must be a JSON object");
}

const str = (v: unknown, field: string, max = 100_000): string =>
  typeof v === "string" && v.length <= max ? v : fail(400, `${field} must be a string`);
const optStr = (v: unknown, field: string, max = 100_000): string | null => (v === undefined || v === null ? null : str(v, field, max));
const intParam = (v: string | null, def: number, max: number): number => {
  const n = v === null ? def : Number(v);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fail(400, "bad integer parameter");
};
const patterns = (v: unknown, field: string): string[] =>
  Array.isArray(v) && v.every(validPattern) ? (v as string[]).map(normalizePattern) : fail(400, `${field} must be a list of ref patterns`);

// ---- engine ----

async function engine(env: Env, repo: string, action: string, packs: string[], payload: Record<string, unknown>): Promise<Response> {
  return engineFetch(env, `${env.ENGINE_URL}/repos/${repo}/${action}`, {
    method: "POST",
    headers: { "x-githost-secret": env.INTERNAL_SECRET ?? "", "content-type": "application/json" },
    body: JSON.stringify({ ...payload, packs }),
  });
}

async function engineJson<T>(env: Env, repo: string, action: string, packs: string[], payload: Record<string, unknown>): Promise<T> {
  const res = await engine(env, repo, action, packs, payload);
  const v = (await res.json()) as T & { error?: string };
  if (res.status === 404) fail(404, v.error ?? "not found");
  if (!res.ok) fail(502, `engine: ${v.error ?? res.status}`);
  return v;
}

// ---- repository context ----

interface Ctx {
  env: Env;
  p: Principal;
  repo: string;
  auth: Authorized;
  stub: ReturnType<typeof repoStub>;
  state?: Awaited<ReturnType<ReturnType<typeof repoStub>["state"]>>;
}

async function repoCtx(env: Env, req: Request, p: Principal, repo: string): Promise<Ctx> {
  if (!validRepoName(repo)) fail(404, "repository not found");
  const auth = await authorize(env, req, ACCEPTANCE_ORG, repo);
  if (!auth.can("metadata:read").ok) fail(404, "repository not found");
  return { env, p, repo, auth, stub: repoStub(env, repo) };
}

async function state(c: Ctx) {
  c.state ??= await c.stub.state();
  return c.state;
}

/** A ref name, short branch/tag name, or commit id → commit id. */
async function resolve(c: Ctx, ref: string | null): Promise<{ ref: string; oid: string }> {
  const s = await state(c);
  if (!ref) {
    if (!s.head) fail(404, "repository is empty");
    ref = s.head!;
  }
  for (const name of [ref, `refs/heads/${ref}`, `refs/tags/${ref}`]) {
    const r = s.refs.find((x) => x.name === name);
    if (r) return { ref: name, oid: r.peeled ?? r.oid };
  }
  if (HEX40.test(ref)) return { ref, oid: ref };
  return fail(404, `unknown ref ${ref}`);
}

const actor = (c: Ctx): Actor => ({ repo: c.repo, name: c.p.name, kind: c.p.kind });
const canWrite = (c: Ctx) => c.auth.can("contents:write").ok;
/** Refuse with can()'s reason and hint. */
const need = (c: Ctx, action: Action, ref?: string): void => {
  const d = c.auth.can(action, ref);
  if (!d.ok) fail(d.status === 401 ? 401 : d.status, d.reason, d.hint ? { hint: d.hint } : {});
};

/** Verdicts and merges: admins, or writers whose scope covers the target; never the author. */
function canJudge(c: Ctx, r: ReviewRow): boolean {
  if (r.author === c.p.name) return false;
  return c.auth.can("pulls:review", r.target).ok;
}

interface Commit {
  oid: string;
  parents: string[];
  author: unknown;
  committer: unknown;
  message: string;
}

async function withPushedBy(c: Ctx, commits: Commit[]) {
  const by = await c.stub.pushedBy(commits.map((x) => x.oid));
  return commits.map(({ ...x }) => {
    delete (x as Partial<Commit> & { tree?: string }).tree;
    return { ...x, pushedBy: by[x.oid] ?? null };
  });
}

function reviewOut(r: ReviewRow, extra: Record<string, unknown> = {}) {
  return { ...r, source: reviewRef(r.id), mergeable: "unknown", conflicts: null, ...extra };
}

async function mergeability(c: Ctx, r: ReviewRow): Promise<{ mergeable: string; conflicts: string[] | null }> {
  if (r.state === "merged") return { mergeable: "unknown", conflicts: null };
  const s = await state(c);
  const tip = s.refs.find((x) => x.name === r.target)?.oid;
  if (!tip) return { mergeable: "fast-forward", conflicts: null };
  try {
    const m = await engineJson<{ method: string; conflicts: string[] }>(c.env, c.repo, "merge", s.packs, {
      ours: tip,
      theirs: r.head,
      dryRun: true,
    });
    if (m.method === "conflict") return { mergeable: "conflict", conflicts: m.conflicts };
    return { mergeable: m.method === "merge" ? "clean" : "fast-forward", conflicts: null };
  } catch {
    return { mergeable: "unknown", conflicts: null };
  }
}

async function commitSubject(c: Ctx, oid: string): Promise<string | null> {
  try {
    const [commit] = await engineJson<(Commit | null)[]>(c.env, c.repo, "commits", (await state(c)).packs, { oids: [oid] });
    return commit?.message.split("\n")[0].slice(0, 200) || null;
  } catch {
    return null;
  }
}

/** Open or update a review; shared by `POST …/reviews` and pushes to `refs/for/*`. */
export async function propose(
  env: Env,
  repo: string,
  who: { name: string; kind: Kind },
  r: { target: string; topic: string; head: string; title: string | null; description: string | null; reason: "push" | "api" },
) {
  const c = { env, repo, stub: repoStub(env, repo) } as Ctx;
  const title = r.title ?? (await commitSubject(c, r.head)) ?? `Review for ${r.target.replace(/^refs\/heads\//, "")}`;
  return c.stub.propose({ repo, ...who }, { target: r.target, topic: r.topic, head: r.head, title, description: r.description, reason: r.reason });
}

/** A pack the engine made (a merge) and already stored in R2 under `key`. */
type EnginePack = { key: string; objects: number; bytes: number };

/** Record an engine-made pack like a pushed one. It may repeat objects (duplicates = 1). */
async function storeEnginePack(c: Ctx, pack: EnginePack, commits: string[]): Promise<void> {
  if (pack.objects) await c.stub.addPack(pack.key, pack.objects, pack.bytes, 1, c.p.name, undefined, commits);
}

/**
 * The context the issue and pull request handlers (issues/, pulls/) run in. Permissions are
 * platform's can() (auth/), through this request's authorize(): issues:*, pulls:*, and
 * pulls:review / pulls:merge on the base ref.
 */
function collabCtx(req: Request, c: Ctx, url: URL): Omit<CollabCtx, "params"> {
  let collab: Promise<{ login: string; kind: Principal["kind"] }[]> | null = null;
  const origin = publicOrigin(c.env, url);
  return {
    env: c.env,
    req,
    url,
    repo: c.repo,
    stub: c.stub,
    actor: actor(c),
    admin: c.p.admin,
    can: (action: Action, ref?: string) => c.auth.can(action, ref).ok,
    isProtected: (ref: string) => matchesAny(ref, c.auth.policy?.protected ?? []),
    collaborators: () =>
      (collab ??= registry(c.env)
        .repoInfo(c.repo)
        .then((i) => {
          const out = (i?.grants ?? []).map((g) => ({ login: g.name, kind: g.kind as Principal["kind"] }));
          if (!out.some((x) => x.login === c.p.name)) out.push({ login: c.p.name, kind: c.p.kind });
          return out;
        })),
    apiBase: `${origin}/api/repos/${encodeURIComponent(c.repo)}`,
    htmlBase: `${origin}/r/${encodeURIComponent(c.repo)}`,
    origin,
  };
}

const V3_COLLAB = /^\/api\/v3\/repos\/([^/]+)\/([^/]+)(\/(?:issues|pulls|labels|milestones|assignees)(?:\/.*)?)$/;

/**
 * Issues and pull requests at GitHub's paths, `/api/v3/repos/:owner/:name/{issues,pulls,labels,
 * milestones,assignees}…`, with GitHub's error bodies (`{message, documentation_url}`) and status
 * codes; null for any other path. The same handlers serve `/api/repos/:repo/…`, which stays as an
 * alias. Until platform's /api/v3 router is on main this mounts them the way ci/shim.ts does;
 * when it lands, `issueRoutes` and `pullRoutes` move onto it.
 */
export async function collabV3(req: Request, env: Env, url: URL): Promise<Response | null> {
  const m = V3_COLLAB.exec(url.pathname);
  if (!m) return null;
  const origin = publicOrigin(env, url);
  const gh = (status: number, message: string) => json({ message, documentation_url: `${origin}/docs/API.md` }, status);
  let owner: string, name: string;
  try {
    owner = decodeURIComponent(m[1]);
    name = decodeURIComponent(m[2]);
  } catch {
    return gh(404, "Not Found");
  }
  try {
    const a = await authenticate(req, env);
    if (!a) return gh(401, "Requires authentication");
    if (a.viaCookie && req.method !== "GET" && req.method !== "HEAD") {
      const o = req.headers.get("origin");
      if (!(req.headers.get("content-type") ?? "").startsWith("application/json") || (o && o !== url.origin)) return gh(403, "cross-site request refused");
    }
    // Repositories are `acceptance/<name>` until platform's owners land (as in ci/names.ts).
    if (owner.toLowerCase() !== ACCEPTANCE_ORG || !validRepoName(name)) return gh(404, "Not Found");
    const c = await repoCtx(env, req, a.p, name);
    const base = { ...collabCtx(req, c, url), apiBase: `${origin}/api/v3/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}` };
    const res = await dispatch(m[3].startsWith("/pulls") ? pullRoutes : issueRoutes, req.method, m[3], base);
    return res ?? gh(404, "Not Found");
  } catch (e) {
    if (e instanceof HttpError) return gh(e.status, e.status === 404 ? "Not Found" : e.message);
    console.error(e);
    return gh(500, "internal error");
  }
}

// ---- routes ----

async function repoRoutes(req: Request, env: Env, url: URL, p: Principal, repo: string, rest: string[]): Promise<Response> {
  const c = await repoCtx(env, req, p, repo);
  const q = url.searchParams;
  const m = req.method;
  const [a, b, d] = rest;

  if (!a && m === "GET") {
    const info = (await registry(env).repoInfo(repo))!;
    return json({
      name: repo,
      url: `${publicOrigin(env, url)}/${repo}.git`,
      role: legacyRole(c.auth.role()),
      permission: c.auth.role(),
      defaultBranch: (await state(c)).head,
      createdAt: info.createdAt,
      protected: info.protected,
      grants: info.grants,
    });
  }
  if (a === "grants" && b && (m === "PUT" || m === "DELETE")) {
    need(c, "members:admin");
    if (m === "DELETE") {
      await registry(env).deleteGrant(repo, b);
      return new Response(null, { status: 204 });
    }
    const v = await body(req);
    if (v.role !== "reader" && v.role !== "writer") fail(400, "role must be reader or writer");
    const refs = v.refs === undefined || v.refs === null ? null : patterns(v.refs, "refs");
    await registry(env).setGrant(repo, b, v.role as "reader" | "writer", refs);
    return json({ name: b, role: v.role, refs });
  }
  if (a === "protected" && !b && m === "PUT") {
    need(c, "settings:write");
    const pats = patterns((await body(req)).patterns, "patterns");
    await registry(env).setProtected(repo, pats);
    return json({ patterns: pats });
  }
  if (a === "imports") {
    if (!canWrite(c)) fail(403, "writers only");
    return importRoutes(req, env, { repo, auth: c.auth, stub: c.stub }, rest.slice(1));
  }
  if (a === "refs" && !b && m === "GET") {
    const s = await state(c);
    // refs/pull/<n>/head is advertised to git but derived from the pull requests: not listed here.
    return json(s.refs.filter((r) => !r.name.startsWith("refs/pull/")).map((r) => ({ ...r, protected: matchesAny(r.name, c.auth.policy!.protected) })));
  }
  if (a === "log" && !b && m === "GET") {
    const before = q.get("before");
    return json(await c.stub.history(intParam(q.get("limit"), 50, 1000), before ? intParam(before, 0, Number.MAX_SAFE_INTEGER) : null));
  }
  if (a === "commits" && m === "GET") {
    const s = await state(c);
    if (b) {
      if (!HEX40.test(b)) fail(404, "unknown commit");
      const [commit] = await engineJson<(Commit | null)[]>(env, repo, "commits", s.packs, { oids: [b] });
      if (!commit) fail(404, "unknown commit");
      const diff = await engineJson<{ files: unknown[] }>(env, repo, "diff", s.packs, { head: b });
      return json({ ...(await withPushedBy(c, [commit!]))[0], files: diff.files });
    }
    if (!s.head && !q.get("ref")) return json([]);
    const { oid } = await resolve(c, q.get("ref"));
    const commits = await engineJson<Commit[]>(env, repo, "log", s.packs, {
      start: [oid],
      limit: intParam(q.get("limit"), 50, 500),
      after: q.get("after"),
    });
    return json(await withPushedBy(c, commits));
  }
  if (a === "compare" && !b && m === "GET") {
    const s = await state(c);
    const base = await resolve(c, q.get("base"));
    const head = await resolve(c, q.get("head") ?? fail(400, "head is required"));
    const diff = await engineJson<{ mergeBase: string | null; files: unknown[] }>(env, repo, "diff", s.packs, { base: base.oid, head: head.oid });
    return json({ base: base.oid, head: head.oid, ...diff });
  }
  if ((a === "tree" || a === "blob" || a === "raw") && !b && m === "GET") {
    const s = await state(c);
    const { ref, oid } = await resolve(c, q.get("ref"));
    const path = q.get("path") ?? "";
    if (a === "tree") {
      const t = await engineJson<Record<string, unknown>>(env, repo, "tree", s.packs, { commit: oid, path, recursive: q.get("recursive") === "1" });
      return json({ ref, ...t });
    }
    const res = await engine(env, repo, "blob", s.packs, { commit: oid, path });
    if (res.status === 404) fail(404, "file not found");
    if (!res.ok) fail(502, "engine error");
    const oidHdr = res.headers.get("x-githost-oid") ?? "";
    if (a === "raw")
      return new Response(res.body, { headers: { "content-type": "application/octet-stream", etag: `"${oidHdr}"` } });
    const data = new Uint8Array(await res.arrayBuffer());
    const binary = data.subarray(0, 8000).includes(0);
    let content: string | null = null;
    let encoding = "utf-8";
    if (data.length <= 1 << 20) {
      if (!binary) {
        try {
          content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data);
        } catch {
          // not UTF-8: fall back to base64
        }
      }
      if (content === null) {
        encoding = "base64";
        let s2 = "";
        for (let i = 0; i < data.length; i += 0x8000) s2 += String.fromCharCode(...data.subarray(i, i + 0x8000));
        content = btoa(s2);
      }
    }
    return json({ path: path.replace(/^\/+|\/+$/g, ""), oid: oidHdr, size: data.length, binary, content, encoding });
  }
  if (a === "events" && !b && m === "GET") return events(env, url, p, repo, null);
  if (a === "issues" || a === "labels" || a === "milestones" || a === "assignees" || a === "pulls") {
    const res = await dispatch(a === "pulls" ? pullRoutes : issueRoutes, m, `/${rest.join("/")}`, collabCtx(req, c, url));
    if (res) return res;
  }

  if (a === "reviews") {
    if (!b && m === "GET") {
      const st = q.get("state");
      const before = q.get("before");
      const rows = await c.stub.listReviews(
        st ? st.split(",") : null,
        intParam(q.get("limit"), 50, 500),
        before ? intParam(before, 0, Number.MAX_SAFE_INTEGER) : null,
      );
      return json(rows.map((r) => reviewOut(r)));
    }
    if (!b && m === "POST") {
      if (!canWrite(c)) fail(403, "writers only");
      const v = await body(req);
      const head = await resolve(c, str(v.head, "head", 1000));
      const target = normalizePattern(str(v.target, "target", 1000));
      const { review } = await propose(env, repo, c.auth.actor, {
        target,
        topic: optStr(v.topic, "topic", 200) ?? "",
        head: head.oid,
        title: optStr(v.title, "title", 1000),
        description: optStr(v.description, "description"),
        reason: "api",
      });
      return json(reviewOut(review), 201);
    }
    const id = Number(b);
    if (!Number.isInteger(id) || id <= 0) fail(404, "review not found");
    if (!d && m === "GET") {
      const r = await c.stub.getReview(id);
      if (!r) fail(404, "review not found");
      const s = await state(c);
      const rv = r!.review;
      const tip = s.refs.find((x) => x.name === rv.target)?.oid;
      const [commits, diff, mg] = await Promise.all([
        engineJson<Commit[]>(env, repo, "log", s.packs, { start: [rv.head], hide: tip ? [tip] : [], limit: 250 }).then((x) => withPushedBy(c, x)),
        engineJson<{ files: { additions: number; deletions: number }[] }>(env, repo, "diff", s.packs, { base: tip ?? null, head: rv.head }),
        mergeability(c, rv),
      ]);
      // Remember what this cost to compute, so the cross-repository index can show it.
      if (rv.state !== "merged" && mg.mergeable !== "unknown")
        await c.stub.noteCheck(id, {
          head: rv.head,
          tip: tip ?? "0".repeat(40),
          mergeable: mg.mergeable,
          conflicts: mg.conflicts,
          size: {
            files: diff.files.length,
            additions: diff.files.reduce((n, f) => n + (f.additions ?? 0), 0),
            deletions: diff.files.reduce((n, f) => n + (f.deletions ?? 0), 0),
          },
        });
      return json({ ...reviewOut(rv, mg), commits, files: diff.files, revisions: r!.revisions, comments: r!.comments, verdicts: r!.verdicts });
    }
    if (!d && m === "PATCH") {
      const r = await c.stub.getReview(id);
      if (!r) fail(404, "review not found");
      if (r!.review.author !== p.name && !p.admin) fail(403, "only the author or an administrator");
      const v = await body(req);
      return json(reviewOut((await c.stub.patchReview(actor(c), id, optStr(v.title, "title", 1000), optStr(v.description, "description")))!));
    }
    if (d === "comments" && m === "POST") {
      const v = await body(req);
      const text = str(v.body, "body");
      if (!text.trim()) fail(400, "body is empty");
      const line = v.line === undefined || v.line === null ? null : Number.isInteger(v.line) ? (v.line as number) : fail(400, "line must be an integer");
      const revision = v.revision === undefined || v.revision === null ? null : Number.isInteger(v.revision) ? (v.revision as number) : fail(400, "bad revision");
      const out = await c.stub.comment(actor(c), id, { body: text, path: optStr(v.path, "path", 4096), line, revision });
      return out ? json(out, 201) : fail(404, "review not found");
    }
    if (d === "verdicts" && m === "POST") {
      const r = await c.stub.getReview(id);
      if (!r) fail(404, "review not found");
      if (!canJudge(c, r!.review)) fail(403, r!.review.author === p.name ? "authors cannot judge their own review" : "not permitted for this target");
      const v = await body(req);
      if (v.verdict !== "approve" && v.verdict !== "reject") fail(400, "verdict must be approve or reject");
      const out = await c.stub.verdict(actor(c), id, v.verdict as "approve" | "reject", optStr(v.body, "body") ?? "");
      if ("error" in out) fail(409, out.error === "merged" ? "review is merged" : "review not found");
      const ok = out as { verdict: unknown; review: ReviewRow };
      return json({ verdict: ok.verdict, review: reviewOut(ok.review) }, 201);
    }
    if (d === "merge" && m === "POST") return merge(req, c, id);
  }
  return fail(404, "not found");
}

async function merge(req: Request, c: Ctx, id: number): Promise<Response> {
  const v = (req.headers.get("content-length") === "0" ? {} : await body(req).catch(() => ({}))) as Record<string, unknown>;
  const asked = v.method ?? "merge";
  if (asked !== "merge" && asked !== "squash" && asked !== "rebase") fail(400, 'method must be "merge", "squash" or "rebase"');
  if (v.fastForward !== undefined && typeof v.fastForward !== "boolean") fail(400, "fastForward must be a boolean");
  const r = await c.stub.getReview(id);
  if (!r) fail(404, "review not found");
  const rv = r!.review;
  if (rv.author === c.p.name) fail(403, "authors cannot merge their own review");
  need(c, "pulls:merge", rv.target);
  if (rv.state !== "approved") fail(409, `review is ${rv.state}, not approved`);
  if (!(await c.stub.approvedBy(id, c.p.name))) fail(403, "approve the current revision before merging");
  const s = await state(c);
  const tip = s.refs.find((x) => x.name === rv.target)?.oid ?? null;
  let merged: string;
  let method: MergeMethod;
  if (!tip) {
    merged = rv.head;
    method = "fast-forward";
  } else {
    const branch = rv.target.replace(/^refs\/heads\//, "");
    const title = optStr(v.title, "title", 1000);
    const text = optStr(v.message, "message");
    // `message` alone is the whole message (as before); `title` replaces the first line.
    const message =
      text !== undefined && title === undefined
        ? text
        : asked === "merge"
          ? `${title ?? `Merge review #${id}: ${rv.title}`}\n\n${text ?? `Into ${branch}, approved by ${c.p.name}.`}\n`
          : `${title ?? `${rv.title} (#${id})`}\n\n${text ?? (rv.description || `Review #${id}, approved by ${c.p.name}.`)}\n`;
    const out = await engineJson<{ method: string; oid: string | null; conflicts: string[]; conflictCommit?: string | null; pack?: EnginePack | null }>(
      c.env,
      c.repo,
      "merge",
      s.packs,
      {
        key: `${c.repo}/${Date.now()}-${crypto.randomUUID()}.pack`,
        ours: tip,
        theirs: rv.head,
        method: asked,
        fastForward: v.fastForward ?? true,
        message,
        name: c.p.name,
        email: `${c.p.name}@githost`,
        // A squash credits the review's author; the merger is the committer.
        author: { name: rv.author, email: `${rv.author}@githost` },
      },
    );
    if (out.method === "conflict") fail(409, "conflict", { conflicts: out.conflicts, conflictCommit: out.conflictCommit ?? null });
    if (out.pack) await storeEnginePack(c, out.pack, out.oid ? [out.oid] : []);
    merged = out.oid!;
    method = out.method as MergeMethod;
  }
  const res = await c.stub.merge(actor(c), id, { head: rv.head, old: tip ?? "0".repeat(40), merged, method });
  if (res.error === "stale") fail(409, "stale");
  if (res.error) fail(409, "review changed; approve the current revision");
  // Search: a merge into the default branch moves it like a push does.
  if (rv.target === s.head || !s.head) await enqueueIndex(c.env, c.repo);
  return json({ mergedOid: merged, method: method === "up-to-date" ? "fast-forward" : method, review: reviewOut(res.review!) });
}

/** One Registry call, filtered there to what `p` reads; `wait` long-polls inside the DO. */
async function events(env: Env, url: URL, p: Principal, repo: string | null, agent: string | null): Promise<Response> {
  const q = url.searchParams;
  const after = q.get("after");
  const filterRepo = q.get("repo");
  if (repo && filterRepo && filterRepo !== repo) return json({ events: [], cursor: after ?? "0" });
  const fq: EventQuery = {
    after: after ? intParam(after, 0, Number.MAX_SAFE_INTEGER) : 0,
    limit: intParam(q.get("limit"), 100, 1000) || 100,
    repo: repo ?? filterRepo,
    agent,
    types: q.get("types")?.split(",").filter(Boolean) ?? null,
    wait: intParam(q.get("wait"), 0, 30),
    last: q.get("last") ? intParam(q.get("last"), 0, 1000) || null : null,
  };
  return json(await registry(env).events(p, fq));
}

/** A page of a list keyed by name: `?after=<name>&limit=`, and a `Link: rel="next"` when full. */
function namePage<T extends { name: string }>(url: URL, rows: T[], limit: number): Response {
  const res = json(rows);
  if (rows.length === limit) {
    const next = new URL(url);
    next.searchParams.set("after", rows[rows.length - 1].name);
    res.headers.set("link", `<${next.pathname}${next.search}>; rel="next"`);
  }
  return res;
}

async function route(req: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").slice(2).map(decodeURIComponent); // after "/api/"
  const m = req.method;

  if (parts[0] === "session" && parts.length === 1) {
    if (m === "POST") {
      const v = await body(req);
      const name = str(v.name, "name", 100);
      const token = str(v.token, "token", 1000);
      const p = await registry(env).byNameAndToken(name, await sha256Hex(token));
      if (!p) fail(401, "bad name or token");
      const session = newToken("ghss_");
      const expiresAt = await registry(env).createSession(await sha256Hex(session), p!.name);
      const secure = url.protocol === "https:" ? "; Secure" : "";
      return new Response(JSON.stringify({ session, expiresAt, me: me(p!) }), {
        status: 201,
        headers: {
          "content-type": "application/json",
          "set-cookie": `${COOKIE}=${session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}${secure}`,
        },
      });
    }
    if (m === "DELETE") {
      const a = await authenticate(req, env);
      if (a?.session) await registry(env).deleteSession(await sha256Hex(a.session));
      return new Response(null, { status: 204, headers: { "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` } });
    }
  }

  const a = await authenticate(req, env);
  if (!a) return json({ error: "authentication required" }, 401);
  const p = a.p;
  if (a.viaCookie && m !== "GET" && m !== "HEAD") {
    const origin = req.headers.get("origin");
    if (!(req.headers.get("content-type") ?? "").startsWith("application/json") || (origin && origin !== url.origin))
      fail(403, "cross-site request refused");
  }

  if (parts[0] === "me" && parts.length === 1 && m === "GET") return json(me(p));

  if (parts[0] === "principals" && parts.length === 1 && m === "POST") {
    if (!p.admin) fail(403, "administrators only");
    const v = await body(req);
    const name = str(v.name, "name", 100);
    if (!validAgentName(name)) fail(400, "invalid name");
    const kind = v.kind === "human" ? "human" : v.kind === "agent" || v.kind === undefined ? "agent" : fail(400, "kind must be agent or human");
    const token = newToken();
    if (!(await registry(env).createPrincipal(name, await sha256Hex(token), kind as "agent" | "human", v.admin === true)))
      fail(409, "name taken");
    return json({ name, kind, admin: v.admin === true, token }, 201);
  }

  if (parts[0] === "principals" && parts.length === 3 && parts[2] === "token") {
    const name = parts[1];
    if (m === "POST") {
      if (!p.admin && p.name !== name) fail(403, "administrators, or the principal itself");
      const token = newToken();
      if (!(await registry(env).setToken(name, await sha256Hex(token)))) fail(404, "not found");
      return json({ name, token }, 201);
    }
    if (m === "DELETE") {
      if (!p.admin) fail(403, "administrators only");
      if (!(await registry(env).revoke(name))) fail(404, "not found");
      return new Response(null, { status: 204 });
    }
  }

  if (parts[0] === "repos") {
    if (parts.length === 1 && m === "GET") {
      const limit = intParam(url.searchParams.get("limit"), PAGE, PAGE) || PAGE;
      return namePage(url, await registry(env).repoPage(p, url.searchParams.get("after") ?? "", limit), limit);
    }
    if (parts.length === 1 && m === "POST") {
      if (!p.admin) fail(403, "administrators only");
      const v = await body(req);
      const name = str(v.name, "name", 100);
      if (!validRepoName(name)) fail(400, "invalid name");
      const writers = (v.writers ?? []) as unknown[];
      const readers = (v.readers ?? []) as unknown[];
      if (!Array.isArray(writers) || !Array.isArray(readers) || !readers.every((x) => typeof x === "string")) fail(400, "bad writers/readers");
      const ws: WriterSpec[] = writers.map((w) =>
        typeof w === "string"
          ? w
          : w && typeof w === "object" && typeof (w as { name?: unknown }).name === "string"
            ? { name: (w as { name: string }).name, refs: (w as { refs?: unknown }).refs == null ? null : patterns((w as { refs: unknown }).refs, "refs") }
            : fail(400, "bad writer"),
      );
      const prot = v.protected === undefined ? [] : patterns(v.protected, "protected");
      if (!(await registry(env).createRepo(name, ws, readers as string[], prot))) fail(409, "repo exists");
      return json({ name, url: `${publicOrigin(env, url)}/${name}.git` }, 201);
    }
    if (parts.length >= 2) return repoRoutes(req, env, url, p, parts[1], parts.slice(2));
  }

  if (parts[0] === "events" && parts.length === 1 && m === "GET") return events(env, url, p, null, null);

  if (parts[0] === "reviews" && parts.length === 1 && m === "GET") {
    const q = url.searchParams;
    const st = q.get("state");
    const order = q.get("order") ?? "recent";
    if (order !== "recent" && order !== "waiting") fail(400, "order must be recent or waiting");
    return json(
      await registry(env).reviewPage(p, {
        states: st && st !== "all" ? st.split(",") : null,
        repo: q.get("repo"),
        order: order as "recent" | "waiting",
        after: q.get("after"),
        limit: intParam(q.get("limit"), 50, 100) || 50,
      }),
    );
  }

  if (parts[0] === "agents" && m === "GET") {
    if (parts.length === 1) {
      const limit = intParam(url.searchParams.get("limit"), PAGE, PAGE) || PAGE;
      return namePage(url, await registry(env).principals(p, url.searchParams.get("after") ?? "", limit), limit);
    }
    // Activity is the feed filtered by agent: visibility comes from the repositories, so an
    // unknown or invisible name just has no events.
    if (parts[2] === "activity" && parts.length === 3) return events(env, url, p, null, parts[1]);
    const [one] = await registry(env).principals(p, "", 1, parts[1]);
    if (!one) fail(404, "not found");
    if (parts.length === 2) return json(one);
  }
  return fail(404, "not found");
}

function me(p: Principal) {
  return { name: p.name, kind: p.kind, admin: p.admin };
}

export async function api(req: Request, env: Env, url: URL): Promise<Response> {
  try {
    return await route(req, env, url);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status);
    console.error(e);
    return json({ error: "internal error" }, 500);
  }
}
