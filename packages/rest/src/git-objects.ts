// GitHub's git database writes as REST v3 takes them: a blob, tree, commit or tag made from its
// parts, a ref created or moved, and a commit read as a git object. Octokit's createCommitOnBranch
// helpers, release tools and most bots write this way: blobs, a tree over the branch's, a commit,
// then the ref. The Repo object decides (contents:write; the ref is judged as a push of it).
import type { CodeActions, CodeGitTree } from "@githost/engine/contract";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { codeClient } from "@githost/repo/code-client";
import type {
  Ask,
  Made,
  MakeObject,
  Pointed,
  Who,
} from "@githost/repo/objects";
import * as ObjectsClient from "@githost/repo/objects-client";
import { type Body, flag, invalid, oneOf, record, text } from "./body.ts";
import { answered } from "./code.ts";
import type { Deps } from "./deps.ts";
import { type GitRef, type GitTag, gitRefOf, gitTagOf } from "./tags.ts";

/** Each function's subrequests at most: the directory's name (1) and the Repo's call (1). */
export const BOUNDS = {
  postBlob: 2,
  postTree: 2,
  postCommit: 2,
  postTag: 2,
  postRef: 2,
  patchRef: 2,
  getGitCommit: 1,
} as const;

const HEX40 = /^[0-9a-f]{40}$/i;
const MODES = ["100644", "100755", "040000", "160000", "120000"] as const;
const TYPES = ["blob", "tree", "commit"] as const;
/** A tree entry's type by its mode, as git's. */
const TYPE_OF: Readonly<
  Record<(typeof MODES)[number], (typeof TYPES)[number]>
> = {
  "100644": "blob",
  "100755": "blob",
  "120000": "blob",
  "040000": "tree",
  "160000": "commit",
};

const unsupplied = (field: string): HttpError =>
  invalid('Invalid request.\n\n"' + field + "\" wasn't supplied.");

function needed(b: Body, key: string): string {
  const v = text(b, key);
  if (v === undefined) throw unsupplied(key);
  return v;
}

function sha(v: string, field: string): string {
  if (HEX40.test(v)) return v.toLowerCase();
  throw invalid(
    "The " +
      field +
      " parameter must be exactly 40 characters and contain only [0-9a-f].",
  );
}

/**
 * `{name, email, date?}`: the date's own zone kept, as git keeps it, UTC when it names none. The
 * time is now without one.
 */
function whoOf(b: Body, key: string): Who | undefined {
  const w = record(b, key);
  if (w === undefined) return undefined;
  const name = text(w, "name");
  const email = text(w, "email");
  if (name === undefined) throw unsupplied(key + ".name");
  if (email === undefined) throw unsupplied(key + ".email");
  const date = text(w, "date");
  if (date === undefined) return { name, email };
  const ms = Date.parse(date);
  if (Number.isNaN(ms))
    throw invalid(key + ".date must be an ISO 8601 timestamp");
  const zone = /T.*([+-])(\d{2}):?(\d{2})$/.exec(date);
  const offset =
    zone === null
      ? 0
      : (zone[1] === "-" ? -1 : 1) *
        (Number(zone[2]) * 3600 + Number(zone[3]) * 60);
  return { name, email, time: Math.floor(ms / 1000), offset };
}

type Entry = Extract<MakeObject, { kind: "tree" }>["entries"][number];

/** One `tree` entry: `sha` or `content`, or `sha: null` to take the path out of `base_tree`. */
function entryOf(v: unknown): Entry {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw invalid("tree must be a list of objects");
  const e: Body = { ...v };
  const path = needed(e, "path");
  const content = text(e, "content");
  if (e["sha"] === null && content === undefined) return { path };
  const mode = oneOf(e, "mode", MODES);
  if (mode === undefined) throw unsupplied("tree.mode");
  const type = oneOf(e, "type", TYPES);
  if (type !== undefined && type !== TYPE_OF[mode])
    throw invalid("tree.type " + type + " doesn't fit mode " + mode);
  const id = text(e, "sha");
  if ((id === undefined) === (content === undefined))
    throw invalid(
      "Must supply either tree.sha or tree.content for " + path + ", not both",
    );
  return id === undefined
    ? { path, mode, content }
    : { path, mode, sha: sha(id, "tree.sha") };
}

const iso = (ms: number): string =>
  new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

interface At {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
  readonly api: string;
  readonly html: string;
}

function linksOf(deps: Deps, owner: string, name: string) {
  const repo = encodeURIComponent(owner) + "/" + encodeURIComponent(name);
  return {
    api: deps.origin + "/api/v3/repos/" + repo,
    html: deps.origin + "/" + repo,
  };
}

