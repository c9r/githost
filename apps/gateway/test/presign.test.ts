// Presigned URLs for R2's S3 API (src/presign.ts), and imports' direct parts (src/imports.ts).
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { directR2, presign, presignPart } from "../src/presign";

describe("presign", () => {
  it("matches AWS's worked example of a presigned GET (Signature Version 4, query string)", async () => {
    // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
    const url = await presign({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      region: "us-east-1",
      service: "s3",
      credentials: {
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
      at: new Date("2013-05-24T00:00:00Z"),
      expires: 86400,
    });
    expect(url).toBe(
      "https://examplebucket.s3.amazonaws.com/test.txt" +
        "?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
        "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request" +
        "&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host" +
        "&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });

  it("signs a part's PUT, path style, with its part number and upload id", async () => {
    const r2 = directR2({
      R2_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
      R2_BUCKET: "packs",
      R2_ACCESS_KEY_ID: "id",
      R2_SECRET_ACCESS_KEY: "secret",
    });
    expect(r2).toBeDefined();
    if (r2 === undefined) return;
    const u = new URL(
      await presignPart(
        r2,
        "tmp/imports/r1/x",
        "up/+=",
        3,
        4,
        new Date(0),
        3600,
      ),
    );
    expect(u.origin + u.pathname).toBe(
      "https://acct.r2.cloudflarestorage.com/packs/tmp/imports/r1/x",
    );
    expect(u.searchParams.get("partNumber")).toBe("3");
    expect(u.searchParams.get("uploadId")).toBe("up/+=");
    expect(u.searchParams.get("X-Amz-Credential")).toBe(
      "id/19700101/auto/s3/aws4_request",
    );
    expect(u.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is off unless every setting is there", () => {
    expect(
      directR2({
        R2_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
        R2_BUCKET: "packs",
        R2_ACCESS_KEY_ID: "id",
        R2_SECRET_ACCESS_KEY: "",
      }),
    ).toBeUndefined();
  });
});

describe("imports without R2's S3 credentials", () => {
  it("says parts aren't direct, and a part's URL is refused", async () => {
    const ADMIN = {
      authorization: "Bearer test-admin",
      "content-type": "application/json",
    };
    const name = `imp-direct-${Date.now()}`;
    const made = await SELF.fetch("http://h/api/repos", {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ name, writers: [] }),
    });
    expect(made.status).toBeLessThan(300);
    const r = await SELF.fetch(`http://h/api/repos/${name}/imports`, {
      method: "POST",
      headers: ADMIN,
    });
    expect(r.status).toBe(201);
    const { id, direct } = await r.json<{ id: string; direct: boolean }>();
    expect(direct).toBe(false);
    const part = await SELF.fetch(
      `http://h/api/repos/${name}/imports/${id}/parts/1`,
      { headers: ADMIN },
    );
    expect(part.status).toBe(404);
    expect(await part.text()).toContain("through PUT");
  });
});
