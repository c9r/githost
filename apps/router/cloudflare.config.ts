// The router Worker (config/workers.ts; program system-design.md): its bindings come from its entry
// there and its resources.ts, built by config/worker-config.ts like every Worker's.
import { defineConfig } from "cf/config";
import { workerConfig } from "../../config/worker-config.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) =>
  workerConfig("router", entrypoint, mode),
);
