// A release holds at most MAX_ASSETS assets (refused where they're added), embeds at most
// ASSETS_EMBEDDED wherever it's read, with the true total, and …/assets pages through the rest.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  ASSETS_EMBEDDED,
  MAX_ASSETS,
  ReleaseStore,
} from "../src/releases/store";

describe("a release's assets", () => {
  it("are capped at write, embedded up to ASSETS_EMBEDDED with their total, and paged", async () => {
    const stub = await constructed(
      env.REPO.get(env.REPO.idFromName("relassets/repo")),
    );
    const id = await runInDurableObject(stub, (_o, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO releases (tag, target, author, author_kind, created_at, published_at) VALUES ('v1', 'main', 'ada', 'agent', 1, 1)",
      );
      const rel = sql
        .exec<{ id: number }>("SELECT id FROM releases WHERE tag = 'v1'")
        .one().id;
      for (let i = 0; i < MAX_ASSETS; i++)
        sql.exec(
          "INSERT INTO release_assets (release, name, content_type, size, state, uploader, uploader_kind, created_at, updated_at) VALUES (?, ?, 'application/octet-stream', 1, 'uploaded', 'ada', 'agent', 1, 1)",
          rel,
          `a${String(i).padStart(4, "0")}`,
        );
      const full = new ReleaseStore(sql).reserveAsset(
        rel,
        {
          name: "one-more",
          label: null,
          contentType: "text/plain",
          size: 1,
          uploadId: null,
        },
        "ada",
        "agent",
        2,
      );
      expect(full).toBe("full");
      return rel;
    });
    const r = await stub.getRelease({ id }, false);
    expect(r?.assets).toHaveLength(ASSETS_EMBEDDED);
    expect(r?.assetsTotal).toBe(MAX_ASSETS);
    const [listed] = await stub.listReleases(false, 100, 0);
    expect(listed?.assets).toHaveLength(ASSETS_EMBEDDED);
    expect(listed?.assetsTotal).toBe(MAX_ASSETS);
    const page = await stub.releaseAssets(id, false, 10, MAX_ASSETS - 5);
    expect(page?.tag).toBe("v1");
    expect(page?.assets.map((a) => a.name)).toEqual([
      "a0995",
      "a0996",
      "a0997",
      "a0998",
      "a0999",
    ]);
    expect(await stub.releaseAssets(id + 1, false, 10, 0)).toBeUndefined();
  });
});
