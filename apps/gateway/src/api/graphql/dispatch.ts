// /api/graphql's only way to data: the /api/v3 router's own route handlers, called in process
// (no fetch) with the request's one authorization per repository. Each call goes through
// matchRoute and can(route.action) exactly as a REST request would, so collab's and ci's
// semantics (pullView, settlePull, prepareMerge, auto-merge, the gate, Repo.ci ops, CI's shapes)
// stay in one place. GETs are memoized per (repository, path): a read runs at most once per
// GraphQL request for the same arguments; writes always run, and the static plan (plan.ts) bounds how
// many distinct calls a query can make before any of them runs.
import type { RepoName } from "../../accounts/names";
import type { Authorized } from "../../auth/authorize";
import { fineGrainedWrite } from "../../auth/can";
import type { Env } from "../../env";
import { GhError, matchRoute, repoContext, ROUTES, userContext } from "../v3";
import type { Authenticated } from "../../auth/authorize";
import { messageOf } from "./rest";

/** A repository the request touches, authorized once. */
export interface RepoScope {
  rn: RepoName;
  auth: Authorized;
}

/**
 * A REST answer, parsed; `status` ≥ 400 carries GitHub's `{message}` in `body`. The body is
 * unchecked JSON: the resolvers read it with rest.ts.
 */
export interface Answer {
  status: number;
  body: unknown;
  headers: Headers;
}

/** Thrown into a resolver when a route refuses or fails: GraphQL errors carry `type`. */
export class GqlFail extends Error {
  constructor(
    readonly type: "NOT_FOUND" | "FORBIDDEN" | "UNPROCESSABLE" | "INTERNAL",
    message: string,
  ) {
    super(message);
  }
}

export function failOf(status: number, message: string): GqlFail {
  // An empty message takes the status's default.
  const or = (fallback: string): string =>
    message === "" ? fallback : message;
  if (status === 404 || status === 401)
    return new GqlFail("NOT_FOUND", or("Not Found"));
  if (status === 403) return new GqlFail("FORBIDDEN", or("Forbidden"));
  if (status === 405 || (status >= 400 && status < 500))
    return new GqlFail("UNPROCESSABLE", or("Unprocessable"));
  return new GqlFail(
    "INTERNAL",
    or("Something went wrong while executing your query."),
  );
}

/** An error body's message, or "" (failOf's default then). */
function errorMessage(body: unknown): string {
  const m = messageOf(body);
  return typeof m === "string" ? m : "";
}

export class Dispatcher {
  /** How many route handlers ran (tests and the plan's runtime check). */
  calls = 0;
  private memo = new Map<string, Promise<Answer>>();

  constructor(
    private env: Env,
    private req: Request,
    private origin: string,
  ) {}

  /**
   * `method` `/repos/:o/:r<sub>` on `scope`'s repository, as the router would answer it. `sub`
   * may carry a query string. Only GitHub-shaped JSON is expected back.
   */
  call(
    scope: RepoScope,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    sub: string,
    body?: unknown,
  ): Promise<Answer> {
    // Reads are memoized; every write runs (two identical mutations make two changes, as on GitHub).
    if (method !== "GET") return this.run(scope, method, sub, body);
    const key = `${scope.rn.full.toLowerCase()} ${sub}`;
    let p = this.memo.get(key);
    if (p === undefined) {
      p = this.run(scope, method, sub, body);
      this.memo.set(key, p);
    }
    return p;
  }

  /** As call(), but a 4xx/5xx answer throws GqlFail. */
  async ok(
    scope: RepoScope,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    sub: string,
    body?: unknown,
  ): Promise<unknown> {
    const a = await this.call(scope, method, sub, body);
    if (a.status >= 400) throw failOf(a.status, errorMessage(a.body));
    return a.body;
  }

  /** A "user" route (`/user/...`) as the caller `a`: POST /user/repos. */
  async user(
    a: Authenticated,
    method: "POST",
    path: string,
    body: unknown,
  ): Promise<unknown> {
    const r = await this.run(undefined, method, path, body, a);
    if (r.status >= 400) throw failOf(r.status, errorMessage(r.body));
    return r.body;
  }

  private async run(
    scope: RepoScope | undefined,
    method: string,
    sub: string,
    body?: unknown,
    user?: Authenticated,
  ): Promise<Answer> {
    const enc = encodeURIComponent;
    const base =
      scope !== undefined
        ? `/repos/${enc(scope.rn.owner)}/${enc(scope.rn.name)}`
        : "";
    const q = sub.indexOf("?");
    const path = base + (q < 0 ? sub : sub.slice(0, q));
    const url = new URL(
      `/api/v3${path}${q < 0 ? "" : sub.slice(q)}`,
      this.origin,
    );
    const m = matchRoute(ROUTES, method, path);
    if (m === null || !("route" in m))
      throw new Error(`graphql: no v3 route for ${method} ${path}`);
    if (scope !== undefined) {
      const d = scope.auth.can(m.route.action as never);
      if (!d.ok)
        return {
          status: d.status,
          body: { message: d.reason },
          headers: new Headers(),
        };
    } else {
      if (m.route.action !== "user")
        throw new Error(`graphql: ${method} ${path} is not a user route`);
      // The v3 router's rule for fine-grained tokens on account-level writes (api/v3.ts).
      const refused =
        method !== "GET" && user!.subject.token !== null
          ? fineGrainedWrite(user!.subject.token, m.route.fineGrained)
          : null;
      if (refused !== null)
        return {
          status: 403,
          body: { message: refused },
          headers: new Headers(),
        };
    }
    // The caller's credential headers, no conditional ones: the handler answers in full.
    const headers = new Headers();
    for (const k of ["authorization", "cookie", "user-agent"]) {
      const v = this.req.headers.get(k);
      // An empty header stays unset, as before.
      if (v !== null && v !== "") headers.set(k, v);
    }
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new Request(url, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
    });
    this.calls++;
    let res: Response;
    try {
      const base = {
        env: this.env,
        req,
        url,
        origin: this.origin,
        params: m.params,
      };
      res = await m.route.handler(
        scope !== undefined
          ? repoContext(base, scope.auth, scope.rn)
          : userContext(base, user!),
      );
    } catch (e) {
      if (e instanceof GhError)
        return {
          status: e.status,
          body: { message: e.message, ...e.extra },
          headers: new Headers(),
        };
      throw e;
    }
    const text = res.status === 204 ? "" : await res.text();
    let parsed: unknown = null;
    if (text !== "")
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text };
      }
    return { status: res.status, body: parsed, headers: res.headers };
  }
}
