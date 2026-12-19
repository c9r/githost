// A Container's calls to githost's API, from the engine (backend-client): the instance's backup
// (backup-egress.ts) and, through the same function, whatever else engine runs in a Container that
// acts for the instance. The Container calls http://githost.internal/api/…, which the engine intercepts;
// each call is rebuilt here from its parts, the Container's own credential dropped, a seal made for
// that one call put in its place, and sent to api through the engine's service binding (ApiService:
// config/workers.ts, the one edge outside the graph). It never leaves Cloudflare: no trip through the
// instance's front door, and no public rate limit but the seal's own.
//
// What a seal may do is api's to say, by its purpose (apps/api/src/admin/instance-export.ts for a
// backup's): this takes /api/ paths and the caller's methods, and nothing else. One subrequest: the call.
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";

/** api, as the engine reaches it: its service binding, and the seal for one call. */
interface ApiAccess {
  /** The engine's service binding to api's default entrypoint. */
  readonly ApiService: { fetch(req: Request): Promise<Response> };
  /** The instance's public origin: the URL api sees, as it would from outside, so links it answers are the instance's. */
  readonly origin: string;
  /** A seal for this one call, for api. */
  readonly seal: () => Promise<string>;
  /** The methods this Container's calls have (a backup's reads, its export's start and end; a restore's writes too). */
  readonly methods: ReadonlySet<string>;
}

/** The request headers passed on: all a Container's client sends but its credential. */
const HEADERS = [
  "accept",
  "content-length",
  "content-type",
  "user-agent",
] as const;

/**
 * The header the egress states, beside api's RFC 9530 `Content-Digest`, the digest of the body as
 * it reached the engine: `sha-256=:…:`, in the same form. Three answers have reached a backup's
 * Container at their full length with other content (program notebook port-backup-auth.md, "The lost
 * start"; the 2026-12-17 09:17 run), which its client can't place from its own end. Equal to api's
 * and not to what arrived: between the engine and the Container. Unequal to api's: in api.
 */
const EGRESS_DIGEST = "x-egress-digest";

async function refuse(req: Request, message: string): Promise<Response> {
  if (!req.bodyUsed) await req.body?.cancel();
  return toHttpErrorResponse(
    new HttpError({ status: 403, type: "api-egress", message }),
  );
}

/**
 * A Container's call to `url` (its path and query) sent on to api under a seal of the caller's
 * purpose, streamed both ways, a redirect handed back and never followed. A path outside /api/ or a
 * method the caller's calls don't have is refused here (403).
 */
async function apiEgress(
  req: Request,
  url: URL,
  access: ApiAccess,
): Promise<Response> {
  // Parsing has resolved any dots: what's matched is what api routes by.
  if (!url.pathname.startsWith("/api/") || !access.methods.has(req.method))
    return refuse(
      req,
      `githost.internal takes only ${[...access.methods].join(", ")} to /api/`,
    );
  const headers = new Headers();
  for (const name of HEADERS) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("authorization", "Bearer " + (await access.seal()));
  // The answer keeps the length api gave it, which the Container's client holds the body to: a short
  // body fails as one (program notebook port-backup-auth.md, "The lost start").
  headers.set("accept-encoding", "identity");
  const answer = await access.ApiService.fetch(
    new Request(new URL(url.pathname + url.search, access.origin), {
      method: req.method,
      headers,
      body: req.body,
      // Streamed both ways (Node, which tests run in, needs it said).
      ...(req.body !== null ? { duplex: "half" } : {}),
      redirect: "manual",
    }),
  );
  return witnessed(answer);
}

/**
 * The answer with EGRESS_DIGEST, when api digested it: a JSON page api built whole, so holding it
 * here costs no more than api did. Anything else (an object's bytes) streams through untouched.
 */
async function witnessed(answer: Response): Promise<Response> {
  if (answer.body === null || !answer.headers.has("content-digest"))
    return answer;
  const bytes = await answer.arrayBuffer();
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const headers = new Headers(answer.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set(
    EGRESS_DIGEST,
    "sha-256=:" + btoa(String.fromCharCode(...sum)) + ":",
  );
  return new Response(bytes, {
    status: answer.status,
    statusText: answer.statusText,
    headers,
  });
}

export type { ApiAccess };
export { EGRESS_DIGEST, apiEgress };
