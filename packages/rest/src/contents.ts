// Commits githost makes on the caller's behalf, as REST v3 takes them: `POST /repos/:o/:r/files`
// (edits on a branch as one commit), and GitHub's `PUT` and `DELETE /repos/:o/:r/contents/*path`,
// the same call for one file. The Repo object's POST /commits (commits-ops.ts) decides the rest:
// can() contents:write on the branch with its protection and path grants, the edit and size caps,
// the path rules, the tip's compare-and-swap and each edit's base.
//
// Here: the body's GitHub shapes (snake_case, Base64, modes as strings), and the refusals GitHub
// gives that the Repo's answers carry the facts for (a file that exists but no sha: 422; a delete of
// a file that isn't there: 404).
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as CommitsClient from "@githost/repo/commits-client";
import type * as Commits from "@githost/repo/commits";
import { invalid, type Body } from "./body.ts";
import type { Deps } from "./deps.ts";
import { notFound, credentialed } from "./names.ts";

/** Each function's subrequests at most: the repository's row, then the Repo's commit. */
export const BOUNDS = {
  postFiles: 2,
  putContents: 2,
  deleteContents: 2,
} as const;

const OID = /^[0-9a-f]{40}$/;
const enc = new TextEncoder();

/** GitHub's 422 for a field the body leaves out. */
const unsupplied = (field: string): HttpError =>
  invalid('Invalid request.\n\n"' + field + "\" wasn't supplied.");

/** Base64 as GitHub takes it (whitespace and line breaks allowed), else 422. */
function base64(s: string, field: string): Uint8Array {
  let bin: string;
  try {
    bin = atob(s.replace(/\s+/g, ""));
  } catch {
    throw invalid(field + " is not valid Base64");
  }
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** A 40-hex id, null, or absent; 422 for anything else. */
function oid(v: unknown, field: string): string | null | undefined {
  if (v === undefined || v === null) return v;
  if (typeof v === "string" && OID.test(v)) return v;
  throw invalid(field + " must be a 40-character commit or blob id");
}

/** `100644` or `100755`, as a string or a number; absent keeps the file's mode. */
function modeOf(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (v === "100644" || v === 0o100644) return 0o100644;
  if (v === "100755" || v === 0o100755) return 0o100755;
  throw invalid(field + " must be 100644 or 100755");
}

/** A branch name, plain or `refs/heads/…`; absent: the default branch. */
function branchOf(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v === "")
    throw invalid(field + " must be a branch name");
  return v.replace(/^refs\/heads\//, "");
}

/** A commit message, ending in a newline; absent: `fallback`. */
function messageOf(
  v: unknown,
  fallback: string | undefined,
): string | undefined {
  if (v === undefined) return fallback;
  if (typeof v !== "string" || v.trim() === "")
    throw invalid("message must be a non-empty string");
  return v.endsWith("\n") ? v : v + "\n";
}

function editOf(v: unknown, i: number): CommitsClient.CommitFileEdit {
  const at = "edits[" + String(i) + "]";
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw invalid(at + " must be an object");
  const o: Readonly<Record<string, unknown>> = { ...v };
  const path = o["path"];
  if (typeof path !== "string") throw invalid(at + ".path must be a string");
  const text = o["content"];
  const b64 = o["content_base64"];
  const given = [text !== undefined, b64 !== undefined, o["delete"] === true];
  if (given.filter(Boolean).length !== 1)
    throw invalid(
      at + " needs exactly one of content, content_base64 or delete: true",
    );
  if (text !== undefined && typeof text !== "string")
    throw invalid(at + ".content must be a string");
  if (b64 !== undefined && typeof b64 !== "string")
    throw invalid(at + ".content_base64 must be a string");
  const base = oid(o["base"], at + ".base");
  const mode = modeOf(o["mode"], at + ".mode");
  return {
    path,
    content:
      typeof text === "string"
        ? enc.encode(text)
        : typeof b64 === "string"
          ? base64(b64, at + ".content_base64")
          : null,
    ...(base !== undefined ? { base } : {}),
    ...(mode !== undefined ? { mode } : {}),
  };
}

/** The repository's id by name; 404 when there is none (the Repo decides who may write). */
async function repoIdOf(
  deps: Deps,
  owner: string,
  name: string,
): Promise<number> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d.id;
}

