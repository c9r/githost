// The client-facing modules hold to what web's pages need (design/lib.md, "Clients are typed
// structurally"): they compile under the DOM lib with no Workers or Node types (test/dom), and no
// module they import, however indirectly, is a server-only one, so a client bundle never reaches a
// Response constructor or Workers' own Request and Response types.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = new URL("../src/", import.meta.url);

/** The modules a client (web, a browser) may import. */
const CLIENT_MODULES = [
  "bytes.ts",
  "client-ip.ts",
  "http-error.ts",
  "domain-fetch.ts",
  "claims.ts",
  "ratelimit.ts",
  "inbound.ts",
  "route-table.ts",
] as const;

/** The modules only a Worker imports: each constructs a Response or types with Workers' own. */
const SERVER_ONLY = ["http-error-response.ts", "domain-fetch-stream.ts"];

/** Every specifier `file` imports or re-exports from, types included. */
function specifiers(file: URL): string[] {
  const text = readFileSync(file, "utf8");
  return [
    ...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gms),
    ...text.matchAll(/^\s*import\s+"([^"]+)"/gm),
    ...text.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g),
  ].map((m) => String(m[1]));
}

/** Every module `entry` reaches: lib's own by relative path, anything else by its specifier. */
function graph(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (!name.startsWith("./")) continue;
    for (const spec of specifiers(new URL(name, SRC))) queue.push(spec);
  }
  return seen;
}

void describe("lib's client modules", () => {
  void it("compile under the DOM lib, with no Workers or Node types", () => {
    // typescript's exports map doesn't list bin/tsc, so it's found beside the main module (lib/).
    const tsc = new URL(
      "../bin/tsc",
      pathToFileURL(createRequire(import.meta.url).resolve("typescript")),
    );
    const run = spawnSync(
      process.execPath,
      [
        fileURLToPath(tsc),
        "--noEmit",
        "-p",
        fileURLToPath(new URL("./dom/", import.meta.url)),
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });

  void it("import nothing server-only, nor Workers' or Node's modules, however indirectly", () => {
    for (const entry of CLIENT_MODULES) {
      const reached = [...graph("./" + entry)];
      for (const name of reached) {
        assert.ok(
          !SERVER_ONLY.some((server) => name === "./" + server),
          entry + " reaches " + name,
        );
        assert.ok(
          name.startsWith("./") && name.endsWith(".ts"),
          entry + " imports " + name + ", which isn't one of lib's modules",
        );
      }
    }
  });

  void it("finds the imports it walks: the graph check isn't vacuous", () => {
    assert.ok(graph("./route-table.ts").has("./claims.ts"));
    assert.ok(graph("./route-table.ts").has("./bytes.ts"));
    assert.ok(graph("./http-error.ts").has("./domain-fetch.ts"));
    assert.ok(graph("./http-error-response.ts").has("./http-error.ts"));
    assert.ok(
      graph("./domain-fetch-stream.ts").has("@cloudflare/workers-types"),
    );
  });
});
