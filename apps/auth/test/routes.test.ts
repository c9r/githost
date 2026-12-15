// auth's public surface, held against the names: every public route falls under a pattern, nothing
// else does, and no account's path can fall under one, because each pattern's first segment is a
// reserved login (or one no login can be). Patterns are Cloudflare route paths: `*` matches
// anything, the query string included.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Names from "../src/account/names.ts";
import * as Routes from "../src/routes.ts";

const matcher = (pattern: string): RegExp =>
  new RegExp(
    "^" +
      pattern
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      "$",
  );

const PATTERNS = Routes.PUBLIC_PATTERNS.map(matcher);
const routed = (path: string): boolean => PATTERNS.some((p) => p.test(path));
/** A route's path with each `:param` filled in. */
const filled = (path: string): string => path.replace(/:[a-zA-Z]+/g, "x");

void describe("auth's public surface", () => {
  void it("routes every public route, query string included", () => {
    for (const r of Routes.PUBLIC_ROUTES) {
      assert.ok(routed(filled(r.path)), r.path);
      assert.ok(routed(filled(r.path) + "?next=%2F"), r.path);
    }
  });

  void it("routes none of the typed service routes", () => {
    for (const r of Routes.SERVICE_ROUTES)
      assert.ok(!routed(filled(r.path)), r.path);
  });

  void it("starts every pattern with a reserved login, or a segment no login can be", () => {
    for (const pattern of Routes.PUBLIC_PATTERNS) {
      const first = pattern.split("/")[1]?.replace(/\*$/, "") ?? "";
      assert.ok(
        Names.RESERVED.has(first) || !Names.loginShaped(first),
        pattern + ": " + first + " isn't reserved",
      );
    }
  });

  void it("takes no account's or web page's path", () => {
    for (const path of [
      "/signin",
      "/signin-bob/repo",
      "/signinx",
      "/oauth",
      "/oauthy/repo",
      "/billingco/repo",
      "/privacy",
      "/terms",
      "/join",
      "/join/claim",
      "/join/refused",
      "/connect",
      "/mona",
      "/mona/site",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ])
      assert.ok(!routed(path), path);
  });

  void it("redirects browsers only to web's pages, outside its own patterns, at reserved paths", () => {
    for (const r of Routes.PUBLIC_ROUTES)
      for (const page of r.redirects) {
        assert.ok(!routed(page), r.path + " → " + page);
        const first = page.split("/")[1] ?? "";
        assert.ok(
          Names.RESERVED.has(first),
          page + ": " + first + " isn't reserved",
        );
      }
  });
});
