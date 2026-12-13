// The engine's door to R2 for search segments: /internal/search/<repo>/<name>.seg, the same
// single-put and multipart routes as packs, one R2 call each.
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const H = { "x-githost-secret": "s" };
const base = "http://h/internal/search/r1/123-abc.seg";

describe("internal search segment routes", () => {
  it("stores and reads a segment under search/<repo>/<name>.seg", async () => {
    const put = await SELF.fetch(base, {
      method: "PUT",
      headers: H,
      body: "GHSEG-bytes",
    });
    expect(put.status).toBe(201);
    const obj = await (env as unknown as { PACKS: R2Bucket }).PACKS.get(
      "search/r1/123-abc.seg",
    );
    expect(await obj?.text()).toBe("GHSEG-bytes");
    const get = await SELF.fetch(base, { headers: H });
    expect(get.status).toBe(200);
    expect(await get.text()).toBe("GHSEG-bytes");
    expect(get.headers.get("x-githost-subrequests")).toBe("1");
  });

  it("runs a multipart upload", async () => {
    const key = "http://h/internal/search/r1/multi.seg";
    const start = await SELF.fetch(`${key}/uploads`, {
      method: "POST",
      headers: H,
    });
    const { uploadId } = (await start.json()) as { uploadId: string };
    const part = await SELF.fetch(`${key}/uploads/${uploadId}/1`, {
      method: "PUT",
      headers: H,
      body: "part-one",
    });
    const p = await part.json();
    const done = await SELF.fetch(`${key}/uploads/${uploadId}/complete`, {
      method: "POST",
      headers: H,
      body: JSON.stringify([p]),
    });
    expect(done.status).toBe(201);
    expect(await (await SELF.fetch(key, { headers: H })).text()).toBe(
      "part-one",
    );
  });

  it("refuses bad keys and missing secrets", async () => {
    expect(
      (await SELF.fetch("http://h/internal/search/r1/../x.seg", { headers: H }))
        .status,
    ).toBe(404);
    expect(
      (await SELF.fetch("http://h/internal/search/r1/a.pack", { headers: H }))
        .status,
    ).toBe(404);
    expect((await SELF.fetch(base)).status).toBe(403);
  });
});
