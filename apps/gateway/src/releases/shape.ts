// GitHub's release and release-asset JSON (REST responses and `release` webhook payloads).
// Pure: the Repo DO builds the event payload with these inside its transaction, the routes build
// responses with them. `origin` is the host's public origin, `full` the repository's owner/name.
import type { Kind } from "../directory/directory";
import type { AssetRow, Release } from "./store";

export interface Base {
  origin: string;
  full: string;
}

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();
const nodeId = (prefix: string, id: number | string) => btoa(`${prefix}_${id}`);
const urls = (b: Base) => ({
  origin: b.origin,
  api: `${b.origin}/api/v3/repos/${b.full}`,
  web: `${b.origin}/${b.full}`,
});

export function user(origin: string, login: string, kind: Kind) {
  return {
    login,
    id: 0,
    node_id: nodeId("U", login),
    type: kind === "agent" ? "Bot" : "User",
    site_admin: kind === "admin",
    url: `${origin}/api/v3/users/${login}`,
    html_url: `${origin}/${login}`,
    // Ours: agent or person, at a glance.
    kind,
  };
}

export function assetJson(base: Base, a: AssetRow, tag: string) {
  const b = urls(base);
  return {
    url: `${b.api}/releases/assets/${a.id}`,
    browser_download_url: `${b.web}/releases/download/${tag.split("/").map(encodeURIComponent).join("/")}/${encodeURIComponent(a.name)}`,
    id: a.id,
    node_id: nodeId("RA", a.id),
    name: a.name,
    label: a.label ?? "",
    state: a.state,
    content_type: a.contentType,
    size: a.size,
    download_count: a.downloads,
    created_at: iso(a.createdAt),
    updated_at: iso(a.updatedAt),
    uploader: user(b.origin, a.uploader, a.uploaderKind),
  };
}

export function releaseJson(base: Base, r: Release) {
  const b = urls(base);
  return {
    url: `${b.api}/releases/${r.id}`,
    html_url: `${b.web}/releases/tag/${r.tag}`,
    assets_url: `${b.api}/releases/${r.id}/assets`,
    upload_url: `${b.api}/releases/${r.id}/assets{?name,label}`,
    tarball_url: `${b.api}/tarball/${r.tag}`,
    zipball_url: `${b.api}/zipball/${r.tag}`,
    id: r.id,
    node_id: nodeId("RE", r.id),
    tag_name: r.tag,
    target_commitish: r.target,
    name: r.name,
    body: r.body,
    draft: r.draft !== 0,
    prerelease: r.prerelease !== 0,
    created_at: iso(r.createdAt),
    published_at: iso(r.publishedAt),
    author: user(b.origin, r.author, r.authorKind),
    // The first ASSETS_EMBEDDED (releases/store.ts); assets_total counts them all (githost's),
    // and assets_url pages through them.
    assets: r.assets.map((a) => assetJson(base, a, r.tag)),
    assets_total: r.assetsTotal,
  };
}
