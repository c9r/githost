// Provenance's own routes (docs/api/record.md "Provenance"), mounted under /api/v3 with the code reads:
//   GET  /repos/{o}/{r}/provenance/{sha}       one commit's provenance, without the commit (≤5 calls)
//   POST /repos/{o}/{r}/provenance/sessions    attach a session to commits ({commits ≤100, session}; ≤4 calls)
// Reading follows reading the commit (contents:read; outsiders 404). Attaching needs
// contents:write, and per commit the caller must be its pusher, the pusher's owner, or an admin.
import { codeJson, EngineError } from "../code/engine";
import { publicOrigin } from "../env";
import { ghFail as v3fail } from "../api/v3";
import { param } from "../api/param";
import { type Route, v3json } from "../v3mount";
import type { V3Ctx } from "../v3mount";
import { provenanceJson } from "./shape";
import { MAX_ATTACH } from "./store";
import { sessionError, validateSession } from "./session";

const HEX40 = /^[0-9a-f]{40}$/;

async function one(c: V3Ctx): Promise<Response> {
  const ref = param(c, "sha").replace(/^\/+|\/+$/g, "");
  if (ref === "") return v3fail(404, "Not Found");
  // One Repo DO call: resolve the ref and read the stored record together.
  const p = await c.stub.provenanceAt(ref);
  if (p.resolved === undefined)
    return v3fail(422, `No commit found for SHA: ${ref}`);
  let commits: ({ oid: string; sessions?: string[] } | null)[];
  try {
    commits = await codeJson(c.env, c.repo.key, "commits", p.state.packs, {
      oids: [p.resolved.oid],
    });
  } catch (e) {
    if (e instanceof EngineError)
      return v3fail(
        e.status === 404 ? 404 : 502,
        e.status === 404 ? "Not Found" : e.message,
      );
    throw e;
  }
  const x = commits[0] ?? null;
  if (x === null) return v3fail(422, `No commit found for SHA: ${ref}`);
  const api = `${publicOrigin(c.env, c.url)}/api/v3/repos/${c.repo.full}`;
  return v3json({
    sha: x.oid,
    commit_url: `${api}/commits/${x.oid}`,
    ...provenanceJson(p.row, x.sessions),
  });
}

async function attach(c: V3Ctx): Promise<Response> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return v3fail(400, "Problems parsing JSON");
  }
  const v: { commits?: unknown; session?: unknown } =
    typeof raw === "object" && raw !== null ? raw : {};
  const list: unknown[] | undefined = Array.isArray(v.commits)
    ? v.commits
    : undefined;
  if (
    list === undefined ||
    list.length === 0 ||
    !list.every(
      (o): o is string => typeof o === "string" && HEX40.test(o.toLowerCase()),
    )
  )
    return v3fail(422, "commits must be a non-empty list of full commit SHAs");
  if (list.length > MAX_ATTACH)
    return v3fail(422, `at most ${MAX_ATTACH} commits per request`);
  if (typeof v.session !== "string")
    return v3fail(422, "session must be a URL");
  const s = validateSession(v.session);
  if (!s.ok) return v3fail(422, sessionError(s.reason));
  const oids = [...new Set(list.map((o) => o.toLowerCase()))];
  const actor = { repo: c.repo.handle, ...c.auth.actor };
  const who = {
    id: c.auth.subject.id === 0 ? null : c.auth.subject.id,
    admin: c.can("members:admin"),
  };
  const r = await c.stub.attachSessions(actor, who, oids, s.href);
  if (!r.ok)
    return v3json(
      {
        message: r.message,
        commits: r.commits,
        documentation_url: `${publicOrigin(c.env, c.url)}/docs/api/record#provenance`,
      },
      r.status,
    );
  return v3json({ session: s.href, via: "api", commits: r.commits }, 201);
}

export const provenanceRoutes: Route[] = [
  {
    method: "POST",
    pattern: "/repos/:owner/:repo/provenance/sessions",
    action: "contents:write",
    handler: attach,
  },
  {
    method: "GET",
    pattern: "/repos/:owner/:repo/provenance/*sha",
    action: "contents:read",
    handler: one,
  },
];
