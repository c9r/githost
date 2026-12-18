// GitHub's release and release asset JSON (docs/api/v3.md), for REST responses and the `release`
// webhook payload, from Repo's own values (apps/repo's Releases types). Ported from the gateway's
// releases/shape.ts.
import { repoHtmlUrl } from "./repos.ts";
import { iso } from "./time.ts";
import { simpleUser } from "./users.ts";
import type { Shaping } from "./people.ts";

/** The parts of Repo's Releases.AssetVal the asset shape reads. */
export interface AssetFacts {
  readonly assetId: number;
  readonly name: string;
  readonly label: string | null;
  readonly contentType: string;
  readonly bytes: number;
  readonly state: "uploading" | "uploaded";
  readonly uploader: { readonly accountId: number };
  readonly downloads: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** The parts of Repo's Releases.Val the release shape reads. */
export interface ReleaseFacts {
  readonly releaseId: number;
  readonly tag: string;
  readonly target: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly author: { readonly accountId: number };
  readonly assets: readonly AssetFacts[];
  readonly createdAt: number;
  readonly publishedAt: number | null;
}

/** GitHub's REST node_id for a release (`RE_<id>`) or an asset (`RA_<id>`), base64. */
const restNode = (prefix: "RE" | "RA", id: number): string =>
  btoa(prefix + "_" + id);

/** A release's node id, REST's and GraphQL's alike. */
export const releaseNodeId = (releaseId: number): string =>
  restNode("RE", releaseId);

const apiOf = (s: Shaping): string =>
  s.origin + "/api/v3/repos/" + s.repo.owner + "/" + s.repo.name;
const htmlOf = (s: Shaping): string =>
  repoHtmlUrl(s.origin, s.repo.owner, s.repo.name);

/**
 * An asset. One still uploading is GitHub's `starter` state, not yet downloadable; `uploaded` is.
 * `tag` is its release's, for the download URL.
 */
export function assetShape(s: Shaping, a: AssetFacts, tag: string) {
  return {
    url: apiOf(s) + "/releases/assets/" + a.assetId,
    browser_download_url:
      htmlOf(s) +
      "/releases/download/" +
      tag.split("/").map(encodeURIComponent).join("/") +
      "/" +
      encodeURIComponent(a.name),
    id: a.assetId,
    node_id: restNode("RA", a.assetId),
    name: a.name,
    label: a.label ?? "",
    state: a.state === "uploaded" ? "uploaded" : "starter",
    content_type: a.contentType,
    size: a.bytes,
    download_count: a.downloads,
    created_at: iso(a.createdAt),
    updated_at: iso(a.updatedAt),
    uploader: simpleUser(s.origin, s.people(a.uploader.accountId)),
  };
}

export function releaseShape(s: Shaping, r: ReleaseFacts) {
  const api = apiOf(s);
  return {
    url: api + "/releases/" + r.releaseId,
    html_url: htmlOf(s) + "/releases/tag/" + r.tag,
    assets_url: api + "/releases/" + r.releaseId + "/assets",
    upload_url: api + "/releases/" + r.releaseId + "/assets{?name,label}",
    tarball_url: api + "/tarball/" + r.tag,
    zipball_url: api + "/zipball/" + r.tag,
    id: r.releaseId,
    node_id: restNode("RE", r.releaseId),
    tag_name: r.tag,
    target_commitish: r.target,
    name: r.name,
    body: r.body,
    draft: r.draft,
    prerelease: r.prerelease,
    created_at: iso(r.createdAt),
    published_at: iso(r.publishedAt),
    author: simpleUser(s.origin, s.people(r.author.accountId)),
    assets: r.assets.map((a) => assetShape(s, a, r.tag)),
  };
}

/** The `release` webhook payload's own part (webhooks.ts adds repository and sender). */
/** `release`: `{action, changes?, release}`; `changes` (an edit's old values) on `edited` only. */
export const releasePayload = (
  s: Shaping,
  action: string,
  r: ReleaseFacts,
  changes?: unknown,
) => ({
  action,
  ...(changes !== undefined ? { changes } : {}),
  release: releaseShape(s, r),
});
