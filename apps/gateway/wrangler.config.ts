// How cf's Wrangler bundler builds the gateway: the module rules cloudflare.config.ts has no
// place for (the shape `cf migrate` 1.1.0 writes).
import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  rules: [
    // The engine's wasm (src/wasm), compiled once per isolate.
    { type: "CompiledWasm", globs: ["**/*.wasm"], fallthrough: true },
    // Migration SQL (migrations/<aspect>/NNNN-name.sql), imported as strings (src/migrate.ts).
    { type: "Text", globs: ["**/*.sql"], fallthrough: true },
    { type: "Text", globs: ["**/*.html"], fallthrough: true },
  ],
  // Each file imports its Workers types (no generated, ambient worker-configuration.d.ts).
  types: { generate: false },
});
