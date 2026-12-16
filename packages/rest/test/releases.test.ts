import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  createRelease,
  getRelease,
  listReleases,
  uploadAsset,
  type AssetUpload,
} from "../src/releases.ts";
import { KIOSK, MONA, ORIGIN, mona, stranger, within, world } from "./fakes.ts";

const status = (n: number) => (e: unknown) =>
  e instanceof HttpError && e.status === n;

void describe("releases", () => {
  void it("lists GitHub's releases, the author named, the upload_url templated", async () => {
    const { deps, counts, collabCalls } = world(stranger);
    const page = await listReleases(deps, "mona", "kiosk", { limit: 10 });
    assert.deepEqual(
      [collabCalls.at(0)?.object, collabCalls.at(0)?.path],
      ["r" + String(KIOSK), "/releases"],
    );
    const r = page.items.at(0);
    assert.equal(r?.tag_name, "v1.0.0");
    assert.equal(r.author.login, "mona");
    assert.equal(
      r.upload_url,
      ORIGIN + "/api/v3/repos/mona/kiosk/releases/1/assets{?name,label}",
    );
    assert.equal(page.next, null);
    within(counts, BOUNDS.listReleases, 3);
  });

  void it("reads one by id, by tag and the latest; one that isn't is 404", async () => {
    const { deps, counts } = world(stranger);
    for (const which of [
      { kind: "id", releaseId: 1 },
      { kind: "tag", tag: "v1.0.0" },
      { kind: "latest" },
    ] as const)
      assert.equal(
        (await getRelease(deps, "mona", "kiosk", which)).tag_name,
        "v1.0.0",
      );
    within(counts, 3 * BOUNDS.getRelease, 9);
    await assert.rejects(
      getRelease(deps, "mona", "kiosk", { kind: "id", releaseId: 99 }),
      status(404),
    );
  });

  void it("adds the notes as HTML when they're asked for, in one render", async () => {
    const { deps, counts } = world(stranger);
    const one = await getRelease(
      deps,
      "mona",
      "kiosk",
      { kind: "latest" },
      true,
    );
    assert.equal(one.body_html, `<p>${one.body ?? ""}</p>`);
    assert.equal(counts.code, 1);
    const page = await listReleases(deps, "mona", "kiosk", {}, true);
    assert.equal(page.items[0]?.body_html, one.body_html);
    assert.equal(
      "body_html" in
        (await getRelease(deps, "mona", "kiosk", { kind: "latest" })),
      false,
    );
  });

  void it("creates from GitHub's body, refusing what it doesn't keep before any call", async () => {
    const { deps, collabCalls } = world(mona);
    const made = await createRelease(deps, "mona", "kiosk", {
      tag_name: "v1.0.0",
      name: "One",
      body: "The first.",
    });
    assert.equal(made.tag_name, "v1.0.0");
    assert.deepEqual(collabCalls.at(0)?.body, {
      tag: "v1.0.0",
      name: "One",
      body: "The first.",
    });
    const before = collabCalls.length;
    for (const body of [
      {},
      { tag_name: "" },
      { tag_name: "v2", generate_release_notes: true },
      { tag_name: "v2", discussion_category_name: "news" },
    ])
      await assert.rejects(
        createRelease(deps, "mona", "kiosk", body),
        status(422),
      );
    assert.equal(collabCalls.length, before);
    await assert.rejects(
      createRelease(world().deps, "mona", "kiosk", { tag_name: "v2" }),
      status(401),
    );
  });

  void it("uploads through the stream it's given, the asset named for its release's tag", async () => {
    const { deps } = world(mona);
    const asked: unknown[] = [];
    const upload: AssetUpload = (repoId, releaseId, meta) => {
      asked.push([repoId, releaseId, meta]);
      return Promise.resolve({
        repoId,
        releaseId,
        assetId: 7,
        name: meta.name,
        label: meta.label ?? null,
        contentType: meta.contentType,
        bytes: meta.bytes,
        state: "uploaded",
        uploader: { accountId: MONA, ownerId: null },
        downloads: 0,
        createdAt: 1,
        updatedAt: 1,
      });
    };
    const body = new Blob(["hello"]).stream();
    const a = await uploadAsset(
      deps,
      upload,
      "mona",
      "kiosk",
      1,
      { name: "a.txt", label: undefined, contentType: "text/plain", bytes: 5 },
      body,
    );
    assert.deepEqual(asked, [
      [
        KIOSK,
        1,
        {
          name: "a.txt",
          label: undefined,
          contentType: "text/plain",
          bytes: 5,
        },
      ],
    ]);
    assert.equal(a.name, "a.txt");
    assert.equal(
      a.browser_download_url,
      ORIGIN + "/mona/kiosk/releases/download/v1.0.0/a.txt",
    );
    for (const meta of [
      { name: undefined, label: undefined, contentType: "x", bytes: 5 },
      { name: "b", label: undefined, contentType: "x", bytes: 0 },
    ])
      await assert.rejects(
        uploadAsset(deps, upload, "mona", "kiosk", 1, meta, body),
        status(422),
      );
    assert.equal(asked.length, 1);
  });
});