/** The commit as GitHub's file APIs name it. */
function commitShape(
  deps: Deps,
  owner: string,
  name: string,
  done: Commits.Committed,
  /** The commit's message; undefined for a tip githost didn't make now, whose message isn't read. */
  message: string | undefined,
) {
  const at = deps.origin + "/api/v3/repos/" + owner + "/" + name;
  return {
    sha: done.commit,
    url: at + "/git/commits/" + done.commit,
    html_url: deps.origin + "/" + owner + "/" + name + "/commit/" + done.commit,
    tree: { sha: done.tree },
    ...(message === undefined ? {} : { message }),
  };
}

/** The Repo's refusal of `e` as an HttpError, else `e` thrown on. */
const refusal = (e: unknown): HttpError | undefined =>
  e instanceof HttpError ? e : undefined;

/**
 * `POST /repos/:o/:r/files {branch?, from?, expect?, message?, edits: [{path, content |
 * content_base64 | delete: true, mode?, base?}]}`: one commit by the caller. `expect` is the tip
 * read (null: an empty repository), needed unless every edit gives its base; `from` starts
 * `branch`, which must not exist, at a branch or commit, and takes no expect. 201 `{commit, old,
 * files: {path: blob}}`; 200 with `already: true` and the tip when every file was already as asked
 * (nothing written); 409 naming the files changed since their base. 2 calls.
 */
