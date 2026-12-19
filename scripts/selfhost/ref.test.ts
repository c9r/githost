import { strict as assert } from "node:assert";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import {
  branchProblem,
  childArgs,
  cantGoBack,
  codeMigrationsIn,
  oneWayMigrations,
  onlyAdds,
  floorProblem,
  gitIn,
  liveFloorProblems,
  parseOnly,
  recordVersion,
  resolveRef,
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
const base = commit(origin, "base");
put(
  origin,
  "apps/repo/migrations/feed/0002-gone.sql",
  "DELETE FROM feed WHERE id < 0;\n",
);
const floor = commit(origin, "floor");
put(origin, "apps/repo/src/fix.ts", "export {};\n");
const fix = commit(origin, "fix");
sh(origin, "branch", "fix/108", fix);
sh(origin, "branch", "old", base);
// A migration in a package every Worker shares, as the actor queue's are: one that a rollback couldn't go past
// was missed when only apps/ was read.
sh(origin, "checkout", "-q", "-b", "shared", fix);
put(
  origin,
  "packages/lib/migrations/actor/0002-rebuilt.sql",
  "CREATE TABLE q2 (id INTEGER);\nINSERT INTO q2 SELECT id FROM q;\nDROP TABLE q;\nALTER TABLE q2 RENAME TO q;\n",
);
const shared = commit(origin, "shared");
// Code migrations: an entry with a run, on one line and wrapped over several, beside one with SQL.
put(
  origin,
  "apps/repo/src/q/q-sql.ts",
  [
    "export const MIGRATIONS = [",
    '  { aspect: "q", version: 1, name: "made", sql: m1 },',
    '  { aspect: "q", version: 2, name: "moved", run: move },',
    "  {",
    '    aspect: "q",',
    "    version: 3,",
    '    name: "carried",',
    "    run: QSql.carry,",
    "  },",
    "];",
    "export interface Row { run: number }",
    "",
  ].join("\n"),
);
const coded = commit(origin, "coded");
sh(origin, "checkout", "-q", "main");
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

void describe("onlyAdds", () => {
  const adds = [
    "CREATE TABLE a (id INTEGER); CREATE UNIQUE INDEX a_id ON a (id); INSERT INTO a VALUES (1);",
    "ALTER TABLE a ADD COLUMN b TEXT;\nCREATE INDEX a_b ON a (b);",
    "CREATE TABLE a (id INTEGER);\nCREATE TRIGGER a_i AFTER INSERT ON b BEGIN\n  UPDATE a SET id = 1;\n  DELETE FROM a;\nEND;",
    "-- UPDATE nothing; it's said here only\nCREATE TABLE a (note TEXT DEFAULT 'DROP TABLE -- b');",
    "SELECT 1;",
    "ALTER TABLE Runner ADD COLUMN revokedBy TEXT;\nUPDATE Runner SET revokedBy = 'owner' WHERE revokedAt IS NOT NULL;",
    "ALTER TABLE p ADD COLUMN number INTEGER;\nUPDATE p SET number = (SELECT COUNT(*) FROM p q WHERE q.rowid <= p.rowid);\nCREATE UNIQUE INDEX p_n ON p (number);",
    "ALTER TABLE a ADD COLUMN b TEXT;\nALTER TABLE a ADD c INTEGER;\nUPDATE a SET b = coalesce(x, 'y'), c = 1;",
    "INSERT INTO wiki_fts(wiki_fts, rank) VALUES ('pgsz', 64000);",
  ];
  const more = [
    "UPDATE a SET b = json_remove(b, '$.c');",
    "-- What's kept isn't much\nUPDATE a SET b = 1;",
    "DROP TABLE a;",
    "ALTER TABLE a RENAME TO b;",
    "ALTER TABLE a DROP COLUMN b;",
    "DELETE FROM a;",
    "INSERT INTO there (id) VALUES (1);",
    "CREATE UNIQUE INDEX there_id ON there (id);",
    "CREATE TRIGGER t BEFORE INSERT ON a BEGIN SELECT RAISE(ABORT, 'no'); END;",
    "CREATE TABLE a (id INTEGER);\nCREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END;\nUPDATE b SET c = 1;",
    "SOMETHING NEW;",
    "ALTER TABLE a ADD COLUMN b TEXT;\nUPDATE a SET b = 1, d = 2;",
    "ALTER TABLE a ADD COLUMN b TEXT;\nUPDATE other SET b = 1;",
    "ALTER TABLE a ADD COLUMN b TEXT;\nCREATE UNIQUE INDEX a_bc ON a (b, c);",
    "ALTER TABLE a ADD COLUMN b TEXT;\nCREATE UNIQUE INDEX a_b ON a (lower(b));",
    "ALTER TABLE a ADD COLUMN b INTEGER NOT NULL DEFAULT 0;\nCREATE UNIQUE INDEX a_b ON a (b);",
    "ALTER TABLE a ADD COLUMN b TEXT;\nUPDATE a SET d = (SELECT b FROM a), b = 1 WHERE d > 0;",
    "INSERT INTO wiki_fts(wiki_fts) VALUES ('delete-all');",
    "INSERT INTO wiki_fts(other, rank) VALUES ('pgsz', 64000);",
  ];
  for (const sql of adds)
    void it(`passes ${JSON.stringify(sql.slice(0, 60))}`, () => {
      assert.equal(onlyAdds(sql), true);
    });
  for (const sql of more)
    void it(`stops at ${JSON.stringify(sql.slice(0, 60))}`, () => {
      assert.equal(onlyAdds(sql), false);
    });
});

void describe("off the branch", () => {
  void it("passes a commit on origin's main", () => {
    assert.equal(branchProblem(git, fix, "main"), undefined);
    assert.equal(branchProblem(git, base, "main"), undefined);
  });
  void it("passes a fix off main whose migrations main has as they are", () => {
    sh(origin, "checkout", "-q", "-b", "code-fix", fix);
    put(origin, "apps/repo/src/fix.ts", "export const fixed = 1;\n");
    const codeFix = commit(origin, "code only");
    sh(origin, "checkout", "-q", "main");
    sh(clone, "fetch", "-q", "origin", "code-fix");
    assert.equal(branchProblem(git, codeFix, "main"), undefined);
  });
  void it("refuses one off main that carries a migration main lacks, naming it", () => {
    sh(clone, "fetch", "-q", "origin", "shared");
    const why = branchProblem(git, shared, "main") ?? "";
    assert.match(why, /isn't on origin's main/);
    assert.match(why, /packages\/lib\/migrations\/actor\/0002-rebuilt\.sql/);
    assert.equal(branchProblem(git, shared, "shared"), undefined);
  });
  void it("refuses one whose migration main has with other SQL", () => {
    sh(origin, "checkout", "-q", "-b", "renumbered", base);
    put(
      origin,
      "apps/repo/migrations/feed/0002-gone.sql",
      "CREATE TABLE other (id INTEGER);\n",
    );
    const other = commit(origin, "same number, other SQL");
    sh(origin, "checkout", "-q", "main");
    sh(clone, "fetch", "-q", "origin", "renumbered");
    assert.match(
      branchProblem(git, other, "main") ?? "",
      /apps\/repo\/migrations\/feed\/0002-gone\.sql/,
    );
  });
  void it("refuses one off main that adds a code migration main lacks, naming it", () => {
    sh(origin, "checkout", "-q", "-b", "code-migration", fix);
    put(
      origin,
      "apps/repo/src/feed/feed-sql.ts",
      'const m = [\n  { aspect: "feed", version: 3, name: "carry", run: carry },\n];\n',
    );
    const coded = commit(origin, "a code migration");
    sh(origin, "checkout", "-q", "main");
    sh(clone, "fetch", "-q", "origin", "code-migration");
    assert.match(
      branchProblem(git, coded, "main") ?? "",
      /apps\/repo\/src\/feed\/feed-sql\.ts#feed\/3-carry/,
    );
  });
  void it("says it can't tell when the branch isn't there", () => {
    assert.match(branchProblem(git, fix, "no-such") ?? "", /can't tell/);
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
  void it("finds the migrations a commit adds that code before it can't follow", () => {
    assert.deepEqual(oneWayMigrations(git, fix, base), [
      "apps/repo/migrations/feed/0002-gone.sql",
    ]);
    assert.deepEqual(oneWayMigrations(git, fix, floor), []);
    assert.deepEqual(
      oneWayMigrations(git, fix, base, [
        { path: "apps/repo/migrations/feed/0002-gone.sql", why: "tried" },
      ]),
      [],
    );
  });
  void it("keeps on a deploy the Workers whose own migrations are one-way, and any it can't read", () => {
    const folders = new Map([
      ["gh-repo", "apps/repo"],
      ["gh-web", "apps/web"],
      ["gh-api", "apps/api"],
    ]);
    const stays = cantGoBack(
      git,
      fix,
      [
        { worker: "gh-repo", tag: base.slice(0, 12) },
        { worker: "gh-web", tag: base.slice(0, 12) },
        { worker: "gh-api", tag: null },
      ],
      folders,
    );
    assert.deepEqual(
      [...stays],
      [
        ["gh-repo", ["apps/repo/migrations/feed/0002-gone.sql"]],
        ["gh-api", []],
      ],
    );
    assert.equal(
      cantGoBack(git, fix, [{ worker: "gh-repo", tag: floor }], folders).size,
      0,
    );
  });
  void it("sees a shared package's one-way migration, and keeps every Worker for it", () => {
    assert.deepEqual(oneWayMigrations(git, shared, fix), [
      "packages/lib/migrations/actor/0002-rebuilt.sql",
    ]);
    const stays = cantGoBack(
      git,
      shared,
      [
        { worker: "gh-repo", tag: fix.slice(0, 12) },
        { worker: "gh-web", tag: fix.slice(0, 12) },
      ],
      new Map([
        ["gh-repo", "apps/repo"],
        ["gh-web", "apps/web"],
      ]),
    );
    assert.deepEqual([...stays.keys()], ["gh-repo", "gh-web"]);
  });
  void it("counts a code migration as one-way, wrapped or not, until someone has judged it", () => {
    assert.deepEqual(codeMigrationsIn(git, coded), [
      "apps/repo/src/q/q-sql.ts#q/2-moved",
      "apps/repo/src/q/q-sql.ts#q/3-carried",
    ]);
    assert.deepEqual(oneWayMigrations(git, coded, shared), [
      "apps/repo/src/q/q-sql.ts#q/2-moved",
      "apps/repo/src/q/q-sql.ts#q/3-carried",
    ]);
    assert.deepEqual(
      oneWayMigrations(git, coded, shared, [
        { path: "apps/repo/src/q/q-sql.ts#q/2-moved", why: "tried" },
      ]),
      ["apps/repo/src/q/q-sql.ts#q/3-carried"],
    );
    assert.deepEqual(codeMigrationsIn(git, shared), []);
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

// Stopping a handed-over deploy: a parent that runs runHandedOver, a child that watches its parent and
// starts a grandchild (as the deploy starts `cf`), each writing its pid, then the parent signalled.
void describe("stopping a --ref deploy", () => {
  const refTs = join(import.meta.dirname, "ref.ts");
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (ok: () => boolean, ms = 10_000): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (ok()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return ok();
  };
  const start = async (
    name: string,
  ): Promise<{ parent: ChildProcess; pids: () => number[] }> => {
    const d = join(dir, name);
    mkdirSync(d);
    const pidFile = join(d, "pids");
    writeFileSync(
      join(d, "child.ts"),
      `import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { watchParent } from ${JSON.stringify(refTs)};
watchParent(100);
const g = spawn("sleep", ["60"], { stdio: "ignore" });
appendFileSync(${JSON.stringify(pidFile)}, \`\${process.pid}\\n\${g.pid}\\n\`);
setInterval(() => {}, 1000);
`,
    );
    writeFileSync(
      join(d, "parent.ts"),
      `import { runHandedOver } from ${JSON.stringify(refTs)};
process.exit(await runHandedOver(process.execPath, [${JSON.stringify(join(d, "child.ts"))}], process.env));
`,
    );
    const parent = spawn(process.execPath, [join(d, "parent.ts")], {
      stdio: "ignore",
    });
    const pids = (): number[] => {
      try {
        return readFileSync(pidFile, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map(Number);
      } catch {
        return [];
      }
    };
    // Whatever a failing case leaves running goes at the end, so it fails rather than hangs.
    after(() => {
      for (const p of [parent.pid ?? 0, ...pids()])
        try {
          if (p > 0) process.kill(p, "SIGKILL");
        } catch {
          // Already gone.
        }
    });
    assert.ok(
      await until(() => pids().length === 2),
      "the child never started",
    );
    return { parent, pids };
  };

  for (const signal of ["SIGTERM", "SIGINT"] as const)
    void it(`${signal} to the run that handed over ends the deploy and its cf`, async () => {
      const { parent, pids } = await start(signal);
      const exited = new Promise<number | null>((r) =>
        parent.on("exit", (code) => r(code)),
      );
      parent.kill(signal);
      assert.ok(
        await until(() => pids().every((p) => !alive(p))),
        `still running: ${pids().filter(alive).join(", ")}`,
      );
      assert.notEqual(await exited, 0);
    });

  void it("SIGKILL to the run that handed over still ends the deploy and its cf", async () => {
    const { parent, pids } = await start("SIGKILL");
    parent.kill("SIGKILL");
    assert.ok(
      await until(() => pids().every((p) => !alive(p))),
      `still running: ${pids().filter(alive).join(", ")}`,
    );
  });
});
