// A repository's tags and refs as REST v3 gives them: the tag list, the git refs three ways, and an
// annotated tag object by its id. The Repo
// object decides who may read (contents:read; others not found): the refs come from its GET /refs
// on the caller's seal, the tag object from repo's code read on the caller's `code` claim.
//
// Pages are the system's: by cursor (the last ref's name), `per_page` at most 100 (MAX_LIMIT).
import type { CodeTagObject } from "@githost/engine/contract";
import { nodeId } from "@githost/github-shapes/ids";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { codeClient } from "@githost/repo/code-client";
import type { Val as RefVal } from "@githost/repo/refs";
import { list as listRefs } from "@githost/repo/refs-client";
import type { Deps } from "./deps.ts";
import { answered } from "./code.ts";
import { cursorOf, keyOf, spanOf, type Page, type PageQuery } from "./page.ts";

/** Each function's subrequests at most: the directory's name (1) and the Repo or code read (1). */
export const BOUNDS = {
  listTags: 2,
  getGitRefs: 3,
  getGitTag: 1,
} as const;

const TAGS = "refs/tags/";
const REFS = "refs/";
const HEX40 = /^[0-9a-f]{40}$/;

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** The repository by name, for its id and its node ids; 404 when there is none. */
async function repoOf(
  deps: Deps,
  owner: string,
  name: string,
): Promise<{ id: number; owner: string; name: string; api: string }> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return {
    id: d.id,
    owner,
    name,
    api:
      deps.origin +
      "/api/v3/repos/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(name),
  };
}

type Repo = Awaited<ReturnType<typeof repoOf>>;

/** A page of refs under `prefix`, from the cursor's name on. */
async function refsPage(
  deps: Deps,
  repo: Repo,
  prefix: string,
  q: PageQuery,
  descending = false,
): Promise<{ items: readonly RefVal[]; next: string | null }> {
  const { limit, skip } = spanOf(q);
  const after = keyOf(q, "name") ?? "";
  const page = await listRefs(deps.collab, repo.id, {
    prefix,
    after,
    descending,
    limit,
    skip,
  });
  const last = page.items.at(-1);
  return {
    items: page.items,
    next:
      page.next !== null && last !== undefined
        ? cursorOf("name", last.name)
        : null,
  };
}

/** GitHub's git ref: an annotated tag's points at the tag object, a lightweight one at its commit. */
export interface GitRef {
  readonly ref: string;
  readonly node_id: string;
  readonly url: string;
  readonly object: {
    readonly sha: string;
    readonly type: string;
    readonly url: string;
  };
}

/** A ref as GitHub gives it, at an object of `type`. */
export function gitRefOf(
  repo: Pick<Repo, "id" | "owner" | "name" | "api">,
  ref: string,
  sha: string,
  type: string,
): GitRef {
  return {
    ref,
    node_id: nodeId("Ref", repo, ref),
    url: repo.api + "/git/" + ref,
    object: {
      sha,
      type,
      url: repo.api + "/git/" + kindOf(type) + "/" + sha,
    },
  };
}

const refOut = (repo: Repo, r: RefVal): GitRef =>
  gitRefOf(repo, r.name, r.oid, r.peeled === null ? "commit" : "tag");

/** One of GitHub's tags list: the tag's name and the commit it names. */
export interface TagItem {
  readonly name: string;
  readonly commit: { readonly sha: string; readonly url: string };
  readonly zipball_url: string;
  readonly tarball_url: string;
  readonly node_id: string;
}

/** `GET /repos/:o/:r/tags`: the tags by name, descending, each with the commit it names (peeled). */
export async function listTags(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
): Promise<Page<TagItem>> {
  const repo = await repoOf(deps, owner, name);
  const page = await refsPage(deps, repo, TAGS, q, true);
  return {
    items: page.items.map((r) => {
      const tag = r.name.slice(TAGS.length);
      const sha = r.peeled ?? r.oid;
      return {
        name: tag,
        commit: { sha, url: repo.api + "/commits/" + sha },
        zipball_url: repo.api + "/zipball/" + tag,
        tarball_url: repo.api + "/tarball/" + tag,
        node_id: nodeId("Ref", repo, r.name),
      };
    }),
    next: page.next,
  };
}

