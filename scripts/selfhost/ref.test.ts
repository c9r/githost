import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import {
  childArgs,
  destructiveMigrations,
  floorProblem,
  gitIn,
  liveFloorProblems,
  parseOnly,
  recordVersion,
  resolveRef,
  takesHandOver,
} from "./ref.ts";
import { behind } from "./serving.ts";

const ROLES = ["web", "api", "repo", "engine"] as const;

void describe("parseOnly", () => {
  void it("takes a role or the instance's name for it", () => {
    assert.deepEqual(parseOnly("repo", "gh", ROLES), { role: "repo" });
    assert.deepEqual(parseOnly("gh-repo", "gh", ROLES), { role: "repo" });
  });
  void it("refuses anything else, naming the roles", () => {
    const r = parseOnly("gh-nope", "gh", ROLES);
    assert.ok("error" in r && r.error.includes("web, api, repo, engine"));
    assert.ok("error" in parseOnly("other-repo", "gh", ROLES));
  });
});

void describe("childArgs", () => {
  void it("drops --ref in either form, makes paths absolute, and names the config", () => {
    assert.deepEqual(
      childArgs(
        [
          "--host",
          "h.example",
          "--ref",
          "fix/108",
          "--backup",
          "b",
          "--only=repo",
        ],
        "/work",
        "/checkout/githost.config.jsonc",
      ),
      [
        "--host",
        "h.example",
        "--backup",
        "/work/b",
        "--only=repo",
        "--config",
        "/checkout/githost.config.jsonc",
      ],
    );
    assert.deepEqual(
      childArgs(
        ["--ref=abc1234", "--config=c.jsonc", "--keep-live"],
        "/w",
        "/x",
      ),
      ["--config", "/w/c.jsonc", "--keep-live"],
    );
  });
});

void describe("recordVersion", () => {
  void it("is the commit for a whole deploy from this checkout", () => {
    assert.equal(
      recordVersion("9255ae33e2d1", undefined, undefined),
      "9255ae33e2d1",
    );
  });
  void it("says the Worker and the ref, in what the route takes", () => {
    const v = recordVersion(
      "9255ae33e2d1",
      "repo",
      "proposal/sh-cfdeploy/rc108-on-live",
    );
    assert.equal(
      v,
      "9255ae33e2d1_only-repo_ref-proposal-sh-cfdeploy-rc108-on-live",
    );
    assert.match(v, /^[0-9A-Za-z][0-9A-Za-z._-]*$/);
    const long = recordVersion("9255ae33e2d1", "engine", "x".repeat(80));
    assert.ok(long.length <= 64);
  });
});

void describe("behind, watching one side", () => {
  const p = { tenant: 7, answer: { web: "old", tenant: "new", repo: "new" } };
  void it("a whole deploy waits on web too", () => {
    assert.equal(behind(p, "new"), "t7: web on old");
  });
  void it("--only repo waits on the Tenant alone", () => {
    assert.equal(behind(p, "new", { web: false, tenant: true }), undefined);
  });
});

// A clone and its origin, with history: base → floor (a destructive migration) → fix, and an old branch
// from before the floor.
const dir = mkdtempSync(join(tmpdir(), "githost-ref-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const origin = join(dir, "origin");
const clone = join(dir, "clone");
const sh = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();
const put = (cwd: string, path: string, body: string): void => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), body);
};
const commit = (cwd: string, msg: string): string => {
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", msg);
  return sh(cwd, "rev-parse", "HEAD");
};
mkdirSync(origin);
sh(origin, "init", "-q", "-b", "main");
put(
  origin,
  "apps/repo/migrations/feed/0001-initial.sql",
  "CREATE TABLE feed (id INTEGER);\n",
);
put(origin, "scripts/selfhost-system.ts", "// old\n");
const base = commit(origin, "base");
put(
  origin,
  "apps/repo/migrations/feed/0002-gone.sql",
  "DELETE FROM feed WHERE id < 0;\n",
);
put(
  origin,
  "scripts/selfhost-system.ts",
  "const ref = process.env[REF_ENV];\n",
);
const floor = commit(origin, "floor");
put(origin, "apps/repo/src/fix.ts", "export {};\n");
const fix = commit(origin, "fix");
sh(origin, "branch", "fix/108", fix);
sh(origin, "branch", "old", base);
sh(dir, "clone", "-q", origin, clone);
const git = gitIn(clone);
const FLOOR = {
  commit: floor,
  migrations: ["apps/repo/migrations/feed/0002-gone.sql"],
  readable: [],
};

