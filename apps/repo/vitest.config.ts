// The repo Worker's unit suite, in the Workers runtime (@cloudflare/vitest-plugin): each Domain
// runs as itself, with test keys for claims and no network.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_KEYS } from "./test/keys.ts";

export default defineConfig({
  test: { testTimeout: 60_000 },
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        modulesRules: [
          { type: "Text", include: ["**/*.sql"], fallthrough: true },
        ],
        durableObjects: {
          RepoDomain: { className: "RepoDomain", useSQLite: true },
          TenantDomain: { className: "TenantDomain", useSQLite: true },
          RunnerQueueDomain: {
            className: "RunnerQueueDomain",
            useSQLite: true,
          },
          InboxDomain: { className: "InboxDomain", useSQLite: true },
        },
        // The directory, which RepoService resolves names in (test/directory.ts applies its schema).
        d1Databases: ["directory"],
        outboundService: (req: Request) => {
          throw new Error(`tests reach no network: ${req.method} ${req.url}`);
        },
        bindings: {
          SERVICE_KEYS: TEST_KEYS.repoPrivate,
          DATA_KEYS: "",
          PRINCIPAL_PUBLIC_KEYS: TEST_KEYS.principalPublic,
          SERVICE_PUBLIC_KEYS: TEST_KEYS.servicePublic,
          PUBLIC_ORIGIN: "http://127.0.0.1:8787",
          // The fixtures' push service (test/fixtures/inbox.ts); the Inbox's push port is a fake.
          PUSH_ORIGINS: "https://push.example.test",
          VAPID_KEYS: "",
          VAPID_SUBJECT: "",
        },
      },
    }),
  ],
});
