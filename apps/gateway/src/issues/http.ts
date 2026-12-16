// What the issue and pull request handlers share: their context, route matching, GitHub-shaped
// errors and pagination. Handlers take a `CollabCtx`, so they can be mounted under today's
// /api/repos/:repo and, later, platform's /api/v3/repos/:owner/:name router (its Route
// contract: {method, pattern, action, handler(ctx)}; projects/platform/MODEL.md §4).
import type { DurableObjectStub } from "@cloudflare/workers-types";
import type { Action } from "../auth/actions";
import type { Association, Decision, PathGate } from "../auth/can";
import type { Env } from "../env";
import type { Kind } from "../directory/directory";
import type { Actor, Repo } from "../repo";
import type { Result } from "./store";
import { agentOwner } from "../api/shapes";

/** Platform's actions (auth/actions.ts); these handlers use issues:* and pulls:*. */
export type { Action };

export type NodeRepo = { id: number; owner: string; name: string };

export interface CollabCtx {
  env: Env;
  req: Request;
  url: URL;
  params: Record<string, string>;
  /** The repository's handle (`<name>` for acceptance repositories, else `owner/name`). */
  repo: string;
  /** Its storage key (`r<id>`): engine calls and pack keys use this, never the handle. */
  key: string;
  stub: DurableObjectStub<Repo>;
  actor: Actor;
  /** Site administrators (today: $ACCEPTANCE_TOKEN and admin humans). */
  admin: boolean;
  /** The caller's account id (stable where logins can be re-registered); null for the site admin and anonymous. */
  actorId: number | null;
  /** May the caller do `action` (on `ref`, for pulls:merge and pulls:review)? */
  can(action: Action, ref?: string): boolean;
  /** can()'s full decision, with its reason and hint (for the `viewer` block). */
  decide: (action: Action, ref?: string) => Decision;
  /** The caller's teams in the repository owner's org (`org/team`): code owners (pulls/owners.ts). */
  teams: string[];
  /** The same teams by the org's id for each (never reused): branch protection's bypass teams. */
  teamIds: string[];
  /** The repository owner's login. */
  owner: string;
  /**
   * The caller's path check (auth/can.ts pathGate, over platform's pathsWritable): every
   * conversation commit, merge and queue step calls `check`, naming the path and the grant when
   * it refuses. `needed` says whether a write must read its paths at all (a merge's come from the
   * engine), so callers without a path grant skip that read.
   */
  paths: PathGate;
  /** Is `ref` protected (changes only by merging a reviewed pull request)? */
  isProtected(ref: string): boolean;
  /** The caller's author_association with this repository (auth/can.ts), stored on pull requests they open. */
  association(): Association;
  /**
   * An early 304 for a polled GET (api/v3.ts conditional): `version` is the Repo DO's (read in
   * the call the route makes anyway); the caller's access is folded in here. notModified: answer
   * it now, before the expensive part; else add `headers` to the 200. /api/repos: never 304.
   */
  conditional(
    version: string,
  ): Promise<{ notModified: Response | null; headers: Record<string, string> }>;
  /**
   * Of `logins`, those that may be assigned or requested as reviewers: the repository's direct
   * collaborators among them, and the caller (assignableHere). One indexed lookup.
   */
  assignable(
    logins: readonly string[],
  ): Promise<{ login: string; kind: Kind }[]>;
  /** A page of everyone assignable, by login (the caller last when not a collaborator), and how many there are. */
  assignees(p: {
    page: number;
    perPage: number;
    /** Ours: only logins containing it, ignoring case. */
    q?: string;
  }): Promise<{ items: { login: string; kind: Kind }[]; total: number }>;
  /** The repository as GraphQL's node ids name it (api/graphql/ids.ts): REST node_ids are the same ids. */
  node: NodeRepo;
  /** `<origin>/api/repos/<repo>` today; `<origin>/api/v3/repos/<owner>/<name>` under v3. */
  apiBase: string;
  /** `<origin>/<owner>/<name>`: the repository in the UI (repoHtmlUrl). */
  htmlBase: string;
  origin: string;
}