void describe("resolveRef", () => {
  void it("fetches a branch from origin, and finds a commit by its prefix", () => {
    assert.deepEqual(resolveRef(git, "fix/108"), {
      sha: fix,
      from: "origin's fix/108",
    });
    assert.deepEqual(resolveRef(git, fix.slice(0, 9)), {
      sha: fix,
      from: "this clone",
    });
  });
  void it("fetches a commit pushed since the clone", () => {
    put(origin, "late.txt", "late\n");
    const late = commit(origin, "late");
    assert.deepEqual(resolveRef(git, late.slice(0, 12)), {
      sha: late,
      from: "origin",
    });
  });
  void it("says what's missing, and refuses a flag", () => {
    assert.ok("error" in resolveRef(git, "no-such-branch"));
    assert.ok("error" in resolveRef(git, "deadbeefdeadbeef"));
    assert.ok("error" in resolveRef(git, "--only"));
  });
});

void describe("the floor", () => {
  void it("holds for a commit that contains it, and refuses one below", () => {
    assert.equal(floorProblem(git, fix, FLOOR), undefined);
    assert.match(
      floorProblem(git, base, FLOOR) ?? "",
      /below the rollback floor/,
    );
  });
  void it("finds destructive migrations in a commit's tree", () => {
    assert.deepEqual(destructiveMigrations(git, fix), [
      "apps/repo/migrations/feed/0002-gone.sql",
    ]);
    assert.deepEqual(destructiveMigrations(git, base), []);
  });
  void it("refuses going below what a live Worker's commit applied, and passes a descendant", () => {
    const notes: string[] = [];
    const live = [
      { worker: "gh-repo", tag: fix.slice(0, 12) },
      { worker: "gh-web", tag: null },
    ];
    const below = liveFloorProblems(git, base, live, (l) => notes.push(l));
    assert.equal(below.length, 1);
    assert.match(below[0]!, /gh-repo runs .*0002-gone\.sql/);
    assert.deepEqual(notes, [
      "gh-web: its version has no commit tag, so its floor is unread",
    ]);
    assert.deepEqual(
      liveFloorProblems(git, fix, live, () => {}),
      [],
    );
    // A sibling of what's live that has its migrations passes: a fix beside main, say.
    sh(clone, "checkout", "-q", "-b", "beside", floor);
    put(clone, "other.txt", "x\n");
    const beside = commit(clone, "beside");
    assert.deepEqual(
      liveFloorProblems(git, beside, live, () => {}),
      [],
    );
  });
  void it("refuses main while live runs a cherry-pick whose migration main lacks, unless it's judged readable", () => {
    // githost.ai on 2026-12-17: #108's timeline rebuild went live as a cherry-pick onto what was live,
    // before it landed on main. Ancestry can't see it; the path can.
    sh(clone, "checkout", "-q", "-b", "picked", fix);
    put(
      clone,
      "apps/repo/migrations/timeline/0005-rebuild.sql",
      "CREATE TABLE t2 (id INTEGER);\nDROP TABLE t;\nALTER TABLE t2 RENAME TO t;\n",
    );
    const picked = commit(clone, "#108, picked onto live");
    sh(clone, "checkout", "-q", "-b", "main-ahead", fix);
    put(clone, "apps/repo/src/more.ts", "export {};\n");
    const mainAhead = commit(clone, "main moves on without #108");
    const live = [{ worker: "gh-repo", tag: picked.slice(0, 12) }];
    const refused = liveFloorProblems(git, mainAhead, live, () => {});
    assert.equal(refused.length, 1);
    assert.match(refused[0]!, /timeline\/0005-rebuild\.sql/);
    assert.deepEqual(
      liveFloorProblems(git, mainAhead, live, () => {}, [
        {
          path: "apps/repo/migrations/timeline/0005-rebuild.sql",
          why: "same columns",
        },
      ]),
      [],
    );
  });
  void it("says loudly what it can't read, without refusing", () => {
    const notes: string[] = [];
    const r = liveFloorProblems(
      git,
      fix,
      [{ worker: "gh-api", tag: "0123456789ab-dirty" }],
      (l) => notes.push(l),
    );
    assert.deepEqual(r, []);
    assert.match(
      notes[0] ?? "",
      /^!! gh-api runs 0123456789ab, which neither this clone nor origin has/,
    );
  });
});

void describe("takesHandOver", () => {
  void it("is true only where the commit's own script reads the hand-over", () => {
    assert.equal(takesHandOver(git, fix), true);
    assert.equal(takesHandOver(git, base), false);
  });
});
