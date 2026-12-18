// The mcp Worker's unit suite, in the Workers runtime (@cloudflare/vitest-plugin): SessionDomain runs
// as itself; auth and repo are fakes the tests hand the service (test/fakes.ts), since neither runs
// here. Claims use lib's committed test keys; nothing reaches the network.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { COMPATIBILITY_DATE } from "../../config/worker-config.ts";
import {
  TEST_PRINCIPAL_PUBLIC_KEYS,
  TEST_SERVICE_PUBLIC_KEYS,
  testServiceKeys,
} from "../../packages/lib/test/fixtures/keys.ts";
import { buildView, VIEWS } from "./src/views/build.ts";

// The views' pages are generated, never committed, and the Worker imports them: built before any
// test loads them (as the gateway's vitest config does).
for (const v of VIEWS) await buildView(v);

export default defineConfig({
  test: {
    testTimeout: 60_000,
    setupFiles: ["../../packages/lib/test/workerd/queue-forget.ts"],
  },
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: ["nodejs_compat"],
        modulesRules: [
          {
            type: "Text",
            include: ["**/*.sql", "**/*.html"],
            fallthrough: true,
          },
        ],
        durableObjects: {
          SessionDomain: { className: "SessionDomain", useSQLite: true },
        },
        outboundService: (req: Request) => {
          throw new Error(`tests reach no network: ${req.method} ${req.url}`);
        },
        bindings: {
          SERVICE_KEYS: testServiceKeys("mcp"),
          IMAGE_PROXY_KEYS: "",
          PRINCIPAL_PUBLIC_KEYS: TEST_PRINCIPAL_PUBLIC_KEYS,
          SERVICE_PUBLIC_KEYS: TEST_SERVICE_PUBLIC_KEYS,
          PUBLIC_ORIGIN: "http://localhost:7800",
          MCP_ORIGIN: "http://localhost:7800",
        },
      },
    }),
  ],
});
