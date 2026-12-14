// A Domain's edge: its one `fetch`, a route tree under it, and the typed client its callers use
// (program projects/platform/notebooks/carrier.md, do-convention.md §1; the owner's backend-domain,
// -routing and -client skills).
//
// The edge is where each of these happens once, for every route:
// - the construction guard (plat-d1): a Domain that was never created answers 404 and writes nothing;
// - the caller's authority (plat-record's claims credential): a missing or invalid one is 401;
// - errors become responses (toHttpErrorResponse), and the client turns them back (fromHttpErrorResponse);
// - an unread request body is drained;
// - the tail, which arms the alarm from the actor queue (queue-ops.ts arm), in a `finally`, after
//   every request, refused or not.
// The subrequest budget wraps `fetch` itself (budgetEntryPoints), so a refused call, which makes no
// subrequest, costs nothing.
//
// Interleaving
// - await guard / access / route: whatever the route awaits is accounted for in its aspect.
// - await tail: storage calls (getAlarm, setAlarm), which keep the input gate shut.
import { HttpError } from "../api/http";
import { statusOf } from "../crossed";

/** Where a request is in the route tree: the path's segments, and how many are consumed. */
export interface Routing {
  readonly request: Request;
  readonly url: URL;
  readonly segments: readonly string[];
  readonly at: number;
}

/** The routing of a request, at its first segment. Segments are percent-decoded. */
export function routingOf(request: Request): Routing {
  const url = new URL(request.url);
  const segments = url.pathname
    .split("/")
    .filter((s) => s !== "")
    .map((s) => decodeURIComponent(s));
  return { request, url, segments, at: 0 };
}

/** The next segment (undefined at the end of the path), and the routing past it. */
export function next(r: Routing): [string | undefined, Routing] {
  return [
    r.segments[r.at],
    { ...r, at: Math.min(r.at + 1, r.segments.length) },
  ];
}

/** Whether the path has no segments left. */
export const atEnd = (r: Routing): boolean => r.at >= r.segments.length;

type Method = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
type Handler = () => Promise<Response> | Response;

/**
 * The handler for the request's method at the end of a route; 404 when the path goes on, 405 with
 * Allow when the method isn't one of `handlers`.
 */
export function methods(
  r: Routing,
  handlers: Partial<Record<Method, Handler>>,
): Promise<Response> | Response {
  if (!atEnd(r)) throw notFound();
  const h = handlers[r.request.method as Method];
  if (h !== undefined) return h();
  throw new HttpError(405, "method not allowed", {
    allow: Object.keys(handlers).join(", "),
  });
}

/** Thrown where a route doesn't exist (or names something that doesn't). */
export const notFound = (what = "not found"): HttpError =>
  new HttpError(404, what);

/**
 * The request's JSON body, checked by `parse` (which throws an HttpError(400) or returns the
 * typed value). A route parses what it's sent, so a caller built from another version gets a 400,
 * never a call run against the wrong shape (carrier.md: contracts across a gradual deploy).
 */
export async function parseBody<T>(
  request: Request,
  parse: (v: unknown) => T,
): Promise<T> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
  return parse(v);
}

/** A JSON response. */
export const ok = (body: unknown, status = 200): Response =>
  Response.json(body, { status });

/** The error body: what a client turns back into an HttpError. */
interface ErrorBody {
  readonly message: string;
  readonly [k: string]: unknown;
}

/**
 * An error as a response: an HttpError (or anything carrying a 4xx/5xx `status`) with its status,
 * message and extra fields; anything else is a 500 that says nothing more, logged here.
 */
export function toHttpErrorResponse(e: unknown): Response {
  const status = statusOf(e);
  if (status !== undefined && e instanceof Error) {
    const extra = e instanceof HttpError ? e.extra : {};
    const body: ErrorBody = { ...extra, message: e.message };
    return Response.json(body, {
      status,
      headers:
        status === 405 && typeof extra.allow === "string"
          ? { allow: extra.allow }
          : {},
    });
  }
  console.error(e);
  return Response.json({ message: "internal error" } satisfies ErrorBody, {
    status: 500,
  });
}

/** The HttpError a non-2xx response stands for (the client side of toHttpErrorResponse). */
export async function fromHttpErrorResponse(res: Response): Promise<HttpError> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (
    typeof body === "object" &&
    body !== null &&
    "message" in body &&
    typeof body.message === "string"
  ) {
    const { message, ...extra } = body;
    return new HttpError(res.status, message, extra);
  }
  return new HttpError(
    res.status,
    res.statusText !== "" ? res.statusText : `status ${res.status}`,
  );
}

/** What a Domain's fetch hands its edge. `A` is the caller's authority (plat-record's Access). */
export interface Edge<A> {
  /**
   * The construction guard: a Response (404) when this Domain was never created, written before
   * anything else reads or writes; undefined to go on. Writes nothing either way.
   */
  readonly guard?: (r: Routing) => Response | undefined;
  /** The caller's authority, from the request's credential; throws HttpError(401) without one. */
  readonly access: (request: Request) => Promise<A> | A;
  /** The route tree. */
  readonly route: (access: A, r: Routing) => Promise<Response> | Response;
  /** The tail: arm the alarm from the queue (queue-ops.ts arm). Runs after every request. */
  readonly tail: () => Promise<void>;
}

/** A Domain's fetch: guard, authority, route, errors as responses, body drained, then the tail. */
export async function serve<A>(
  request: Request,
  edge: Edge<A>,
): Promise<Response> {
  try {
    const r = routingOf(request);
    try {
      const refused = edge.guard?.(r);
      if (refused !== undefined) return refused;
      const access = await edge.access(request);
      return await edge.route(access, r);
    } catch (e) {
      return toHttpErrorResponse(e);
    } finally {
      if (!request.bodyUsed) await request.body?.cancel();
    }
  } finally {
    await edge.tail();
  }
}

/** A Domain's stub, as the client takes it: anything with fetch (a DO stub, a service binding). */
export interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

/**
 * One typed client call: `method path` with a JSON body, its answer checked by `parse`. A non-2xx
 * answer throws the HttpError it stands for. `headers` carries the claims credential
 * (plat-record's withClaims).
 */
export async function call<T>(
  stub: Fetcher,
  o: {
    readonly method: Method;
    readonly path: string;
    readonly body?: unknown;
    readonly headers?: HeadersInit;
  },
  parse: (v: unknown) => T,
): Promise<T> {
  const headers = new Headers(o.headers);
  if (o.body !== undefined) headers.set("content-type", "application/json");
  const res = await stub.fetch(
    new Request(`https://domain${o.path}`, {
      method: o.method,
      headers,
      body: o.body === undefined ? null : JSON.stringify(o.body),
    }),
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  if (res.status === 204) return parse(undefined);
  return parse(await res.json());
}
