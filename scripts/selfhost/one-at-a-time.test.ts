import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { takeCheckout } from "./one-at-a-time.ts";

void test("a second run is refused while the first is there, and not after it's gone", () => {
  const dir = mkdtempSync(join(tmpdir(), "one-at-a-time-"));
  try {
    const file = join(dir, "lock");
    assert.equal(takeCheckout(file, "the deploy of a.example"), null);
    assert.equal(takeCheckout(file, "another"), "the deploy of a.example");
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(file, `${String(gone)} one that was killed`);
    assert.equal(takeCheckout(file, "the next"), null);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
