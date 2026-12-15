// The mcp Worker (config/workers.ts; program system-design.md): its bindings come from its entry
// there and its resources.ts, built by config/worker-config.ts like every Worker's.
import { defineConfig } from "cf/config";
import { workerConfig } from "../../config/worker-config.ts";
import { buildView, VIEWS } from "./src/views/build.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The views' pages (src/views/*.html) are generated, never committed, and the Worker imports them
// (src/ui/ui.ts): built here, a fraction of a second, so every `cf build` of mcp (serve's,
// check:workers', a deploy's) has them, as the gateway's build step and vitest config did.
for (const v of VIEWS) await buildView(v);

export default defineConfig(({ mode }) =>
  workerConfig("mcp", entrypoint, mode),
);
