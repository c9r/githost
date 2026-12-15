// repo's tests. The contract tests are pure and run in Node; the Domains' own tests join with the
// Workers pool when their bodies land.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
  },
});
