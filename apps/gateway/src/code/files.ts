// Commits made by githost on a caller's behalf: file edits on a branch, as one commit whose author,
// committer and pusher is the caller (Repo.commitFiles; program projects/platform/notebooks/
// conversations.md, "W as a product"). The board's debounced drag and the record's file edits call
// `POST /repos/{o}/{r}/files`; GitHub's `PUT` and `DELETE /repos/{o}/{r}/contents/{path}` are the
// same call for one file.
//
// Permission is a push's: pushCheck() (contents:write on that branch) and branch protection's push
// rules (a commit made here is a fast-forward with no merges). The write counts toward the rate
// limits like any write. A path-limited writer (auth/paths.ts) may change only the files its
// grants name, and only an admin, or a grant naming them, may change the hooks on the default branch:
// a push's rules, checked here on the edits' paths (auth/can.ts pathsWritable), with no extra call.
//
// Subrequests, besides authorize(): one Repo DO call (stateFor) and one commitFiles call. Inside the
// DO: one R2 put, plus one engine call when the tree mirror doesn't describe the tip, plus a delete
// and a put per lost race with a push (at most 5 tries).
import type { Authorized } from "../auth/authorize";
import { pathScopes, pathsWritable, protectionOf } from "../auth/can";
import {
  ghBody,
  ghError,
  ghFail,
  ghJson,
  routeRepo,
  type Route,
  type V3Ctx,
} from "../api/v3";
import { param } from "../api/param";
import { gitIdentity, noreplyHost } from "../accounts/git-identity";
import { pushCheck } from "../policy";
import { protectedPush } from "../pulls/push";
import type { Actor, CommitRequest, CommitResult, FileEdit } from "../repo";
import { ZERO_ID } from "../wire";

const R = "/repos/:owner/:repo";
const SHA = /^[0-9a-f]{40}$/;
const enc = new TextEncoder();

function b64(s: string): Uint8Array {
  let bin: string;
  try {
    bin = atob(s.replace(/\s+/g, ""));
  } catch {
    return ghFail(422, "content is not valid Base64");
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const sha = (v: unknown, what: string): string | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string" || !SHA.test(v))
    return ghFail(422, `${what} must be a 40-character commit or blob id`);
  return v;
};

const mode = (v: unknown): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (v === "100644" || v === 0o100644) return 0o100644;
  if (v === "100755" || v === 0o100755) return 0o100755;
  return ghFail(422, "mode must be 100644 or 100755");
};

