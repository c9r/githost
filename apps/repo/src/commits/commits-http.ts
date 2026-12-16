// The commits aspect's handler: POST /commits, matched in its own table. can() once at the route
// (contents:write on the branch); CommitsOps does the rest.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { can } from "../repo/can.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as RecordOps from "../record/record-ops.ts";
import * as CommitsOps from "./commits-ops.ts";
import { COMMITS_ROUTES } from "./commits-routes.ts";
import type * as Commits from "./commits.ts";

const OID = /^[0-9a-f]{40}$/;
const enc = new TextEncoder();

/**
 * HEAD's branch as a short name (RefsSql.selectHead), for a commit that names none: the
 * repository's default branch when it has no branches yet.
 */
function headBranch(sql: SqlStorage, defaultBranch: string): string {
  return (
    RefsSql.selectHead(sql, defaultBranch)?.slice("refs/heads/".length) ??
    defaultBranch
  );
}

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

function oidOrNull(v: unknown, field: string): Repo.Oid | null | undefined {
  if (v === undefined || v === null) return v;
  if (typeof v === "string" && OID.test(v)) return v;
  return invalid(field + " must be a 40-hex object id or null");
}

function base64(v: string, field: string): Uint8Array {
  try {
    return Uint8Array.from(atob(v), (c) => c.charCodeAt(0));
  } catch {
    return invalid(field + " isn't base64");
  }
}

function parseEdit(v: unknown, i: number): Commits.Edit {
  const at = "edits[" + String(i) + "]";
  const o = Parse.record(v);
  const path = o["path"];
  if (typeof path !== "string") invalid(at + ".path must be a string");
  const given = [
    o["content"] !== undefined,
    o["contentBase64"] !== undefined,
    o["delete"] === true,
  ].filter(Boolean).length;
  if (given !== 1)
    invalid(
      at + " needs exactly one of content, contentBase64 or delete: true",
    );
  const text = o["content"];
  const b64 = o["contentBase64"];
  if (text !== undefined && typeof text !== "string")
    invalid(at + ".content must be a string");
  if (b64 !== undefined && typeof b64 !== "string")
    invalid(at + ".contentBase64 must be a string");
  const mode = o["mode"];
  if (mode !== undefined && mode !== 0o100644 && mode !== 0o100755)
    invalid(at + ".mode must be 33188 (0o100644) or 33261 (0o100755)");
  const baseOid = oidOrNull(o["base"], at + ".base");
  return {
    path,
    content:
      o["delete"] === true
        ? null
        : typeof text === "string"
          ? enc.encode(text)
          : base64(String(b64), at + ".contentBase64"),
    ...(mode !== undefined ? { mode } : {}),
    ...(baseOid !== undefined ? { base: baseOid } : {}),
  };
}

/** POST /commits's body; `head` names the branch when the body leaves it out (HEAD's branch). */
function parseCommit(body: unknown, head: () => string): Commits.Request {
  const b = Parse.record(body);
  const given = b["branch"];
  if (given !== undefined && (typeof given !== "string" || given === ""))
    invalid("branch must be a branch name");
  const branch = typeof given === "string" ? given : head();
  const list = b["edits"];
  if (!Array.isArray(list)) invalid("edits must be a list");
  const edits = list.map((e: unknown, i) => parseEdit(e, i));
  const from = Parse.optStr(b["from"], "from");
  const message = Parse.optStr(b["message"], "message");
  const [only] = edits;
  return {
    branch,
    expect: oidOrNull(b["expect"], "expect"),
    ...(from !== undefined ? { from } : {}),
    message:
      message ??
      "Edit " +
        (edits.length === 1 && only !== undefined
          ? only.path
          : String(edits.length) + " files") +
        "\n",
    edits,
  };
}

async function routeCommits(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(COMMITS_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const { context } = access;
  const req = parseCommit(await readBody(request), () =>
    headBranch(context.sql, context.entity.defaultBranch),
  );
  const answer = await can(access, "contents:write", {
    ref: "refs/heads/" + req.branch,
  });
  const committed = await CommitsOps.commitFiles(access, answer, req);
  // On the default branch, where the record reads: into it before this answers (RecordOps.settle).
  if (req.branch === context.entity.defaultBranch)
    await RecordOps.settle(access, Date.now());
  return json(committed, 201);
}

/** Whether this aspect takes the request (POST /commits); the rest of the segment is pulls'. */
function ownsCommitsPath(method: string, path: string): boolean {
  return method === "POST" && path === "/commits";
}

export { ownsCommitsPath, parseCommit, routeCommits };
