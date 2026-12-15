// Where the router sends a request: git's infix paths to git, api's and mcp's only where bound,
// everything else to web.
import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { destinationOf, isAcceptanceApi } from "../src/paths.ts";

const NONE = new Set<"api" | "mcp">();
const LOCAL = new Set<"api" | "mcp">(["api", "mcp"]);

void describe("destinationOf", () => {
  void it("sends git's smart HTTP paths to git, with or without .git, owned or not", () => {
    for (const p of [
      "/alice/tools.git/info/refs",
      "/alice/tools/info/refs",
      "/alice/tools.git/git-upload-pack",
      "/alice/tools.git/git-receive-pack",
      "/tools.git/info/refs",
      "/acceptance/battery.git/git-receive-pack",
    ])
      strictEqual(destinationOf("GET", p, NONE), "git", p);
  });

  void it("sends a repository's pages to web, even where they end like git's", () => {
    for (const p of [
      "/",
      "/alice/tools",
      "/alice/tools/tree/main/info/refs",
      "/alice/tools/blob/main/git-upload-pack",
      "/alice",
      "/-/img/abc",
      "/signin/github",
      "/oauth/authorize",
      "/.well-known/oauth-authorization-server",
    ])
      strictEqual(destinationOf("GET", p, LOCAL), "web", p);
  });

  void it("sends api's and mcp's paths to them only where they're bound", () => {
    strictEqual(destinationOf("GET", "/api/v3/user", LOCAL), "api");
    strictEqual(destinationOf("POST", "/api/graphql", LOCAL), "api");
    strictEqual(destinationOf("POST", "/acceptance/repos", LOCAL), "api");
    strictEqual(destinationOf("GET", "/acceptance/repos/x/log", LOCAL), "api");
    strictEqual(destinationOf("POST", "/mcp", LOCAL), "mcp");
    strictEqual(
      destinationOf("GET", "/.well-known/oauth-protected-resource/mcp", LOCAL),
      "mcp",
    );
    // Production's router binds neither: their paths on the page host are web's (its 404).
    strictEqual(destinationOf("GET", "/api/v3/user", NONE), "web");
    strictEqual(destinationOf("POST", "/mcp", NONE), "web");
  });

  void it("keeps the acceptance org's pages and repositories off the acceptance interface", () => {
    strictEqual(isAcceptanceApi("GET", "/acceptance/repos"), false);
    strictEqual(isAcceptanceApi("POST", "/acceptance/repos/x/log"), false);
    strictEqual(destinationOf("GET", "/acceptance/battery", LOCAL), "web");
  });
});