/** The branch a write names (`branch`, plain or refs/heads/…), else the default branch. */
async function branchOf(
  c: V3Ctx,
  branch: unknown,
): Promise<{ ref: string; tip: string; head: string | null }> {
  if (branch !== undefined && (typeof branch !== "string" || branch === ""))
    ghFail(422, "branch must be a branch name");
  const name =
    typeof branch === "string" ? branch.replace(/^refs\/heads\//, "") : "";
  const named = name !== "" ? `refs/heads/${name}` : null;
  const s = await c.repo.stateFor([named]);
  const ref = named ?? s.head;
  if (ref === null) return ghFail(404, "Branch not found");
  return {
    ref,
    tip: s.refs.find((r) => r.name === ref)?.oid ?? ZERO_ID,
    head: s.head,
  };
}

/** A new branch's name and where it starts (`from`: a branch, plain or refs/heads/…, or a commit id), in one read. */
async function newBranchOf(
  c: V3Ctx,
  branch: unknown,
  from: unknown,
): Promise<{ ref: string; tip: string; from: string; head: string | null }> {
  if (typeof from !== "string" || from === "")
    return ghFail(422, "from must be a branch name or a commit id");
  if (typeof branch !== "string" || branch === "")
    return ghFail(422, "from needs branch: the new branch's name");
  const name = branch.replace(/^refs\/heads\//, "");
  const src = from.replace(/^refs\/heads\//, "");
  const ref = `refs/heads/${name}`;
  const isSha = SHA.test(src);
  const s = await c.repo.stateFor([
    ref,
    ...(isSha ? [] : [`refs/heads/${src}`]),
  ]);
  if (s.refs.some((r) => r.name === ref))
    ghFail(
      422,
      `${name} exists: commit to it with expect, or name a new branch`,
    );
  const at = isSha
    ? src
    : s.refs.find((r) => r.name === `refs/heads/${src}`)?.oid;
  if (at === undefined) return ghFail(404, `from: no branch ${src}`);
  return { ref, tip: ZERO_ID, from: at, head: s.head };
}

/**
 * A push's permission, path and protection checks for moving `ref` from `tip` to a new commit that
 * changes `paths`; `head` is the default branch.
 */
function mayCommit(
  c: V3Ctx,
  ref: string,
  tip: string,
  paths: string[],
  head: string | null,
): void {
  // The new commit isn't known yet; any non-zero id asks can() about an update, not a deletion.
  const d = pushCheck(
    { ref, new: "1".repeat(40) },
    c.auth as Authorized,
    "commit",
  );
  if (d.error !== null) ghFail(403, d.error);
  const auth = c.auth as Authorized;
  if (auth.policy !== null) {
    const p = pathsWritable(
      auth.subject,
      auth.policy,
      auth.role() ?? "read",
      paths,
      { complete: true, toDefault: ref === head },
    );
    if (!p.ok) ghFail(p.status, p.reason);
  }
  const rule = c.policy !== null ? protectionOf(c.policy, ref) : null;
  const refused =
    rule !== null
      ? protectedPush({ ref, old: tip, new: "1".repeat(40) }, rule, {
          ref,
          forced: false,
          merges: false,
        })
      : null;
  if (refused !== null) ghFail(422, refused);
}

const actorOf = (c: V3Ctx): Actor => ({
  repo: routeRepo(c).handle,
  ...c.actor,
});

async function commit(
  c: V3Ctx,
  req: CommitRequest,
  head: string | null,
): Promise<CommitResult> {
  mayCommit(
    c,
    req.ref,
    req.expect ?? ZERO_ID,
    req.edits.map((e) => e.path),
    head,
  );
  // A repository admin may change the push hooks here, as with git (pushhooks/write.ts), and so may
  // a path-limited writer: mayCommit held its edits to the paths its grants name.
  const auth = c.auth as Authorized;
  const admin = auth.role() === "admin";
  const hooksGranted =
    auth.policy !== null && pathScopes(auth.subject, auth.policy).length > 0;
  return c.repo.commitFiles(actorOf(c), { ...req, admin, hooksGranted });
}

const message = (v: unknown, fallback: string): string => {
  if (v === undefined) return fallback;
  if (typeof v !== "string" || v.trim() === "")
    return ghFail(422, "message must be a non-empty string");
  return v.endsWith("\n") ? v : `${v}\n`;
};

const commitOut = (c: V3Ctx, oid: string, tree: string, msg: string) => ({
  sha: oid,
  url: `${c.origin}/api/v3/repos/${routeRepo(c).owner}/${routeRepo(c).name}/git/commits/${oid}`,
  html_url: `${c.origin}/${routeRepo(c).owner}/${routeRepo(c).name}/commit/${oid}`,
  // What the Repo DO wrote (commitFiles): the actor's git identity.
  author: gitIdentity(
    { login: c.actor.name, id: c.actor.id },
    noreplyHost(c.env),
  ),
  committer: gitIdentity(
    { login: c.actor.name, id: c.actor.id },
    noreplyHost(c.env),
  ),
  tree: { sha: tree },
  message: msg,
});

/**
 * `POST /repos/{o}/{r}/files`: `{branch?, expect, message, edits: [{path, content | content_base64
 * | delete: true, mode?, base?}]}`. `expect` is the branch tip the caller read (null for the first
 * commit of an empty repository), optional when every edit gives its base. `base` is the blob the caller read at that path, null if it
 * didn't exist. With every edit's base given, the commit goes on whatever the tip is now, as long
 * as those files are unchanged. 201 `{commit, old, files: {path: blob}}`; 409 `{tip, conflicts:
 * [{path, sha}]}` with nothing written.
 */
async function postFiles(c: V3Ctx): Promise<Response> {
  const b = await ghBody(c.req);
  const listed = b.edits;
  if (!Array.isArray(listed) || listed.length === 0)
    return ghError(422, "edits must be a non-empty list");
  const edits: FileEdit[] = listed.map((e: unknown, i: number) => {
    if (typeof e !== "object" || e === null)
      return ghFail(422, `edits[${i}] must be an object`);
    const o = e as Record<string, unknown>;
    if (typeof o.path !== "string")
      return ghFail(422, `edits[${i}].path must be a string`);
    const supplied = [
      o.content !== undefined,
      o.content_base64 !== undefined,
      o.delete === true,
    ].filter(Boolean).length;
    if (supplied !== 1)
      return ghFail(
        422,
        `edits[${i}] needs exactly one of content, content_base64 or delete: true`,
      );
    if (o.content !== undefined && typeof o.content !== "string")
      return ghFail(422, `edits[${i}].content must be a string`);
    if (o.content_base64 !== undefined && typeof o.content_base64 !== "string")
      return ghFail(422, `edits[${i}].content_base64 must be a string`);
    const content =
      o.delete === true
        ? null
        : typeof o.content === "string"
          ? enc.encode(o.content)
          : b64(o.content_base64 as string);
    const base = sha(o.base, `edits[${i}].base`);
    const m = mode(o.mode);
    return {
      path: o.path,
      content,
      ...(m !== undefined ? { mode: m } : {}),
      ...(base !== undefined ? { base } : {}),
    };
  });
  // `from`: a new branch, `branch`, starting at a branch's tip or a commit, made by this commit.
  const start =
    b.from === undefined ? undefined : await newBranchOf(c, b.branch, b.from);
  const { ref, tip, head } = start ?? (await branchOf(c, b.branch));
  // With every edit's base given, the tip doesn't matter, so `expect` may be left out: the commit
  // goes on the tip now (the bases are checked against it).
  const based = edits.every((e) => e.base !== undefined);
  const expect =
    start !== undefined
      ? b.expect === undefined || b.expect === null
        ? null
        : ghFail(422, "a new branch has no tip: leave expect out (or null)")
      : b.expect === undefined && based
        ? tip === ZERO_ID
          ? null
          : tip
        : sha(b.expect, "expect");
  if (expect === undefined)
    return ghError(
      422,
      "expect must be the branch tip you read (null for an empty repository), or give every edit's base",
    );
  const [only] = edits;
  const msg = message(
    b.message,
    `Edit ${edits.length === 1 && only !== undefined ? only.path : `${edits.length} files`}\n`,
  );
  const r = await commit(
    c,
    {
      ref,
      expect,
      edits,
      message: msg,
      ...(start !== undefined ? { from: start.from } : {}),
    },
    head,
  );
  if ("ok" in r)
    return ghJson(
      {
        commit: commitOut(c, r.ok.commit, r.ok.tree, msg),
        old: r.ok.old,
        files: r.ok.blobs,
      },
      201,
    );
  return ghError(
    r.status,
    r.error,
    r.conflict !== undefined
      ? {
          tip: r.conflict.tip,
          conflicts: r.conflict.paths.map((p) => ({
            path: p.path,
            sha: p.blob,
          })),
        }
      : {},
  );
}

/** GitHub's content object for a file just written. */
const contentOut = (
  c: V3Ctx,
  path: string,
  blob: string,
  ref: string,
  size: number,
) => {
  const base = `${c.origin}/api/v3/repos/${routeRepo(c).owner}/${routeRepo(c).name}`;
  const branch = ref.replace(/^refs\/heads\//, "");
  return {
    name: path.split("/").pop(),
    path,
    sha: blob,
    size,
    type: "file",
    url: `${base}/contents/${path}?ref=${encodeURIComponent(branch)}`,
    html_url: `${c.origin}/${routeRepo(c).owner}/${routeRepo(c).name}/blob/${branch}/${path}`,
    git_url: `${base}/git/blobs/${blob}`,
    download_url: null,
  };
};

/**
 * GitHub's "create or update file contents": `PUT /repos/{o}/{r}/contents/{path}` with `{message,
 * content (Base64), sha?, branch?}`. `sha` is the blob being replaced, required when the file
 * exists. 201 created or 200 updated, `{content, commit}`.
 */
async function putContents(c: V3Ctx): Promise<Response> {
  const b = await ghBody(c.req);
  const path = param(c, "path");
  if (typeof b.message !== "string" || b.message.trim() === "")
    return ghError(422, 'Invalid request.\n\n"message" wasn\'t supplied.');
  if (typeof b.content !== "string")
    return ghError(422, 'Invalid request.\n\n"content" wasn\'t supplied.');
  const content = b64(b.content);
  const base = sha(b.sha, "sha") ?? null;
  const { ref, tip, head } = await branchOf(c, b.branch);
  const msg = message(b.message, "");
  const r = await commit(
    c,
    {
      ref,
      expect: tip === ZERO_ID ? null : tip,
      edits: [{ path, content, base }],
      message: msg,
    },
    head,
  );
  if ("ok" in r) {
    const blob = r.ok.blobs[path];
    if (blob === undefined) throw new Error(`commit wrote no blob for ${path}`);
    return ghJson(
      {
        content: contentOut(c, path, blob, ref, content.length),
        commit: commitOut(c, r.ok.commit, r.ok.tree, msg),
      },
      base !== null ? 200 : 201,
    );
  }
  const conflicted = (r.conflict?.paths.length ?? 0) > 0;
  if (conflicted && base === null)
    return ghError(422, 'Invalid request.\n\n"sha" wasn\'t supplied.');
  if (conflicted) return ghError(409, `${path} does not match ${base}`);
  return ghError(r.status, r.error);
}

/** GitHub's "delete a file": `DELETE /repos/{o}/{r}/contents/{path}` with `{message, sha, branch?}`. */
async function deleteContents(c: V3Ctx): Promise<Response> {
  const b = await ghBody(c.req);
  const path = param(c, "path");
  if (typeof b.message !== "string" || b.message.trim() === "")
    return ghError(422, 'Invalid request.\n\n"message" wasn\'t supplied.');
  const base = sha(b.sha, "sha");
  if (base === undefined || base === null)
    return ghError(422, 'Invalid request.\n\n"sha" wasn\'t supplied.');
  const { ref, tip, head } = await branchOf(c, b.branch);
  if (tip === ZERO_ID) return ghError(404, "Branch not found");
  const msg = message(b.message, "");
  const r = await commit(
    c,
    {
      ref,
      expect: tip,
      edits: [{ path, content: null, base }],
      message: msg,
    },
    head,
  );
  if ("ok" in r)
    return ghJson({
      content: null,
      commit: commitOut(c, r.ok.commit, r.ok.tree, msg),
    });
  if (r.conflict?.paths.some((p) => p.blob === null) === true)
    return ghError(404, "Not Found");
  if ((r.conflict?.paths.length ?? 0) > 0)
    return ghError(409, `${path} does not match ${base}`);
  return ghError(
    r.status === 422 && /no file/.test(r.error) ? 404 : r.status,
    r.error,
  );
}

export const fileRoutes: Route[] = [
  {
    method: "POST",
    pattern: `${R}/files`,
    action: "contents:write",
    handler: postFiles,
  },
  {
    method: "PUT",
    pattern: `${R}/contents/*path`,
    action: "contents:write",
    handler: putContents,
  },
  {
    method: "DELETE",
    pattern: `${R}/contents/*path`,
    action: "contents:write",
    handler: deleteContents,
  },
];
