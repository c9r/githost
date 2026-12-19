// The backup image carries every file its entry point imports. scripts/backup.Dockerfile copies files by
// name, and .dockerignore lets them into the build's context by name, so a script the backup starts
// importing is missing from the image until both list it. Neither the change's check nor the backup
// suites build the image, so without this the miss shows only when a deploy builds it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { it } from "node:test";

const ROOT = resolve(import.meta.dirname, "../..");
const ENTRY = "scripts/backup-scheduled.ts";

/** Every file reachable from `entry` by relative imports, as paths from the repository's root. */
function imported(entry: string): string[] {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const m of text.matchAll(/(?:from|import)\s+"(\.{1,2}\/[^"]+)"/g)) {
      const spec = m[1];
      if (spec === undefined) continue;
      visit(relative(ROOT, resolve(ROOT, dirname(file), spec)));
    }
  };
  visit(entry);
  return [...seen].sort();
}

/** What the Dockerfile's COPY lines take from the context, sources only. */
function copied(): Set<string> {
  const lines = readFileSync(join(ROOT, "scripts/backup.Dockerfile"), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("COPY "));
  return new Set(
    lines.flatMap((l) => {
      const parts = l.slice("COPY ".length).trim().split(/\s+/);
      return parts.slice(0, -1);
    }),
  );
}

/** Whether .dockerignore lets `file` into the context: the last pattern matching it decides. */
function admitted(file: string): boolean {
  let inside = true;
  for (const raw of readFileSync(join(ROOT, ".dockerignore"), "utf8").split(
    "\n",
  )) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const pattern = negated ? line.slice(1) : line;
    const matches =
      pattern === "*" ||
      pattern === file ||
      (pattern.endsWith("/") && file.startsWith(pattern));
    if (matches) inside = negated;
  }
  return inside;
}

void it("the backup image copies, and its context lets in, every file its entry point imports", () => {
  const files = imported(ENTRY);
  assert.ok(files.includes("scripts/backup.ts"), "the walk reaches backup.ts");
  const copies = copied();
  assert.deepEqual(
    files.filter((f) => !copies.has(f)),
    [],
    "files scripts/backup.Dockerfile doesn't COPY",
  );
  assert.deepEqual(
    files.filter((f) => !admitted(f)),
    [],
    "files .dockerignore keeps out of the build's context",
  );
});
