// The api Worker's unit suite, in the Workers runtime (@cloudflare/vitest-plugin): auth, repo and
// the directory are fakes the tests hand the service (test/fakes.ts), since none runs here. Claims
// use lib's committed test keys; nothing reaches the network.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { COMPATIBILITY_DATE } from "../../config/worker-config.ts";
import {
  TEST_PRINCIPAL_PUBLIC_KEYS,
  TEST_SERVICE_PUBLIC_KEYS,
  testServiceKeys,
} from "../../packages/lib/test/fixtures/keys.ts";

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
          { type: "Text", include: ["**/*.sql"], fallthrough: true },
        ],
        outboundService: (req: Request) => {
          throw new Error(`tests reach no network: ${req.method} ${req.url}`);
        },
        bindings: {
          SERVICE_KEYS: testServiceKeys("api"),
          ACCEPTANCE_TOKEN: "acceptance-test-token-0123456789abcdef",
          IMAGE_PROXY_KEYS: "",
          PRINCIPAL_PUBLIC_KEYS: TEST_PRINCIPAL_PUBLIC_KEYS,
          SERVICE_PUBLIC_KEYS: TEST_SERVICE_PUBLIC_KEYS,
          PUBLIC_ORIGIN: "http://localhost:7800",
          MCP_ORIGIN: "http://mcp.localhost:7800",
          VAPID_PUBLIC_KEY: "",
        },
      },
    }),
  ],
});
