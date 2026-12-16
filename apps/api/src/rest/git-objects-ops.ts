// GitHub's git database writes (@githost/rest/git-objects): POST git/blobs, trees, commits and tags,
// POST and PATCH git/refs, and GET git/commits/:sha. Each write is the core bucket's unit and a
// write's count, on the caller's seal; the Repo object decides.
//
// Subrequests: the caller (CALLER_CALLS), then rest's own (BOUNDS: the repository's row, the Repo).
import * as GitObjects from "@githost/rest/git-objects";
import {
  bodyOf,
  depsOf,
  READ_METER,
  type RestCall,
  WRITE_METER,
} from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/**
 * A blob's or a tree's body at most: about 4 MiB of content in Base64. Memory sets it: the body is
 * held as text, then as JSON, here and in the repository's object, and clients send blobs several at
 * a time, all to that one object of 128 MB.
 */
const OBJECT_BODY_BYTES = 6 * 1024 * 1024;

type What = "blobs" | "trees" | "commits" | "tags" | "refs";

const isWhat = (s: string | undefined): s is What =>
  s === "blobs" ||
  s === "trees" ||
  s === "commits" ||
  s === "tags" ||
  s === "refs";

/**
 * @route POST /api/v3/repos/:owner/:repo/git/blobs
 * @route POST /api/v3/repos/:owner/:repo/git/trees
 * @route POST /api/v3/repos/:owner/:repo/git/commits
 * @route POST /api/v3/repos/:owner/:repo/git/tags
 * @route POST /api/v3/repos/:owner/:repo/git/refs
 */
async function postGit(
  call: RestCall,
  owner: string,
  name: string,
  what: What,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const body = await (what === "blobs" || what === "trees"
    ? bodyOf(call.request, OBJECT_BODY_BYTES)
    : bodyOf(call.request));
  const post = {
    blobs: GitObjects.postBlob,
    trees: GitObjects.postTree,
    commits: GitObjects.postCommit,
    tags: GitObjects.postTag,
    refs: GitObjects.postRef,
  }[what];
  const made = await post(deps, owner, name, body);
  return json(made, 201, { Location: made.url });
}

/** @route PATCH /api/v3/repos/:owner/:repo/git/refs/* */
async function patchRef(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const body = await bodyOf(call.request);
  return json(await GitObjects.patchRef(deps, owner, name, ref, body));
}

/** @route GET /api/v3/repos/:owner/:repo/git/commits/:sha */
async function getGitCommit(
  call: RestCall,
  owner: string,
  name: string,
  sha: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await GitObjects.getGitCommit(deps, owner, name, sha));
}

export { getGitCommit, isWhat, OBJECT_BODY_BYTES, patchRef, postGit };
