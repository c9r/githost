import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The Workers pool resolves `../build/wire.wasm` from the wrong directory; pin it.
  resolve: { alias: { "../build/wire.wasm": fileURLToPath(new URL("./build/wire.wasm", import.meta.url)) } },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { ACCEPTANCE_TOKEN: "test-admin", INTERNAL_SECRET: "s", JOB_TOKEN_KEYS: JSON.stringify([{ kid: "t1", key: btoa("k".repeat(32)) }]), GITHOST_SCALE: process.env.GITHOST_SCALE ?? "" } },
    }),
  ],
});
