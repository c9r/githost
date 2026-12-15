// lib's workerd suite (test/workerd/): the runtime's globals and modules as workerd exposes them at
// the Workers' compatibility date, held to src/runtime.d.ts and src/runtime-modules.d.ts, and the
// versions helper against a real Durable Object's SQL. Everything else in lib runs under
// node --test. What the tests read from files (the two lists the globals test compares, the
// versions convention's CREATE TABLE) is read here, in Node, and handed over with vitest's provide,
// since a test inside workerd has no filesystem.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { COMPATIBILITY_DATE } from "../../config/worker-config.ts";

/** Every global src/runtime.d.ts declares as a value: its `var`s and its namespace alias. */
function declaredGlobals(): string[] {
  const text = readFileSync(
    new URL("./src/runtime.d.ts", import.meta.url),
    "utf8",
  );
  return [
    ...text.matchAll(/^\s*var (\w+):/gm),
    ...text.matchAll(/^\s*export import (\w+) =/gm),
  ].map((m) => String(m[1]));
}

/** Every value @cloudflare/workers-types' module form exports: what a declaration may be typed from. */
function exportedValues(): string[] {
  const types = createRequire(import.meta.url).resolve(
    "@cloudflare/workers-types/index.ts",
  );
  const text = readFileSync(types, "utf8");
  return [
    ...text.matchAll(
      /^export declare (?:var|let|const|function|class|abstract class|namespace) (\w+)/gm,
    ),
  ].map((m) => String(m[1]));
}

export default defineConfig({
  test: {
    include: ["test/workerd/**/*.test.ts"],
    provide: {
      declaredGlobals: declaredGlobals(),
      exportedValues: [...new Set(exportedValues())],
      versionsExampleSql: readFileSync(
        new URL("./sql/versions-example.sql", import.meta.url),
        "utf8",
      ),
    },
  },
  plugins: [
    cloudflareTest({
      main: "./test/workerd/worker.ts",
      miniflare: {
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: {
          LIB_TEST_OBJECT: { className: "LibTestObject", useSQLite: true },
        },
      },
    }),
  ],
});
