// The commits aspect's handlers: POST /commits and POST /commits/file, matched in its own table. can() once at the route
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
import * as CommitsSave from "./commits-save.ts";
import * as CommitsStage from "./commits-stage.ts";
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
    o["staged"] !== undefined,
  ].filter(Boolean).length;
  if (given !== 1)
    invalid(
      at +
        " needs exactly one of content, contentBase64, staged or delete: true",
    );
  const staged = o["staged"];
  if (
    staged !== undefined &&
    (typeof staged !== "string" || !/^[0-9a-f-]{36}$/.test(staged))
  )
    invalid(at + ".staged must be an uploaded file's id");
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
      o["delete"] === true || typeof staged === "string"
        ? null
        : typeof text === "string"
          ? enc.encode(text)
          : base64(String(b64), at + ".contentBase64"),
    ...(mode !== undefined ? { mode } : {}),
    ...(baseOid !== undefined ? { base: baseOid } : {}),
    ...(typeof staged === "string" ? { staged } : {}),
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

/** POST /commits/file's body. */
function parseSave(body: unknown): Commits.Save {
  const b = Parse.record(body);
  const str = (k: string): string => {
    const v = b[k];
    return typeof v === "string" && v !== ""
      ? v
      : invalid(k + " must be a non-empty string");
  };
  const from = Parse.optStr(b["from"], "from");
  const was = Parse.optStr(b["was"], "was");
  const base = oidOrNull(b["base"], "base");
  if (base === undefined)
    return invalid("base must be the blob the editor opened, or null");
  const b64 = b["contentBase64"];
  if (typeof b64 !== "string") return invalid("contentBase64 must be a string");
  const content = base64(b64, "contentBase64");
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    invalid("contentBase64 must be UTF-8 text");
  }
  if (was !== undefined && base === null)
    invalid("was needs base, the blob it was opened at");
  return {
    branch: str("branch"),
    ...(from !== undefined ? { from } : {}),
    path: str("path"),
    ...(was !== undefined ? { was } : {}),
    base,
    content,
    message: str("message"),
  };
}

async function routeSave(
  access: Repo.ContextAccess,
  request: Request,
): Promise<Response> {
  const { context } = access;
  const req = parseSave(await readBody(request));
  const answer = await can(access, "contents:write", {
    ref: "refs/heads/" + req.branch,
  });
  const saved = await CommitsSave.saveFile(access, answer, req);
  if (saved.saved && req.branch === context.entity.defaultBranch)
    await RecordOps.settle(access, Date.now());
  return json(saved);
}

async function routeCommits(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(COMMITS_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  if (route.path === "/commits/file") return routeSave(access, request);
  const { context } = access;
  if (route.path.startsWith("/commits/staged")) {
    const b = Parse.record(await readBody(request));
    const branch = b["branch"];
    if (typeof branch !== "string" || branch === "")
      invalid("branch must be a branch name");
    const answer = await can(access, "contents:write", {
      ref: "refs/heads/" + branch,
    });
    if (route.path === "/commits/staged")
      return json(
        await CommitsStage.stage(context, answer, Number(b["size"])),
        201,
      );
    const blob = b["blob"];
    if (typeof blob !== "string") invalid("blob must be an object id");
    // Secret scanning found githost's tokens as RepoService streamed it: refused, its receive ended.
    const leaked = b["leaked"];
    if (Array.isArray(leaked) && leaked.length > 0)
      throw await CommitsStage.refuseLeaked(
        access,
        answer,
        url.pathname.slice("/commits/staged/".length),
        leaked,
        b["more"] === true,
      );
    CommitsStage.stored(
      context,
      answer,
      url.pathname.slice("/commits/staged/".length),
      blob,
    );
    return json({ ok: true });
  }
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

/** Whether this aspect takes the request; the rest of the segment is pulls'. */
function ownsCommitsPath(method: string, path: string): boolean {
  return (
    method === "POST" &&
    (path === "/commits" ||
      path === "/commits/file" ||
      path === "/commits/staged" ||
      /^\/commits\/staged\/[0-9a-f-]{36}$/.test(path))
  );
}

export { ownsCommitsPath, parseCommit, routeCommits };
