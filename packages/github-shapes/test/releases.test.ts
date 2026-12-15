import assert from "node:assert/strict";
import type { Shaping } from "../src/people.ts";
import { describe, it } from "node:test";
import {
  assetShape,
  releasePayload,
  releaseShape,
  type ReleaseFacts,
} from "../src/releases.ts";
import type { Account } from "../src/users.ts";

// Repo's release fixture (apps/repo/test/fixtures/repo-values.ts): one asset uploaded, one uploading.
const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const OWNER = { accountId: 11, ownerId: null };

const rita: Account = { id: 11, login: "rita", type: "User" };
const s: Shaping = {
  origin: "https://githost.test",
  repo: { id: 1001, owner: "rita", name: "web" },
  people: () => rita,
};
/** The list's i-th item, which the test expects to be there. */
function at<T>(xs: readonly T[], i: number): T {
  const x = xs[i];
  assert.ok(x !== undefined, "no item " + i);
  return x;
}

const API = "https://githost.test/api/v3/repos/rita/web";

const release: ReleaseFacts = {
  releaseId: 1,
  tag: "v1.0.0",
  target: "main",
  name: "v1.0.0",
  body: "First release.",
  draft: false,
  prerelease: false,
  author: OWNER,
  assets: [
    {
      assetId: 1,
      name: "web-1.0.0.tar.gz",
      label: null,
      contentType: "application/gzip",
      bytes: 123_456,
      state: "uploaded",
      uploader: OWNER,
      downloads: 3,
      createdAt: T0,
      updatedAt: T0,
    },
    {
      assetId: 2,
      name: "checksums.txt",
      label: "Checksums",
      contentType: "text/plain",
      bytes: 0,
      state: "uploading",
      uploader: OWNER,
      downloads: 0,
      createdAt: T0,
      updatedAt: T0,
    },
  ],
  createdAt: T0,
  publishedAt: T0 + 100,
};

void describe("releases", () => {
  void it("shapes a release with GitHub's URLs", () => {
    const r = releaseShape(s, release);
    assert.equal(r.id, 1);
    assert.equal(r.url, API + "/releases/1");
    assert.equal(
      r.html_url,
      "https://githost.test/rita/web/releases/tag/v1.0.0",
    );
    assert.equal(r.assets_url, API + "/releases/1/assets");
    assert.equal(r.upload_url, API + "/releases/1/assets{?name,label}");
    assert.equal(r.tarball_url, API + "/tarball/v1.0.0");
    assert.equal(r.zipball_url, API + "/zipball/v1.0.0");
    assert.equal(r.tag_name, "v1.0.0");
    assert.equal(r.target_commitish, "main");
    assert.equal(r.draft, false);
    assert.equal(r.created_at, "2026-12-14T12:00:00Z");
    assert.equal(r.published_at, "2026-12-14T12:00:00Z");
    assert.equal(r.node_id, btoa("RE_1"));
    assert.equal(r.author.login, "rita");
  });

  void it("shapes its uploaded asset and the one still uploading", () => {
    const assets = releaseShape(s, release).assets;
    const done = at(assets, 0);
    const uploading = at(assets, 1);
    assert.equal(done.state, "uploaded");
    assert.equal(done.label, "");
    assert.equal(done.size, 123_456);
    assert.equal(done.download_count, 3);
    assert.equal(done.content_type, "application/gzip");
    assert.equal(done.url, API + "/releases/assets/1");
    assert.equal(
      done.browser_download_url,
      "https://githost.test/rita/web/releases/download/v1.0.0/web-1.0.0.tar.gz",
    );
    assert.equal(uploading.state, "starter");
    assert.equal(uploading.label, "Checksums");
    assert.equal(uploading.size, 0);
    assert.equal(uploading.node_id, btoa("RA_2"));
  });

  void it("encodes a tag's segments and the asset's name in its download URL", () => {
    const a = at(release.assets, 0);
    assert.equal(
      assetShape(s, { ...a, name: "a b.zip" }, "release/v 1")
        .browser_download_url,
      "https://githost.test/rita/web/releases/download/release/v%201/a%20b.zip",
    );
  });

  void it("shows a draft's missing publication as null, and wraps the webhook payload", () => {
    const p = releasePayload(s, "created", {
      ...release,
      draft: true,
      publishedAt: null,
    });
    assert.equal(p.action, "created");
    assert.equal(p.release.draft, true);
    assert.equal(p.release.published_at, null);
  });
});
