// The web UI Worker (docs/selfhost/deploy.md). One file for every build: serve and the tests
// build it with `astro build`, without a mode; a deploy builds it with `--mode production` and
// GITHOST_INSTANCE naming the instance file (scripts/selfhost/instance.ts), which sets its name
// and the gateway it binds.
import { bindings, defineConfig } from "cf/config";

import { readInstance } from "../../scripts/selfhost/instance.ts";

export default defineConfig(({ mode }) => {
  const instance = mode === "production" ? readInstance() : undefined;
  return {
    worker: {
      name: instance?.web ?? "githost-web",
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "@astrojs/cloudflare/entrypoints/server",
      env: {
        // The UI reads and writes only through the gateway's JSON API, by its UiApi entrypoint:
        // the UI's own calls aren't rate limited (apps/gateway/src/index.ts,
        // docs/api/rate-limits.md).
        GatewayService: bindings.worker({
          worker: instance?.gateway ?? "githost-gateway",
          exportName: "UiApi",
        }),
        // apps/web/resources.ts declares these for config/worker-config.ts, which this file moves
        // onto when web's calls move from the gateway to repo's and auth's clients.
        assets: bindings.kv(
          instance !== undefined ? {} : { id: "local-assets" },
        ),
        ...(instance !== undefined
          ? { IMAGE_PROXY_KEYS: bindings.secret() }
          : { IMAGE_PROXY_KEYS: bindings.text("") }),
      },
      // Reached only through the gateway's binding: no public URL of its own.
      ...(instance !== undefined
        ? { workersDev: false, previewUrls: false }
        : {}),
    },
  };
});