export async function postFiles(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  credentialed(deps);
  const listed = b["edits"];
  if (!Array.isArray(listed) || listed.length === 0)
    throw invalid("edits must be a non-empty list");
  const edits = listed.map((e: unknown, i) => editOf(e, i));
  const branch = branchOf(b["branch"], "branch");
  const from = b["from"];
  if (from !== undefined && (typeof from !== "string" || from === ""))
    throw invalid("from must be a branch name or a commit id");
  if (from !== undefined && branch === undefined)
    throw invalid("from needs branch: the new branch's name");
  const expect = oid(b["expect"], "expect");
  if (from !== undefined && expect !== undefined && expect !== null)
    throw invalid("a new branch has no tip: leave expect out (or null)");
  const based = edits.every((e) => e.base !== undefined);
  if (from === undefined && expect === undefined && !based)
    throw invalid(
      "expect must be the branch tip you read (null for an empty repository), or give every edit's base",
    );
  const [only] = edits;
  const message =
    messageOf(
      b["message"],
      "Edit " +
        (edits.length === 1 && only !== undefined
          ? only.path
          : String(edits.length) + " files") +
        "\n",
    ) ?? "";
  const repoId = await repoIdOf(deps, owner, name);
  const done = await CommitsClient.commitFiles(deps.collab, repoId, {
    ...(branch !== undefined ? { branch } : {}),
    ...(typeof from === "string"
      ? { from: from.replace(/^refs\/heads\//, "") }
      : {}),
    ...(from === undefined && expect !== undefined ? { expect } : {}),
    message,
    edits,
  });
  // Every file already as asked (a retry whose first try landed): the tip as it is, which may be
  // another's commit with its own message, so none is named; nothing was written, so 200.
  if (done.already === true)
    return {
      status: 200,
      body: {
        commit: commitShape(deps, owner, name, done, undefined),
        old: done.old,
        files: done.blobs,
        already: true,
      },
    };
  return {
    status: 201,
    body: {
      commit: commitShape(deps, owner, name, done, message),
      old: done.old,
      files: done.blobs,
    },
  };
}

/** GitHub's content object for a file just written. */
function contentShape(
  deps: Deps,
  owner: string,
  name: string,
  path: string,
  blob: string,
  branch: string | undefined,
  size: number,
) {
  const at = deps.origin + "/api/v3/repos/" + owner + "/" + name;
  const q = branch === undefined ? "" : "?ref=" + encodeURIComponent(branch);
  return {
    name: path.split("/").pop() ?? path,
    path,
    sha: blob,
    size,
    type: "file",
    url: at + "/contents/" + path + q,
    html_url:
      deps.origin +
      "/" +
      owner +
      "/" +
      name +
      "/blob/" +
      (branch ?? "HEAD") +
      "/" +
      path,
    git_url: at + "/git/blobs/" + blob,
    download_url: null,
  };
}

/**
 * GitHub's "create or update file contents": `PUT /repos/:o/:r/contents/*path {message, content
 * (Base64), sha?, branch?}`. `sha` is the blob replaced, required when the file exists (422);
 * another file there than `sha` is a 409. 201 created or 200 updated, `{content, commit}`. 2 calls.
 */
export async function putContents(
  deps: Deps,
  owner: string,
  name: string,
  path: string,
  b: Body,
): Promise<{ readonly status: 200 | 201; readonly body: unknown }> {
  credentialed(deps);
  if (typeof b["message"] !== "string" || b["message"].trim() === "")
    throw unsupplied("message");
  if (typeof b["content"] !== "string") throw unsupplied("content");
  const content = base64(b["content"], "content");
  const base = oid(b["sha"], "sha") ?? null;
  const branch = branchOf(b["branch"], "branch");
  const message = messageOf(b["message"], undefined) ?? "";
  const repoId = await repoIdOf(deps, owner, name);
  let done: Commits.Committed;
  try {
    done = await CommitsClient.commitFiles(deps.collab, repoId, {
      ...(branch !== undefined ? { branch } : {}),
      message,
      edits: [{ path, content, base }],
    });
  } catch (e) {
    const r = refusal(e);
    if (r?.status === 409 && (r.type === "changed" || r.type === "gone"))
      throw base === null
        ? unsupplied("sha")
        : new HttpError({
            status: 409,
            type: "conflict",
            message: path + " does not match " + base,
          });
    throw e;
  }
  // The file already as asked, its base stale (commitFiles' `already`): GitHub compares no content,
  // so it's the refusal a different file there would get, and nothing was written.
  if (done.already === true)
    throw base === null
      ? unsupplied("sha")
      : new HttpError({
          status: 409,
          type: "conflict",
          message: path + " does not match " + base,
        });
  const blob = done.blobs[path];
  if (blob === undefined)
    throw new Error("the commit wrote no blob for " + path);
  return {
    status: base !== null ? 200 : 201,
    body: {
      content: contentShape(
        deps,
        owner,
        name,
        path,
        blob,
        branch,
        content.length,
      ),
      commit: commitShape(deps, owner, name, done, message),
    },
  };
}

/**
 * GitHub's "delete a file": `DELETE /repos/:o/:r/contents/*path {message, sha, branch?}`. 422
 * without sha; 404 for a branch with no tip or a file that isn't there; 409 when the file there
 * isn't `sha`. 200 `{content: null, commit}`. 2 calls.
 */
export async function deleteContents(
  deps: Deps,
  owner: string,
  name: string,
  path: string,
  b: Body,
) {
  credentialed(deps);
  if (typeof b["message"] !== "string" || b["message"].trim() === "")
    throw unsupplied("message");
  const base = oid(b["sha"], "sha");
  if (base === undefined || base === null) throw unsupplied("sha");
  const branch = branchOf(b["branch"], "branch");
  const message = messageOf(b["message"], undefined) ?? "";
  const repoId = await repoIdOf(deps, owner, name);
  let done: Commits.Committed;
  try {
    done = await CommitsClient.commitFiles(deps.collab, repoId, {
      ...(branch !== undefined ? { branch } : {}),
      message,
      edits: [{ path, content: null, base }],
    });
  } catch (e) {
    const r = refusal(e);
    if (r?.status === 409 && r.type === "gone") throw notFound();
    if (r?.status === 409 && r.type === "changed")
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: path + " does not match " + base,
      });
    throw e;
  }
  return {
    content: null,
    commit: commitShape(deps, owner, name, done, message),
  };
}
