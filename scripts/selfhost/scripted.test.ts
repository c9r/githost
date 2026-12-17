import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { browserCheckChange, scriptedRefusal } from "./scripted.ts";

void describe("browserCheckChange", () => {
  void it("leaves a check that's off", () =>
    assert.equal(browserCheckChange("off"), null));
  void it("turns one that's on off", () =>
    assert.equal(browserCheckChange("on"), "off"));
  void it("turns off a value it doesn't know", () =>
    assert.equal(browserCheckChange(undefined), "off"));
});

void describe("scriptedRefusal", () => {
  void it("lets in what the Worker answered", () => {
    assert.equal(scriptedRefusal(200, '{"name":"githost"}'), null);
    assert.equal(
      scriptedRefusal(429, '{"type":"rate-limited","message":"…"}'),
      null,
    );
    assert.equal(
      scriptedRefusal(403, '{"type":"forbidden","message":"cloudflare"}'),
      null,
    );
  });
  void it("names Cloudflare's 1010", () => {
    assert.match(
      scriptedRefusal(
        403,
        "<title>Access denied | githost.ai used Cloudflare</title> Error 1010",
      ) ?? "",
      /1010/,
    );
    assert.match(
      scriptedRefusal(403, "error code: 1010") ?? "",
      /Browser Integrity Check/,
    );
  });
  void it("names another refusal from Cloudflare's page", () => {
    assert.match(
      scriptedRefusal(403, "<html>Attention Required! | Cloudflare</html>") ??
        "",
      /before githost answered/,
    );
  });
});