/**
 * `rest` is the ref's name without `refs/`: `heads/main`, `tags/v1`. `git/refs[/<rest>]` (an exact
 * ref: that one object; else the refs starting with it, 404 for none), `git/matching-refs/<rest>`
 * (the refs starting with it, maybe none), `git/ref/<rest>` (that one ref, 404 for none). At most 2 Repo reads: the exact name, then the page under it.
 */
export async function getGitRefs(
  deps: Deps,
  owner: string,
  name: string,
  mode: "refs" | "matching" | "ref",
  rest: string,
  q: PageQuery,
): Promise<GitRef | Page<GitRef>> {
  const repo = await repoOf(deps, owner, name);
  const full = REFS + rest;
  if (mode !== "matching" && rest !== "") {
    const one = await listRefs(deps.collab, repo.id, {
      prefix: full,
      after: "",
      limit: 1,
    });
    const hit = one.items[0];
    if (hit !== undefined && hit.name === full) return refOut(repo, hit);
    if (mode === "ref") throw notFound();
  }
  // Else the refs whose names start with it, as main and GitHub's legacy git/refs answer.
  const page = await refsPage(deps, repo, full, q);
  if (mode === "refs" && rest !== "" && page.items.length === 0)
    throw notFound();
  return { items: page.items.map((r) => refOut(repo, r)), next: page.next };
}

/** GitHub's git tag object. */
export interface GitTag {
  readonly node_id: string;
  readonly tag: string;
  readonly sha: string;
  readonly url: string;
  readonly message: string;
  readonly tagger: {
    readonly name: string;
    readonly email: string;
    readonly date: string;
  } | null;
  readonly object: {
    readonly sha: string;
    readonly type: string;
    readonly url: string;
  };
  readonly verification: {
    readonly verified: false;
    readonly reason: "unsigned" | "unknown_key";
    readonly signature: string | null;
    readonly payload: null;
    readonly verified_at: null;
  };
}

/** The git URL kind of an object type. */
const kindOf = (type: string): string =>
  type === "tag"
    ? "tags"
    : type === "tree"
      ? "trees"
      : type === "blob"
        ? "blobs"
        : "commits";

/** `GET /repos/:o/:r/git/tags/:sha`: an annotated tag object; 404 unless `sha` is 40 hex and a tag. */
export async function getGitTag(
  deps: Deps,
  owner: string,
  name: string,
  sha: string,
): Promise<GitTag> {
  if (!HEX40.test(sha)) throw notFound();
  const t = answered<CodeTagObject>(
    await codeClient.read(await deps.code(), {
      repo: { owner, name },
      action: "gitTag",
      params: { sha },
    }),
  );
  return gitTagOf(
    deps.origin +
      "/api/v3/repos/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(name),
    t,
  );
}

/** A tag object as GitHub gives it, its URLs under `api`. */
export function gitTagOf(api: string, t: CodeTagObject): GitTag {
  return {
    node_id: "TAG_" + t.sha,
    tag: t.tag,
    sha: t.sha,
    url: api + "/git/tags/" + t.sha,
    message: t.message,
    tagger:
      t.tagger === null
        ? null
        : {
            name: t.tagger.name,
            email: t.tagger.email,
            date: new Date(t.tagger.at).toISOString().replace(/\.\d{3}Z$/, "Z"),
          },
    object: {
      sha: t.object.sha,
      type: t.object.type,
      url: api + "/git/" + kindOf(t.object.type) + "/" + t.object.sha,
    },
    verification: {
      verified: false,
      reason: t.signature === null ? "unsigned" : "unknown_key",
      signature: t.signature,
      payload: null,
      verified_at: null,
    },
  };
}
