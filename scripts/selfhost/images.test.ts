// The images a deploy takes from the registry (images.ts): of the tags CI pushed for a stage on a
// moving base, `<tag>-<base digest>`, the one made last; none when CI has built none for this tag.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newestBuilt, type RegistryClient } from "./images.ts";

function fake(
  images: Record<string, { digest: string; created?: number }>,
): RegistryClient {
  return {
    manifest: (_repo, ref) =>
      Promise.resolve(
        images[ref] === undefined ? null : { digest: images[ref].digest },
      ),
    tags: () => Promise.resolve(Object.keys(images)),
    created: (_repo, ref) => Promise.resolve(images[ref]?.created),
  };
}

void describe("newestBuilt", () => {
  void it("takes the tag made last among this layer's, whatever its base digest", async () => {
    const reg = fake({
      "src-aaa-111111111111": { digest: "sha256:old", created: 1_000 },
      "src-aaa-222222222222": { digest: "sha256:new", created: 2_000 },
      "src-bbb-333333333333": { digest: "sha256:other layer", created: 3_000 },
      "src-aaa": { digest: "sha256:no base", created: 4_000 },
    });
    assert.deepEqual(
      await newestBuilt(reg, "acct/githost-dc-rust", "src-aaa"),
      {
        tag: "src-aaa-222222222222",
        digest: "sha256:new",
      },
    );
  });

  void it("refuses to guess among several tags none of which says when it was made", async () => {
    const reg = fake({
      "src-aaa-111111111111": { digest: "sha256:a" },
      "src-aaa-222222222222": { digest: "sha256:b" },
    });
    await assert.rejects(
      newestBuilt(reg, "acct/githost-dc-rust", "src-aaa"),
      /2 tags of src-aaa have no creation time/,
    );
  });

  void it("is undefined when CI has pushed none for this layer", async () => {
    const reg = fake({
      "src-bbb-333333333333": { digest: "sha256:x", created: 1 },
    });
    assert.equal(
      await newestBuilt(reg, "acct/githost-dc-rust", "src-aaa"),
      undefined,
    );
  });
});
