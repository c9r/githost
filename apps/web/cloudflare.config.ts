// The web UI Worker (docs/selfhost/deploy.md). One file for every mode: `cf build --mode local`
// for serve and the tests, `--mode production` for a deploy (scripts/selfhost).
import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "githost-web",
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "@astrojs/cloudflare/entrypoints/server",
    env: {
      // The UI reads and writes only through the gateway's JSON API, by its UiApi entrypoint: the
      // UI's own calls aren't rate limited (apps/gateway/src/index.ts, docs/api/rate-limits.md).
      GatewayService: bindings.worker({
        worker: "githost-gateway",
        exportName: "UiApi",
      }),
    },
  },
});
