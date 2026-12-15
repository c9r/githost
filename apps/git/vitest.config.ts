// git's unit suites: the protocol against repo's fixtures, in Node. The one thing Node lacks is the
// bundler's `*.wasm` import (cf's CompiledWasm rule), so a `.wasm` import is compiled here into the
// same WebAssembly.Module the Worker gets.
import { readFile } from "node:fs/promises";
import { defineConfig, type Plugin } from "vitest/config";

const compiledWasm: Plugin = {
  name: "githost-compiled-wasm",
  enforce: "pre",
  load(id) {
    if (!id.endsWith(".wasm")) return null;
    return `import { readFile } from "node:fs/promises";\nexport default new WebAssembly.Module(await readFile(${JSON.stringify(id)}));\n`;
  },
};

// Read once so a missing build fails with the fix, not as a module error deep in a test.
await readFile(new URL("./build/wire.wasm", import.meta.url)).catch(() => {
  throw new Error("apps/git/build/wire.wasm is missing: run pnpm build");
});

export default defineConfig({
  plugins: [compiledWasm],
  test: { include: ["test/**/*.test.ts"], testTimeout: 60_000 },
});
