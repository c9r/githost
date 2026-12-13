// What a stranger reads (public-reads.md in the program repository). A request with no credential
// can read a public repository, as on GitHub, but nothing about people beyond what git itself
// records and GitHub shows anyone: who owns an agent, who an agent acted for, who delegated what,
// and who has access to a repository stay behind sign-in. (The gateway already hides a repository's
// grants from anyone reading it only because it's public; this holds it for every route.) One rule on the way out, for every JSON
// answer to a request that carries no credential, so a new route can't forget it. No I/O.
import { isJsonObject, type Json, type JsonObject, parseJson } from "../json";
import type { Env } from "../env";
import { credential } from "./credentials";

/** People's business, wherever it appears: an agent's owner, whom an agent acted for, who delegated. */
const PEOPLE = new Set(["agent_owner", "on_behalf_of", "delegated_by"]);
/** On a user (an object with a login): an agent's creator and its chain of owners. */
const ABOUT_A_USER = new Set(["creator", "chain"]);
/** On a repository: who has access. Null, not removed: null is "hidden from you", [] is "no one". */
const ACCESS = new Set(["grants", "teams"]);

/** `v` with what's about people taken out, for a stranger. */
export function forStranger(v: Json): Json {
  if (Array.isArray(v)) return v.map(forStranger);
  if (!isJsonObject(v)) return v;
  const delegation = "on_behalf_of" in v || "delegated_by" in v;
  const user = typeof v.login === "string";
  const repository = typeof v.full_name === "string" || "grants" in v;
  const out: JsonObject = {};
  for (const [k, x] of Object.entries(v)) {
    if (x === undefined) continue;
    if (PEOPLE.has(k)) continue;
    if (k === "chain" && (delegation || user)) continue;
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
 * `res` as a stranger may read it: a JSON answer under /api/ to a request with no credential
 * (no Authorization, no session cookie; or one that can't be read, which reads as no one) goes
 * through forStranger; anything else is `res` itself.
 */
export async function answerStranger(
  req: Request,
  env: Env,
  res: Response,
): Promise<Response> {
  const cred = credential(req, env);
  if (cred !== undefined && cred !== "invalid") return res;
  if (!new URL(req.url).pathname.startsWith("/api/")) return res;
  if (!(res.headers.get("content-type") ?? "").includes("application/json"))
    return res;
  if (res.status < 200 || res.status >= 300 || res.status === 204) return res;
  const scrubbed = JSON.stringify(forStranger(parseJson(await res.text())));
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(scrubbed, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
