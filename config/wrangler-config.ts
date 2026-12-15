// How cf's Wrangler bundler builds every Worker: the module rules cloudflare.config.ts has no place
// for (the shape `cf migrate` 1.1.0 writes). Each apps/<role>/wrangler.config.ts re-exports this.
import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  rules: [
    // The engine's wasm, compiled once per isolate.
    { type: "CompiledWasm", globs: ["**/*.wasm"], fallthrough: true },
    // Each aspect's migration SQL, imported as strings (applyAspectMigrations).
    { type: "Text", globs: ["**/*.sql"], fallthrough: true },
    { type: "Text", globs: ["**/*.html"], fallthrough: true },
  ],
  // Each file imports its Workers types (no generated, ambient worker-configuration.d.ts).
  types: { generate: false },
});
