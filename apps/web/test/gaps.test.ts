// The gaps table (src/lib/gaps.ts) is the gaps the source uses, and only shrinks: every gap() call
// names an entry, every entry is used, and the entries stay within CEILING, which a change may
// shorten but never lengthen.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as Parity from "../../../tests/parity/parity.ts";
import { GAPS } from "../src/lib/gaps.ts";

/** The gaps when the table began (2026-12-14). Remove an id here when its gap closes. */
const CEILING: readonly string[] = [
  // web-collab's, raised with platform-lead (2026-12-14).
  // main's reach line, which came with the sync from main (2026-12-15).
  // web-collab's, approved by platform-lead (2026-12-15).
  // Added with platform-lead's approval (2026-12-14), for web-home's pages.
  // design-head's, on the release pages, approved by platform-lead.
  "ci-live",
  // web-account's, approved by platform-lead (2026-12-15).
  // plat-web's, for design-head's dates on the commit page; asked of platform-lead (2026-12-15).
  // platform-lead asked for it back, narrowed to the agents' counts (2026-12-15), owner plat-git.
  // plat-web's, for the Overview and /tree (2026-12-15); asked of platform-lead.
  // The parity record's, one per area (platform-lead, 2026-12-15: a switch condition).
];

const SRC = join(import.meta.dirname, "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(ts|astro)$/.test(e.name) ? [p] : [];
  });
}

function used(): Set<string> {
  // An incomplete parity area uses its gap: the record is its source (tests/parity/parity.ts).
  const ids = new Set<string>(
    Parity.AREAS.filter((a) => !Parity.complete(a)).map(Parity.gapOf),
  );
  for (const f of sources(SRC)) {
    if (f.endsWith(join("lib", "gaps.ts"))) continue;
    for (const m of readFileSync(f, "utf8").matchAll(
      /\bgap(?:<[^"]*?>)?\(\s*"([^"]+)"/g,
    ))
      ids.add(m[1]!);
  }
  return ids;
}

void test("the gaps table is the gaps the source uses", () => {
  const listed = new Set(Object.keys(GAPS));
  const use = used();
  assert.deepEqual(
    {
      usedButUnlisted: [...use].filter((g) => !listed.has(g)),
      listedButUnused: [...listed].filter((g) => !use.has(g)),
    },
    { usedButUnlisted: [], listedButUnused: [] },
  );
});

void test("the gaps table only shrinks", () => {
  const past = Object.keys(GAPS).filter((g) => !CEILING.includes(g));
  assert.deepEqual(past, []);
});

const ROOT = join(import.meta.dirname, "..", "..", "..");
const LOCATION = /^([\w@./[\]-]+):(\d+)$/;

void test("the parity record's rows are well formed and point at this tree", () => {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const area of Parity.AREAS)
    for (const r of area.rows) {
      const at = area.id + " " + r.id + ": ";
      if (ids.has(r.id)) problems.push(at + "id repeated");
      ids.add(r.id);
      if (!LOCATION.test(r.main)) problems.push(at + "main isn't path:line");
      if (r.check.trim() === "") problems.push(at + "no check");
      if (r.owner.trim() === "") problems.push(at + "no owner");
      if (r.status !== "same" && r.how.trim() === "")
        problems.push(at + r.status + " without how");
      const located = r.status === "same" || r.status === "different";
      if (located !== (r.system !== null))
        problems.push(
          at + "system is set exactly when the row is same or different",
        );
      if (r.system === null) {
        if (r.anchor !== undefined) problems.push(at + "anchor without system");
        continue;
      }
      const m = LOCATION.exec(r.system);
      if (m === null) {
        problems.push(at + "system isn't path:line");
        continue;
      }
      const file = join(ROOT, m[1]!);
      if (!existsSync(file)) {
        problems.push(at + "no file " + m[1]!);
        continue;
      }
      const lines = readFileSync(file, "utf8").split("\n");
      const n = Number(m[2]);
      if (n < 1 || n > lines.length) {
        problems.push(at + "line " + m[2]! + " past " + m[1]! + "'s end");
        continue;
      }
      // The anchor keeps a citation honest as code moves. Text the file holds once is the check wherever it
      // went, so its line is only a hint: changes that each moved code under a citation, merged together (a
      // land.ts batch, a merge queue's group), mustn't fail on line numbers alone, and nobody need repoint
      // after them (plat-d1, 2026-12-17). Text the file holds more than once has to be within three lines of
      // the cited one, which says which of them is meant.
      const anchor = r.anchor?.trim() ?? "";
      const held =
        anchor === "" ? 0 : lines.filter((l) => l.includes(anchor)).length;
      if (anchor === "") problems.push(at + "system without anchor");
      else if (held === 0)
        problems.push(at + "anchor not in " + m[1]! + ": " + r.anchor);
      else if (
        held > 1 &&
        !lines.slice(Math.max(0, n - 4), n + 3).some((l) => l.includes(anchor))
      )
        problems.push(
          at +
            "anchor, which " +
            m[1]! +
            " holds " +
            String(held) +
            " times, not within three lines of " +
            r.system +
            ": " +
            r.anchor,
        );
    }
  assert.deepEqual(problems, []);
});
