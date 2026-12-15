// The release pages' reads on repo's releases client: a page of releases (newest first, drafts to
// a writer) and one release by its tag, each with its author named, its notes rendered by one
// /code markdown batch (lib/repo/collab.ts bodies), and its uploaded assets linked to web's
// download route (releases/download/<tag>/<name>, which streams through RepoService).
//
// Bounds, in subrequests, after the repository (2):
// - readReleases: the page (1), then together the people (1) and the notes (3 at most): 5.
// - readRelease: the release (1), then together the people (1), the notes (3 at most) and the
//   tag's commit (1): 6.
// - downloadRelease: the release (1), then RepoService's stream (1): 2.

import * as ReleasesClient from "@githost/repo/releases-client";
import { downloadAsset } from "@githost/repo/releases-download-client";
import type * as Releases from "@githost/repo/releases";
import { HttpError } from "@githost/lib/http-error";
import type { Kind } from "../api";
import { bodyOf } from "../code/shape";
import { releasesPath } from "../format";
import type { Services } from "../services/request";
import { bodies, onRepo, people, type People } from "./collab";
import type { FoundRepo } from "./page";

/** Releases a page lists. */
export const RELEASES_LISTED = 10;

/** An asset as the pages list it. */
export interface ReleaseAsset {
  readonly id: number;
  readonly name: string;
  readonly label: string | null;
  readonly bytes: number;
  /** web's download route for it. */
  readonly href: string;
  /** Still uploading: not yet downloadable. Repo answers these only to a caller who may write. */
  readonly uploading: boolean;
}

/** A release as the pages draw it. */
export interface ReleaseRow {
  readonly id: number;
  readonly tag: string;
  readonly name: string | null;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly author: { readonly login: string; readonly kind: Kind };
  readonly createdAt: number;
  readonly publishedAt: number | null;
  /** The notes as HTML; undefined where there are none or the render didn't take them. */
  readonly bodyHtml: string | undefined;
  readonly body: string | null;
  readonly assets: readonly ReleaseAsset[];
}

/** A page of releases; `next` is the `before` of the next page, or null on the last. */
export interface ReleasesPage {
  readonly items: readonly ReleaseRow[];
  readonly next: string | null;
  /** The latest release's id (GitHub's "Latest"), on this page or not; null for none. */
  readonly latest: number | null;
}

/** The download route of an asset: GitHub's browser_download_url, on web. */
export const downloadPath = (repo: string, tag: string, name: string): string =>
  `${releasesPath(repo)}/download/${tag.split("/").map(encodeURIComponent).join("/")}/${encodeURIComponent(name)}`;

function rowOf(
  full: string,
  r: Releases.Val,
  who: People,
  html: string | undefined,
): ReleaseRow {
  const author = who(r.author.accountId);
  return {
    id: r.releaseId,
    tag: r.tag,
    name: r.name,
    draft: r.draft,
    prerelease: r.prerelease,
    author: {
      login: author.login,
      kind: author.type === "Bot" ? "agent" : "user",
    },
    createdAt: r.createdAt,
    publishedAt: r.publishedAt,
    // An empty render (no notes) is none.
    bodyHtml: html === "" ? undefined : html,
    body: r.body,
    // Only an uploaded asset downloads. One still uploading comes only to a writer, who sees it
    // listed as uploading.
    assets: r.assets.map((a) => ({
      id: a.assetId,
      name: a.name,
      label: a.label,
      bytes: a.bytes,
      href: downloadPath(full, r.tag, a.name),
      uploading: a.state !== "uploaded",
    })),
  };
}

/** The people and notes of `releases`, together. */
async function named(
  s: Services,
  found: FoundRepo,
  releases: readonly Releases.Val[],
): Promise<ReleaseRow[]> {
  const repo = { repoId: found.repoId, full: found.detail.name };
  const [who, html] = await Promise.all([
    people(
      s,
      releases.map((r) => r.author.accountId),
    ),
    releases.some((r) => r.body !== null && r.body !== "")
      ? bodies(
          s,
          repo,
          releases.map((r) => r.body),
        )
      : Promise.resolve(releases.map(() => undefined)),
  ]);
  return releases.map((r, i) => rowOf(repo.full, r, who, html[i]));
}

/** A page of releases, newest first, below release id `before` (a previous page's `next`). */
export async function readReleases(
  s: Services,
  found: FoundRepo,
  before: string | null,
): Promise<ReleasesPage> {
  const b = Number(before);
  const page = await onRepo(s, "repo releases", (a) =>
    ReleasesClient.listReleases(a, found.repoId, {
      before: Number.isSafeInteger(b) && b > 0 ? b : undefined,
      limit: RELEASES_LISTED,
    }),
  );
  return {
    items: await named(s, found, page.items),
    next: page.next,
    latest: page.latest,
  };
}

/** The tag's commit as the release page names it. */
export interface TagCommit {
  readonly oid: string;
  readonly message: string;
}

/**
 * The release of `tag` and its tag's commit (null for a draft whose tag isn't made yet); 404
 * (HttpError) for no release, or a draft the viewer may not write.
 */
export async function readRelease(
  s: Services,
  found: FoundRepo,
  tag: string,
): Promise<{ release: ReleaseRow; commit: TagCommit | null }> {
  const r = await onRepo(s, "repo release by tag", (a) =>
    ReleasesClient.getRelease(a, found.repoId, { kind: "tag", tag }),
  );
  const [rows, commit] = await Promise.all([
    named(s, found, [r]),
    tagCommit(s, found.detail.name, tag),
  ]);
  return { release: rows[0]!, commit };
}

async function tagCommit(
  s: Services,
  full: string,
  tag: string,
): Promise<TagCommit | null> {
  const code = await s.code();
  try {
    const [c] = await code.commits(full, { ref: `refs/tags/${tag}`, limit: 1 });
    return c === undefined ? null : { oid: c.oid, message: c.message };
  } catch (e) {
    // A draft's tag doesn't exist until it's published.
    if ((e as { status?: unknown }).status === 404) return null;
    throw e;
  }
}

/**
 * The asset `name` of the release of `tag`, streamed from RepoService as it answers (its
 * Content-Type, Content-Length and attachment disposition); 404 when there's no such asset.
 */
export async function downloadRelease(
  s: Services,
  repoId: number,
  tag: string,
  name: string,
): Promise<Response> {
  const release = await onRepo(s, "repo release by tag", (a) =>
    ReleasesClient.getRelease(a, repoId, { kind: "tag", tag }),
  );
  const asset = release.assets.find(
    (a) => a.name === name && a.state === "uploaded",
  );
  if (asset === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const e = await s.env();
  s.budget.spend("repo asset download");
  const answer = await downloadAsset(
    { RepoService: e.RepoService, token: await s.claim("repo", "collab") },
    repoId,
    asset.assetId,
  );
  // Its own headers: the binding's answer has immutable ones, and the middleware adds to them.
  return new Response(answer.body === null ? null : bodyOf(answer.body), {
    status: answer.status,
    headers: new Headers([...answer.headers]),
  });
}
