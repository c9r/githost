import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The Workers pool resolves `../build/wire.wasm` from the wrong directory; pin it.
  // As a pattern: the plain string key stopped matching in some checkouts (the pool asks for
  // ../build/wire.wasm from apps/, Module not found), the pattern always does.
  resolve: { alias: [{ find: /^\.\.\/build\/wire\.wasm$/, replacement: fileURLToPath(new URL("./build/wire.wasm", import.meta.url)) }] },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { ACCEPTANCE_TOKEN: "test-admin", INTERNAL_SECRET: "s", JOB_TOKEN_KEYS: JSON.stringify([{ kid: "t1", key: btoa("k".repeat(32)) }]), GITHOST_SCALE: process.env.GITHOST_SCALE ?? "" } },
    }),
  ],
});