/** The repository a signed-in caller writes to; the Repo object decides whether they may. */
async function at(deps: Deps, owner: string, name: string): Promise<At> {
  if (deps.viewer === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return { id: d.id, owner, name, ...linksOf(deps, owner, name) };
}

const make = (deps: Deps, repo: At, object: Ask): Promise<Made> =>
  ObjectsClient.make(deps.collab, repo.id, { object, api: repo.api });

type EngineCommit = Omit<
  CodeActions["commit"]["answer"],
  "stats" | "files" | "filesTruncated" | "totalFiles" | "totalFilesCapped"
>;

/** A commit as GitHub's git database gives it: the object alone, with no account or files. */
function commitShape(
  links: { readonly api: string; readonly html: string },
  c: Pick<
    EngineCommit,
    "oid" | "tree" | "parents" | "author" | "committer" | "message"
  >,
) {
  const person = (s: EngineCommit["author"]) => ({
    name: s.name,
    email: s.email,
    date: iso(s.at),
  });
  return {
    sha: c.oid,
    node_id: c.oid,
    url: links.api + "/git/commits/" + c.oid,
    html_url: links.html + "/commit/" + c.oid,
    author: person(c.author),
    committer: person(c.committer),
    tree: { sha: c.tree, url: links.api + "/git/trees/" + c.tree },
    message: c.message.replace(/\n$/, ""),
    parents: c.parents.map((p) => ({
      sha: p,
      url: links.api + "/git/commits/" + p,
      html_url: links.html + "/commit/" + p,
    })),
    verification: {
      verified: false,
      reason: "unsigned",
      signature: null,
      payload: null,
      verified_at: null,
    },
  };
}
export type GitCommit = ReturnType<typeof commitShape>;

/** `POST /repos/:o/:r/git/blobs {content, encoding?}`: encoding is utf-8 unless it's base64. */
export async function postBlob(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
): Promise<{ readonly url: string; readonly sha: string }> {
  const content = needed(b, "content");
  const encoding = oneOf(b, "encoding", ["utf-8", "base64"]) ?? "utf-8";
  const repo = await at(deps, owner, name);
  const made = await make(deps, repo, { kind: "blob", content, encoding });
  return { url: repo.api + "/git/blobs/" + made.oid, sha: made.oid };
}

/** `POST /repos/:o/:r/git/trees {tree, base_tree?}`: the tree as GET git/trees/:sha lists it. */
export async function postTree(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
): Promise<CodeGitTree> {
  const list = b["tree"];
  if (!Array.isArray(list)) throw unsupplied("tree");
  const base = text(b, "base_tree");
  const entries = list.map(entryOf);
  const repo = await at(deps, owner, name);
  const made = await make(deps, repo, {
    kind: "tree",
    base: base === undefined ? null : sha(base, "base_tree"),
    entries,
  });
  // The engine's git/trees body, as gitTree answers it.
  return made.value as CodeGitTree;
}

/**
 * `POST /repos/:o/:r/git/commits {message, tree, parents?, author?, committer?, signature?}`: the
 * author is the caller unless it's given, and the committer the author. No ref moves.
 */
export async function postCommit(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
): Promise<GitCommit> {
  const message = needed(b, "message");
  const tree = sha(needed(b, "tree"), "tree");
  const given = b["parents"] ?? [];
  // One parent as a bare string is taken too, as GitHub's does.
  const parents = (Array.isArray(given) ? given : [given]).map((p: unknown) => {
    if (typeof p !== "string") throw invalid("parents must be a list of SHAs");
    return sha(p, "parents");
  });
  const author = whoOf(b, "author");
  const committer = whoOf(b, "committer");
  const signature = text(b, "signature");
  const repo = await at(deps, owner, name);
  const made = await make(deps, repo, {
    kind: "commit",
    tree,
    parents,
    author,
    committer,
    message,
    signature,
  });
  return commitShape(repo, made.value as EngineCommit);
}

/** `GET /repos/:o/:r/git/commits/:sha`: a commit by its id as a git object; 404 for anything else. */
export async function getGitCommit(
  deps: Deps,
  owner: string,
  name: string,
  id: string,
): Promise<GitCommit> {
  if (!HEX40.test(id))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const c = answered<CodeActions["commit"]["answer"]>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "commit",
      params: { oid: id.toLowerCase() },
    }),
  );
  return commitShape(linksOf(deps, owner, name), c);
}

/**
 * `POST /repos/:o/:r/git/tags {tag, message, object, type, tagger?}`: an annotated tag's object.
 * `refs/tags/<tag>` is a POST git/refs of its own, as on GitHub.
 */
export async function postTag(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
): Promise<GitTag> {
  const tag = needed(b, "tag");
  const message = needed(b, "message");
  const object = sha(needed(b, "object"), "object");
  const target = oneOf(b, "type", ["commit", "tree", "blob", "tag"]);
  if (target === undefined) throw unsupplied("type");
  const tagger = whoOf(b, "tagger");
  const repo = await at(deps, owner, name);
  const made = await make(deps, repo, {
    kind: "tag",
    tag,
    object,
    target,
    tagger,
    message,
  });
  return gitTagOf(repo.api, made.value as Parameters<typeof gitTagOf>[1]);
}

const pointed = (repo: At, p: Pointed): GitRef =>
  gitRefOf(repo, p.ref, p.oid, p.kind);

/** `POST /repos/:o/:r/git/refs {ref, sha}`: a new branch, tag or other ref at an object stored here. */
export async function postRef(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
): Promise<GitRef> {
  const ref = needed(b, "ref");
  const oid = sha(needed(b, "sha"), "sha");
  const repo = await at(deps, owner, name);
  return pointed(
    repo,
    await ObjectsClient.point(deps.collab, repo.id, {
      ref,
      oid,
      create: true,
      force: false,
    }),
  );
}

/**
 * `PATCH /repos/:o/:r/git/refs/*ref {sha, force?}`: an existing ref moved. Without `force`, only to a
 * commit that has the ref's as an ancestor.
 */
export async function patchRef(
  deps: Deps,
  owner: string,
  name: string,
  ref: string,
  b: Body,
): Promise<GitRef> {
  const oid = sha(needed(b, "sha"), "sha");
  const force = flag(b, "force") ?? false;
  const repo = await at(deps, owner, name);
  return pointed(
    repo,
    await ObjectsClient.point(deps.collab, repo.id, {
      ref: "refs/" + ref,
      oid,
      create: false,
      force,
    }),
  );
}
