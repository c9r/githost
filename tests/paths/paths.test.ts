// The machine-paths matcher (scripts/paths.ts), and the gate's scan with it over a scratch
// repository. Hits are built from parts, so this file itself stays clean without markers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPaths, MARKER, pathHits } from "../../scripts/paths.ts";

const U = "/" + "Users/";
const H = "/" + "home/";
const P = "." + "agent-programs";
const RUN = "capstone" + "-2026-12-09T14-28";

void test("hits: real home paths and this program's machine markers", () => {
  const cases: readonly (readonly [line: string, what: string])[] = [
    [`cd ${U}ana/src/githost`, "home path"],
    [`CARGO_TARGET_DIR=${H}ci/target`, "home path"],
    [`see C:${"\\"}Users${"\\"}ana${"\\"}githost`, "Windows profile path"],
    [`~/${P}/githost/runs`, "program folder"],
    [`cache in ${P}`, "program folder"],
    ["clone into ~/" + "Code/githost", "home checkout"],
    ["the ." + "githost-dogfood checkout", "dogfood folder"],
    [`agents/${RUN}/plat-retire`, "run folder"],
  ];
  for (const [line, what] of cases)
    assert.deepEqual(pathHits(line), [what], line);
});

void test("non-hits: placeholders, URL paths, the marker", () => {
  for (const line of [
    `${U}<name>/githost`,
    `${H}$USER/githost`,
    `${H}\${USER}/githost`,
    `${U}{user}/githost`,
    `C:${"\\"}Users${"\\"}<name>${"\\"}githost`,
    "<checkout>/apps/gateway and $ROOT/target",
    "GET /api/v3/users/ana/repos",
    "agent-programs, the platform that runs the program",
    `cd ${U}ana/src ${MARKER}: the shape a user sees`,
    `${U} on its own, with no account after it`,
  ])
    assert.deepEqual(pathHits(line), [], line);
});

void test("the scan: the tracked tree and the commits being landed, by file:line and by commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "paths-"));
  const git = (...a: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
      cwd: dir,
      encoding: "utf8",
    });
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "clean.md"), "Build in <checkout>/target.\n");
    git("add", ".");
    git("commit", "-q", "-m", "clean");
    git("branch", "base");
    assert.deepEqual(checkPaths(dir, "base"), []);
    writeFileSync(
      join(dir, "notes.md"),
      `one\nbuilt in ${U}ana/target\nshape ${U}ana/x ${MARKER}\n`,
    );
    git("add", ".");
    git("commit", "-q", "-m", `notes\n\nfrom ~/${P}/runs`);
    const hits = checkPaths(dir, "base");
    assert.equal(hits.length, 2, hits.join("\n"));
    const [inTree, inCommit] = hits;
    assert.ok(inTree !== undefined && inCommit !== undefined, "two hits");
    assert.match(inTree, /^notes\.md:2: home path: /);
    assert.match(inCommit, /^commit [0-9a-f]{8}: program folder: /);
    // The likeliest slip: a home path in a commit message alone, the tree clean.
    git("rm", "-q", "notes.md");
    git("commit", "-q", "-m", `tidy\n\nran the gate in ${U}ana/src/githost`);
    git("branch", "-f", "base", "HEAD~1");
    const msg = checkPaths(dir, "base");
    assert.equal(msg.length, 1, msg.join("\n"));
    const [inMessage] = msg;
    assert.ok(inMessage !== undefined, "one hit");
    assert.match(inMessage, /^commit [0-9a-f]{8}: home path: ran the gate in /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