export interface Route {
  method: string;
  /** Relative to the repository, e.g. `/issues/:number/comments`. */
  pattern: string;
  action: Action;
  handler(ctx: CollabCtx): Promise<Response>;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
export const fail = (
  status: number,
  message: string,
  extra?: Record<string, unknown>,
): never => {
  throw new ApiError(status, message, extra);
};

/** `res` with `headers` added (a conditional()'s validator on a 200). */
export function withHeaders(
  res: Response,
  headers: Record<string, string>,
): Response {
  for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
  return res;
}

export function reply(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers:
      body === null
        ? headers
        : { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

/** A store result: its value, or the store's refusal as a GitHub-shaped error. */
export function unwrap<T>(r: Result<unknown>): T {
  if ("error" in r) fail(r.status, r.error);
  return (r as { ok: T }).ok;
}

/** Find the route for (method, path) and run it, checking its action first. */
export async function dispatch(
  routes: Route[],
  method: string,
  path: string,
  base: Omit<CollabCtx, "params">,
): Promise<Response | null> {
  const parts = path.split("/").filter(Boolean);
  let allowed = false;
  for (const r of routes) {
    const pat = r.pattern.split("/").filter(Boolean);
    if (pat.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const dec = (x: string) => {
      try {
        return decodeURIComponent(x);
      } catch {
        return null;
      }
    };
    // Parameters decoded, as platform's router does (a label "good first" is good%20first).
    // (pat and parts have the same length, so every part is there.)
    const matches = pat.every((p, i) => {
      const part = parts[i];
      if (part === undefined) return false;
      return p.startsWith(":")
        ? (params[p.slice(1)] = dec(part) ?? "\u0000") !== "\u0000"
        : p === part;
    });
    if (!matches) continue;
    allowed = true;
    if (r.method !== method) continue;
    try {
      if (!base.can(r.action)) fail(403, `not permitted: ${r.action}`);
      return await r.handler({ ...base, params });
    } catch (e) {
      if (e instanceof ApiError)
        return reply(
          {
            message: e.message,
            documentation_url: `${base.origin}/docs/api/pulls`,
            ...e.extra,
          },
          e.status,
        );
      throw e;
    }
  }
  return allowed ? reply({ message: "method not allowed" }, 405) : null;
}

// ---- page bundles ----

/** One GET a page bundle runs: a key in the answer, the routes and path it goes to, its query. */
export interface BundlePart {
  key: string;
  routes: Route[];
  path: string;
  query?: Record<string, string>;
}

/** A bundle part: what its own GET answered (status, JSON body, Link header). */
export async function part(res: Response) {
  const text = await res.text();
  return {
    status: res.status,
    body: text === "" ? null : (JSON.parse(text) as unknown),
    link: res.headers.get("link"),
    // x-total-count (page() below): a list part's size, so a page can say "N more".
    total:
      res.headers.get("x-total-count") === null
        ? null
        : Number(res.headers.get("x-total-count")),
  };
}

/**
 * A page's GETs in one request (ours: `…/issues/:n/page`, `…/issues/:n/lists`): each part runs
 * through the same routes, checks and shapes as its own GET, in this invocation, and answers
 * `{<key>: {status, body, link}}`, `link` being the part's Link header (lists). The parts are the
 * route's fixed list, all of them every time: a caller can't pick or repeat any, so the bundle's
 * subrequests are the sum of its parts' fixed counts (tests/api/audit.ts holds each bundle to a
 * ceiling of 10). The UI spends one subrequest where it spent one per part. The parts run
 * concurrently: with 3 parts, a few subrequests are in flight at once, within a Worker's 6
 * simultaneous connections; a bundle that grows past that would queue (keep bundles small).
 */
export async function bundle(
  c: CollabCtx,
  parts: BundlePart[],
): Promise<Response> {
  return reply(await bundleParts(c, parts));
}

/** bundle()'s parts, before they're answered: for a route that reads one of them first. */
export async function bundleParts(
  c: CollabCtx,
  parts: BundlePart[],
): Promise<Record<string, Awaited<ReturnType<typeof part>>>> {
  const { params: _, ...base } = c;
  const out = await Promise.all(
    parts.map(async (p) => {
      const url = new URL(c.url);
      url.search = new URLSearchParams(p.query ?? {}).toString();
      return [
        p.key,
        await part(
          (await dispatch(p.routes, "GET", p.path, { ...base, url })) ??
            reply({ message: "Not Found" }, 404),
        ),
      ] as const;
    }),
  );
  return Object.fromEntries(out);
}

// ---- request parsing ----

export async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const v: unknown = await req.json();
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  return fail(400, "Problems parsing JSON");
}
export const str = (v: unknown, field: string, max = 65_536): string =>
  typeof v === "string" && v.length <= max
    ? v
    : fail(422, `${field} must be a string of at most ${max} characters`);
export const optStr = (
  v: unknown,
  field: string,
  max = 65_536,
): string | undefined => (v === undefined ? undefined : str(v, field, max));
export const nullStr = (
  v: unknown,
  field: string,
  max = 65_536,
): string | null | undefined =>
  v === undefined ? undefined : v === null ? null : str(v, field, max);
export const strList = (v: unknown, field: string): string[] =>
  Array.isArray(v) &&
  v.length <= 100 &&
  v.every((x) => typeof x === "string" && x.length <= 100)
    ? (v as string[])
    : fail(422, `${field} must be a list of strings`);
export const int = (v: string | undefined, what: string): number => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 2 ** 31
    ? n
    : fail(404, `${what} not found`);
};
/** A query parameter, where it's read: missing and empty (`?x=`) are both unset, undefined. */
export const query = (url: URL, name: string): string | undefined => {
  const v = url.searchParams.get(name);
  return v === null || v === "" ? undefined : v;
};
/** An ISO 8601 time, in ms. */
export const isoTime = (v: string, field: string): number => {
  const t = Date.parse(v);
  return Number.isNaN(t) ? fail(422, `${field} must be an ISO 8601 time`) : t;
};
/** A query parameter that is an ISO 8601 time (`?since=`): unset is undefined. */
export const isoParam = (url: URL, name: string): number | undefined => {
  const v = query(url, name);
  return v === undefined ? undefined : isoTime(v, name);
};
export const oneOf = <T extends string>(
  v: string | null,
  allowed: readonly T[],
  def: T,
  field: string,
): T =>
  v === null
    ? def
    : (allowed as readonly string[]).includes(v)
      ? (v as T)
      : fail(422, `${field} must be one of ${allowed.join(", ")}`);

// ---- pagination: ?page=&per_page= (≤ 100) with GitHub's Link header ----

export function paging(url: URL): { page: number; perPage: number } {
  const p = Number(url.searchParams.get("page") ?? 1);
  const pp = Number(url.searchParams.get("per_page") ?? 30);
  return {
    page: Number.isInteger(p) && p >= 1 ? Math.min(p, 100_000) : 1,
    perPage: Number.isInteger(pp) && pp >= 1 ? Math.min(pp, 100) : 30,
  };
}

/** A page of a list, with `Link` (next, last, first, prev) as GitHub sends it. */
export function page(
  url: URL,
  items: unknown[],
  total: number,
  p: { page: number; perPage: number },
): Response {
  const last = Math.max(1, Math.ceil(total / p.perPage));
  const at = (n: number) => {
    const u = new URL(url);
    u.searchParams.set("page", String(n));
    u.searchParams.set("per_page", String(p.perPage));
    return `<${u.toString()}>`;
  };
  const links: string[] = [];
  if (p.page < last)
    links.push(`${at(p.page + 1)}; rel="next"`, `${at(last)}; rel="last"`);
  if (p.page > 1)
    links.push(
      `${at(1)}; rel="first"`,
      `${at(Math.min(p.page - 1, last))}; rel="prev"`,
    );
  // x-total-count (githost's addition): the list's size, for GraphQL's totalCount (api/graphql).
  return reply(items, 200, {
    "x-total-count": String(total),
    ...(links.length > 0 ? { link: links.join(", ") } : {}),
  });
}

// ---- shapes shared by issues and pulls ----

/** A stable numeric id for a login until platform allocates account ids (FNV-1a, 31 bits). */
export function loginId(login: string): number {
  let h = 0x811c9dc5;
  for (const ch of login.toLowerCase()) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h & 0x7fffffff;
}

/** GitHub's simple user: agents are `Bot`, people `User`. */
export function user(
  c: Pick<CollabCtx, "origin">,
  login: string | null,
  kind: string | null,
) {
  if (login === null) return null;
  const id = loginId(login);
  return {
    login,
    id,
    node_id: btoa(`A_${id}`),
    type: kind === "agent" ? "Bot" : "User",
    site_admin: kind === "admin",
    url: `${c.origin}/api/agents/${encodeURIComponent(login)}`,
    html_url: `${c.origin}/${encodeURIComponent(login)}`,
    avatar_url: "",
  };
}

/**
 * An author's user (comments, reviews, review comments): GitHub's simple user, plus our
 * `agent_owner` ({login, type}, as GET /users/:login shows it) on a Bot whose row kept it at
 * write. Older rows (`id` null) show none; rows kept before the owner's type show type null.
 */
export function authorUser(
  c: Pick<CollabCtx, "origin">,
  login: string,
  kind: string | null,
  kept: {
    id: number | null | undefined;
    owner: string | null | undefined;
    ownerType?: "User" | "Bot" | "Organization" | null | undefined;
  },
) {
  const u = user(c, login, kind)!;
  return kind === "agent" && kept.id != null
    ? { ...u, agent_owner: agentOwner(kept.owner, kept.ownerType) }
    : u;
}

/** A time as ISO 8601; null when unknown. 0 is unknown too: an issue file whose commit the record hasn't found yet, never 1970. */
export const iso = (ms: number | null | undefined): string | null =>
  ms === null || ms === undefined || ms === 0
    ? null
    : new Date(ms).toISOString();

/**
 * CollabCtx's assignable() and assignees() on the repository `stub`, for the caller `me` (null:
 * anonymous): the direct collaborators, read from the Repo DO a page or a few logins at a time,
 * and the caller, who is assignable too.
 */
export function assignableHere(
  stub: DurableObjectStub<Repo>,
  me: { login: string; kind: Kind } | null,
): Pick<CollabCtx, "assignable" | "assignees"> {
  return {
    async assignable(logins) {
      const out = await stub.assignable(logins);
      const lc = me?.login.toLowerCase();
      if (
        me !== null &&
        logins.some((l) => l.toLowerCase() === lc) &&
        !out.some((x) => x.login.toLowerCase() === lc)
      )
        out.push(me);
      return out;
    },
    async assignees(p) {
      const from = (p.page - 1) * p.perPage;
      const q = p.q ?? "";
      const r = await stub.assignees(me?.login ?? "", from, p.perPage, q);
      const items = r.page;
      // The caller, when not a collaborator, comes after them all: at index `total`.
      const extra =
        me !== null &&
        !r.listed &&
        me.login.toLowerCase().includes(q.toLowerCase());
      if (extra && r.total >= from && r.total < from + p.perPage)
        items.push(me);
      return { items, total: r.total + (extra ? 1 : 0) };
    },
  };
}
