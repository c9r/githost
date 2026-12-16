// Where a key may go (src/key-rule.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as KeyRule from "../src/key-rule.ts";

const BEARER = { header: "authorization", how: "bearer" } as const;
const RULE: KeyRule.Rule = {
  places: [BEARER, { header: "x-key", how: "bare" }],
  calls: [
    { method: "GET", path: "/v1/me" },
    { method: "PUT", path: "/*" },
    { method: "PUT", path: "/*/*" },
    { method: "GET", path: "/v1/items/*" },
  ],
};
const call = (
  method: string,
  path: string,
  places: KeyRule.Call["places"] = [BEARER],
): KeyRule.Call => ({ method, path, places });

void describe("where a key may go", () => {
  void it("says which named call it was", () => {
    assert.deepEqual(KeyRule.judge(RULE, call("GET", "/v1/me")), {
      may: true,
      by: 0,
    });
    assert.deepEqual(
      KeyRule.judge({ ...RULE, calls: null }, call("DELETE", "/a//%2e")),
      { may: true, by: null },
    );
  });
  void it("takes npm's hidden slash when both readings are named", () => {
    assert.ok(KeyRule.judge(RULE, call("PUT", "/@scope%2fpkg")).may);
    assert.ok(!KeyRule.judge(RULE, call("GET", "/v1/items/a%2Fb")).may);
  });
  void it("refuses a path that could be read as another", () => {
    for (const path of [
      "/v1/items/..%2f..%2fv1%2fme",
      "/v1/items/a%252fb",
      "/v1/items/a;b",
      "/v1/items/a%5Cb",
      "/v1/items/%2e%2e",
      "/v1/items/a\\b",
      "//me",
    ])
      assert.ok(!KeyRule.judge(RULE, call("GET", path)).may, path);
  });
  void it("refuses when any one header isn't the key's", () => {
    const judged = KeyRule.judge(
      RULE,
      call("GET", "/v1/me", [BEARER, { header: "x-echo", how: "bare" }]),
    );
    assert.ok(!judged.may);
    assert.match(judged.message, /may not go in `x-echo`.*`authorization`/);
  });
});

void describe("a path pattern", () => {
  void it("names whole segments", () => {
    const yes = [
      ["/v1/me", "/v1/me"],
      ["/v1/*/x", "/v1/a/x"],
      ["/v1/**", "/v1/a/b"],
      ["/**", "/"],
    ] as const;
    const no = [
      ["/v1/me", "/v1/me/"],
      ["/v1/me", "/v1/mean"],
      ["/v1/*", "/v1/"],
      ["/v1/*", "/v1/a/b"],
      ["/v1/**", "/v1"],
      ["/v1/a.c", "/v1/abc"],
    ] as const;
    for (const [p, path] of yes)
      assert.ok(KeyRule.matches(p, path), p + " " + path);
    for (const [p, path] of no)
      assert.ok(!KeyRule.matches(p, path), p + " " + path);
  });
});
