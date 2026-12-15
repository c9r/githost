// `node --test tests/backup/paths.test.ts`: where backup.ts keeps an export's objects. Storage
// allows a key that is a prefix of another (a CI job's whole log beside its live parts), so each
// key needs a file of its own that no other key's directories run through, and none outside
// objects/.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { localPath } from "../../scripts/backup.ts";

const KEYS = [
  "{key}/ci/r/logs/1",
  "{key}/ci/r/logs/1/parts/0",
  "{key}/ci/r/logs/1/parts/1",
  "packs/pack-0a1b.pack",
  "{key}/assets/a b/@x",
  "{key}/assets/%40x",
  "{key}/x/../../escape",
  "{key}/x/./y",
  "{key}/x//y",
  "{key}/x/",
];

void test("every key has its own file, and one's file never lies where another's directory does", () => {
  const files = KEYS.map(localPath);
  assert.equal(new Set(files).size, KEYS.length);
  for (const f of files)
    for (const g of files)
      assert.ok(!g.startsWith(f + sep), `${g} runs through ${f}`);
});

void test("no key reaches outside objects/", () => {
  for (const f of KEYS.map(localPath)) {
    const r = relative("objects", f);
    assert.ok(!r.startsWith("..") && r !== "", `${f}`);
  }
});

void test("a whole log and its parts are written and read back side by side", () => {
  const dir = mkdtempSync(join(tmpdir(), "backup-paths-"));
  try {
    for (const k of KEYS) {
      const f = join(dir, localPath(k));
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, k);
    }
    for (const k of KEYS)
      assert.equal(readFileSync(join(dir, localPath(k)), "utf8"), k);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
