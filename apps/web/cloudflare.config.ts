// The web Worker (config/workers.ts; program system-design.md): its bindings come from its entry
// there and its resources.ts, built by config/worker-config.ts like every Worker's. Its entrypoint
// is Astro's: `cf build` delegates to `astro build`, which runs the pages through the adapter.
//
// Astro hands this config `production` for every build and for `astro sync`, whatever was asked
// (Vite also refuses `local` as a mode name). A deploy is the build that names its instance
// (GITHOST_INSTANCE, as `--mode production` does for every other Worker); without one, web is
// built for local use, as the gateway-era config did.
import { defineConfig } from "cf/config";
import { workerConfig } from "../../config/worker-config.ts";
import { readInstance } from "../../scripts/selfhost/instance.ts";

export default defineConfig(({ mode }) =>
  workerConfig(
    "web",
    "@astrojs/cloudflare/entrypoints/server",
    mode === "production" && readInstance() !== undefined ? mode : "local",
  ),
);
