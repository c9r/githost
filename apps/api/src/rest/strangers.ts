// What a stranger reads, ported from main's auth/strangers.ts (A-111, A-620). A request with no
// credential can read a public repository, as on GitHub, but nothing about people beyond what git
// itself records and GitHub shows anyone: who owns an agent, whom an agent acted for, who delegated
// what, and who has access to a repository stay behind sign-in. One rule on the way out, for every
// JSON answer under /api/ to a request that carries no bearer, so a new route or shape can't forget
// it. No I/O beyond reading the answer's own body.
import { bearerOf } from "../caller/caller.ts";

/** People's business, wherever it appears: an agent's owner, whom an agent acted for, who delegated. */
const PEOPLE: ReadonlySet<string> = new Set([
  "agent_owner",
  "on_behalf_of",
  "delegated_by",
]);
/** On a user (an object with a login): an agent's creator and its chain of owners. */
const ABOUT_A_USER: ReadonlySet<string> = new Set(["creator", "chain"]);
/** On a repository: who has access. Null, not removed: null is "hidden from you", [] is "no one". */
const ACCESS: ReadonlySet<string> = new Set(["grants", "teams"]);

function isJsonObject(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `v` with what's about people taken out, for a stranger. */
function forStranger(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(forStranger);
  if (!isJsonObject(v)) return v;
  const delegation = "on_behalf_of" in v || "delegated_by" in v;
  const user = typeof v["login"] === "string";
  const repository = typeof v["full_name"] === "string" || "grants" in v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (PEOPLE.has(k)) continue;
    if (k === "chain" && (delegation || user)) continue;
    // A timeline's decision: who handed it on, and its hop's note.
    if (
      delegation &&
      "holder" in v &&
      (k === "from" || (k === "note" && "delegated_to" in v))
    )
      continue;
    if (user && ABOUT_A_USER.has(k)) continue;
    if (repository && ACCESS.has(k)) {
      out[k] = null;
      continue;
    }
    out[k] = forStranger(x);
  }
  return out;
}

/**
 * `response` as a stranger may read it: a successful JSON answer under /api/ to a request with no
 * bearer goes through forStranger; anything else is `response` itself. A bearer auth refused never
 * gets here with a 2xx (callerOf answers 401), so "no bearer" is the whole test.
 */
async function answerStranger(
  request: Request,
  url: URL,
  response: Response,
): Promise<Response> {
  if (bearerOf(request.headers.get("authorization")) !== undefined)
    return response;
  if (!url.pathname.startsWith("/api/")) return response;
  if (
    !(response.headers.get("content-type") ?? "").includes("application/json")
  )
    return response;
  if (
    response.status < 200 ||
    response.status >= 300 ||
    response.status === 204
  )
    return response;
  const body: unknown = await response.json();
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(forStranger(body)), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export { answerStranger, forStranger };
