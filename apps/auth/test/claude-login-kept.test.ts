// The owner's sign-in table (ClaudeLogin) is read by the claude aspect alone: no export, backup, view or other
// aspect reads it (rev-authority's condition, claude-login.md). It's sealed to the engine besides, so a slip here
// would leak nothing usable; this keeps the slip from happening.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..", "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory())
      return e.name === "node_modules" || e.name === "test"
        ? []
        : sources(path);
    return e.name.endsWith(".ts") || e.name.endsWith(".sql") ? [path] : [];
  });
}

void describe("the owner's Claude sign-in", () => {
  void it("is read by the claude aspect alone, and by no export or backup", () => {
    const readers = ["auth", "api", "engine", "repo", "web", "mcp"]
      .flatMap((app) => sources(join(ROOT, app, "src")))
      .filter((path) => readFileSync(path, "utf8").includes("ClaudeLogin"))
      .map((path) => path.slice(ROOT.length + 1));
    assert.deepEqual(readers.sort(), [
      "auth/src/claude/claude-sql.ts",
      "auth/src/claude/claude.ts",
    ]);
  });
});
