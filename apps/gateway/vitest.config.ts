import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The Workers pool resolves `../build/wire.wasm` (and commit.wasm) from the wrong directory; pin them.
  // As a pattern: the plain string key stopped matching in some checkouts (the pool asks for
  // ../build/wire.wasm from apps/, Module not found), the pattern always does.
  resolve: {
    alias: ["wire", "commit"].map((m) => ({
      find: new RegExp(`^\\.\\./build/${m}\\.wasm$`),
      replacement: fileURLToPath(new URL(`./build/${m}.wasm`, import.meta.url)),
    })),
  },
  // A test here waits on what it awaits (a DO call, a queue handler, an alarm it runs), never on
  // a clock, so the timeout only says a test hung. The gate runs this suite beside a dozen others,
  // which stretches a test of 1-3 s past vitest's 5 s default (program
  // projects/platform/issues/ci-test-times-out-under-load.md): a minute, for every test.
  test: { testTimeout: 60_000 },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Tests reach no network: a fetch to anywhere outside the runtime (a webhook the queues
        // deliver, the engine or runner a unit test has no process for) fails here as a refused
        // connection would, without a DNS lookup or a socket.
        outboundService: (req: Request) => {
          throw new Error(`tests reach no network: ${req.method} ${req.url}`);
        },
        bindings: {
          ACCEPTANCE_TOKEN: "test-admin",
          INTERNAL_SECRET: "s",
          JOB_TOKEN_KEYS: JSON.stringify([
            { kid: "t1", key: btoa("k".repeat(32)) },
          ]),
          GITHOST_SCALE: process.env.GITHOST_SCALE ?? "",
        },
      },
    }),
  ],
});
