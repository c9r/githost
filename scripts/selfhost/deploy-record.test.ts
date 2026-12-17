import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { recordBody, recordDeploy, recordLine } from "./deploy-record.ts";

void describe("recordBody", () => {
  void it("nulls why on a hold", () => {
    assert.deepEqual(
      JSON.parse(recordBody({ version: "abc", outcome: "held" })),
      { version: "abc", outcome: "held", why: null },
    );
  });
  void it("gives a blank rollback a plain why", () => {
    const body = JSON.parse(
      recordBody({ version: "abc", outcome: "rolled_back", why: "  " }),
    ) as { why: string };
    assert.equal(body.why, "Rolled back; the deploy gave no reason.");
  });
  void it("keeps a rollback's why on one line, cut to 300", () => {
    const why = `sign-in stopped\n  working ${"a".repeat(400)}`;
    const body = JSON.parse(
      recordBody({ version: "abc", outcome: "rolled_back", why }),
    ) as { why: string };
    assert.equal(body.why.length, 300);
    assert.ok(body.why.startsWith("sign-in stopped working "));
  });
});

void describe("recordLine", () => {
  void it("says recorded, or why not", () => {
    assert.match(recordLine(201, ""), /^recorded/);
    assert.match(recordLine(403, "{}"), /isn't a site administrator/);
    assert.match(recordLine(404, ""), /no deploy record yet/);
    assert.match(recordLine(500, "boom"), /HTTP 500: boom/);
    assert.match(recordLine(undefined, "timeout"), /no answer/);
  });
});

void describe("recordDeploy", () => {
  void it("posts the body with its length and the token", async () => {
    const seen: { url: string; init: RequestInit; body: string }[] = [];
    const post = (url: string, init: RequestInit) => {
      seen.push({
        url,
        init,
        body: typeof init.body === "string" ? init.body : "",
      });
      return Promise.resolve(new Response("{}", { status: 201 }));
    };
    const line = await recordDeploy(
      "example.test",
      "tok",
      { version: "abc", outcome: "rolled_back", why: "it broke" },
      post,
    );
    assert.match(line, /^recorded/);
    const [call] = seen;
    assert.ok(call !== undefined);
    assert.equal(call.url, "https://example.test/api/admin/instance/deploy");
    const headers = new Headers(call.init.headers);
    assert.equal(headers.get("authorization"), "Bearer tok");
    assert.equal(
      headers.get("content-length"),
      String(Buffer.byteLength(call.body)),
    );
  });
  void it("never throws", async () => {
    const line = await recordDeploy(
      "example.test",
      "tok",
      { version: "abc", outcome: "held" },
      () => Promise.reject(new Error("down")),
    );
    assert.match(line, /no answer/);
  });
});
