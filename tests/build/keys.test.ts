// The keys serve:system keeps with its state (config/keys.ts keysIn): the same ones after a restart.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { keysIn } from "../../config/keys.ts";

const dir = mkdtempSync(join(tmpdir(), "githost-keys-"));
after(() => rmSync(dir, { recursive: true, force: true }));

void test("the keys made the first time are the keys read the next, readable by their owner alone", () => {
  const file = join(dir, "keys.json");
  const made = keysIn(file);
  assert.deepEqual(keysIn(file), made);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

void test("kept keys that lack one this githost needs are refused, naming it", () => {
  const file = join(dir, "older.json");
  const { DATA_KEYS: _, ...shared } = keysIn(join(dir, "keys.json")).shared;
  writeFileSync(
    file,
    JSON.stringify({ ...keysIn(join(dir, "keys.json")), shared }),
  );
  assert.throws(() => keysIn(file), /has no DATA_KEYS/);
});
