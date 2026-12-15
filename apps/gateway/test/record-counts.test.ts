// The value counts (src/repo/record.ts, docs/api/record.md "Value counts") are the sum of each
// issue's contribution, kept exactly, so folding in tip-to-tip diffs gives the counts recomputed
// from scratch whatever the history: random creates, edits, renames, deletes, moves between
// projects, rewinds (a force push: one diff from wherever the index is to an earlier tip) and
// rebuilds, checked at every step.
import { constructed } from "./construct";
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  applyIssues,
  type Front,
  noteCommitted,
  type RawIssueFile,
  valueTypeOf,
} from "../src/repo/record";

/** A small seeded generator (mulberry32): a failing seed replays. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type File = { project: string; front: Front };
type Tree = Map<string, File>;

const PROJECTS = ["", "projects/web"];
const LONG = "x".repeat(101);

function fronts(r: () => number): Front {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const f: Front = {};
  if (r() < 0.9) f["state"] = pick(["todo", "doing", "done"]);
  // More distinct values than a read lists (50), and than the old kept cap (100).
  if (r() < 0.8) f["id"] = `i${Math.floor(r() * 180)}`;
  // A long list over a wide pool: each project's issues hold well over 100 of its values at once.
  if (r() < 0.9)
    f["refs"] = Array.from(
      { length: 10 + Math.floor(r() * 8) },
      () => `r${Math.floor(r() * 400)}`,
    );
  if (r() < 0.6) {
    const n = Math.floor(r() * 4);
    // Empty lists, and a repeated item (counted once per file).
    f["labels"] = Array.from({ length: n }, () =>
      pick(["ui", "api", "a11y", "bug", "ui"]),
    );
  }
  // One key, two types: a list in some files, a string in others.
  if (r() < 0.5)
    f["rank"] = r() < 0.5 ? `a${Math.floor(r() * 9)}` : ["a0", "b1"];
  if (r() < 0.3)
    f["due"] = `2026-12-${String(1 + Math.floor(r() * 28)).padStart(2, "0")}`;
  if (r() < 0.3) f["points"] = String(Math.floor(r() * 8));
  // Never counted as a value, decided per value; blank too.
  if (r() < 0.2) f["note"] = pick([LONG, "  ", "short"]);
  return f;
}

/** The engine's diff from one tip to another: gone files, and new or changed ones whole. */
function diff(from: Tree, to: Tree): RawIssueFile[] {
  const out: RawIssueFile[] = [];
  for (const [path, f] of from)
    if (!to.has(path))
      out.push({ path, project: f.project, kind: "issue", deleted: true });
  for (const [path, f] of to) {
    const was = from.get(path);
    if (was !== undefined && JSON.stringify(was) === JSON.stringify(f))
      continue;
    out.push(issue(path, f));
  }
  return out;
}

function issue(path: string, f: File): RawIssueFile {
  return {
    path,
    project: f.project,
    kind: "issue",
    title: path,
    front: f.front,
    body: "",
    body_truncated: false,
    added_by: null,
  };
}

/** The schema recomputed from the tree alone, independently of record.ts's own counting. */
function expected(tree: Tree): { keys: string[]; values: string[] } {
  const keys = new Map<string, number>();
  const values = new Map<string, number>();
  const add = (m: Map<string, number>, k: string): void => {
    m.set(k, (m.get(k) ?? 0) + 1);
  };
  for (const f of tree.values())
    for (const [key, v] of Object.entries(f.front)) {
      add(keys, JSON.stringify([f.project, key, valueTypeOf(v)]));
      const items = new Set(Array.isArray(v) ? v : [v]);
      for (const x of items)
        if (x.trim() !== "" && x.length <= 100)
          add(values, JSON.stringify([f.project, key, x]));
    }
  const rows = (m: Map<string, number>) =>
    [...m].map(([k, n]) => `${k}=${n}`).sort();
  return { keys: rows(keys), values: rows(values) };
}

type Rows = { keys: string[]; values: string[] };

/** Every stored row: a count that fell to 0 must be gone, so rows are exactly the counts. */
function stored(sql: SqlStorage): Rows {
  return {
    keys: sql
      .exec<{ project: string; key: string; type: string; n: number }>(
        "SELECT project, key, type, n FROM record_schema_keys",
      )
      .toArray()
      .map((r) => `${JSON.stringify([r.project, r.key, r.type])}=${r.n}`)
      .sort(),
    values: sql
      .exec<{ project: string; key: string; value: string; n: number }>(
        "SELECT project, key, value, n FROM record_schema_values",
      )
      .toArray()
      .map((r) => `${JSON.stringify([r.project, r.key, r.value])}=${r.n}`)
      .sort(),
  };
}

const who = (a: { name: string; email: string }) => ({
  login: null,
  name: a.name,
  email: a.email,
  kind: "unknown" as const,
  owner: null,
});

/** A random next tip from `t`: a few changes, as one push might bring. */
function step(t: Tree, r: () => number, made: { n: number }): Tree {
  const next: Tree = new Map(t);
  const paths = () => [...next.keys()];
  const changes = 1 + Math.floor(r() * 4);
  for (let c = 0; c < changes; c++) {
    const op = r();
    const ps = paths();
    const some = ps[Math.floor(r() * ps.length)];
    const project = PROJECTS[Math.floor(r() * PROJECTS.length)] ?? "";
    const dir = project === "" ? "issues" : `${project}/issues`;
    if (op < 0.35 || some === undefined)
      next.set(`${dir}/n${made.n++}.md`, { project, front: fronts(r) });
    else if (op < 0.65) {
      // An edit: some keys changed, some kept.
      const was = next.get(some);
      if (was === undefined) continue;
      const front: Front = { ...was.front };
      for (const [k, v] of Object.entries(fronts(r)))
        if (r() < 0.5) front[k] = v;
      if (r() < 0.3) delete front[Object.keys(front)[0] ?? ""];
      next.set(some, { project: was.project, front });
    } else if (op < 0.8) {
      // A rename, perhaps into another project's folder: same front matter, new path.
      const was = next.get(some);
      if (was === undefined) continue;
      next.delete(some);
      next.set(`${dir}/r${made.n++}.md`, { project, front: was.front });
    } else next.delete(some);
  }
  return next;
}

const rebuild = (sql: SqlStorage, at: Tree): void => {
  applyIssues(
    sql,
    {},
    {
      mode: "page",
      next: null,
      truncated: false,
      sig: "s",
      built_from: "rebuilt",
      sources: {},
      at: 0,
      files: [...at].map(([path, f]) => issue(path, f)),
    },
    who,
  );
};

describe("value counts", () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    it(`folds diffs into the counts recomputed from scratch (seed ${seed})`, async () => {
      const stub = await constructed(
        repoStub(env, `record-counts-${seed}-${Date.now()}`),
      );
      await stub.state(); // schema
      await runInDurableObject(stub, (_: Repo, s) => {
        const sql = s.storage.sql;
        const r = rng(seed);
        const made = { n: 0 };
        // The tips pushed so far, and the one the index is at.
        const history: Tree[] = [new Map()];
        let at: Tree = new Map();
        let rebuilds = 0;
        let rewinds = 0;
        let most = 0;
        for (let i = 1; i <= 250; i++) {
          const roll = r();
          if (roll < 0.06) {
            // A rebuild of the tip the index is at.
            rebuild(sql, at);
            rebuilds++;
          } else {
            // A push: a few changes, or one time in eight a rewind to an earlier tip, as one diff.
            const rewind = history.length > 2 && roll > 0.875;
            if (rewind) rewinds++;
            const next = rewind
              ? (history[Math.floor(r() * (history.length - 1))] ??
                new Map<string, File>())
              : step(at, r, made);
            applyIssues(
              sql,
              { from: `c${i - 1}`, sig: "s", sources: {} },
              {
                mode: "diff",
                sig: "s",
                built_from: `c${i}`,
                sources: {},
                at: i,
                files: diff(at, next),
              },
              who,
            );
            at = next;
            history.push(next);
          }
          const want = expected(at);
          const got = stored(sql);
          expect(got.keys, `key counts at step ${i}`).toEqual(want.keys);
          expect(got.values, `value counts at step ${i}`).toEqual(want.values);
          for (const project of PROJECTS)
            most = Math.max(
              most,
              got.values.filter((v) =>
                v.startsWith(
                  JSON.stringify([project, "refs"]).slice(0, -1) + ",",
                ),
              ).length,
            );
        }
        // The sequence did what it says: rebuilds, rewinds, and a key with more distinct values in
        // one project than a read lists (50) and than the old kept cap (100).
        expect(rebuilds).toBeGreaterThan(0);
        expect(rewinds).toBeGreaterThan(0);
        expect(most).toBeGreaterThan(100);
      });
    });
  }
});

describe("a commit githost made, noted at once (noteCommitted), then the engine's diff of it", () => {
  it("leaves the counts what a diff alone gives", async () => {
    const stub = await constructed(
      repoStub(env, `record-counts-note-${Date.now()}`),
    );
    await stub.state(); // schema
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      // A record whose root project keeps its issues in issues/.
      sql.exec(
        "INSERT OR REPLACE INTO record_summary (id, githost, config_tree, config, body, tips, gen, computed_at) VALUES (1, 1, NULL, ?, '{}', '[]', 0, 0)",
        JSON.stringify({ keys: { issues: "issues/" }, warnings: [] }),
      );
      sql.exec(
        "INSERT OR REPLACE INTO record_projects (path, parent, last_at, body, doc) VALUES ('', NULL, 0, '{}', NULL)",
      );
      const before: Tree = new Map([
        [
          "issues/a.md",
          { project: "", front: { state: "todo", labels: ["ui"] } },
        ],
      ]);
      const diffTo = (from: Tree, to: Tree, sha: string, at: number) =>
        applyIssues(
          sql,
          { from: "c0", sig: "s", sources: {} },
          {
            mode: "diff",
            sig: "s",
            built_from: sha,
            sources: {},
            at,
            files: diff(from, to),
          },
          who,
        );
      diffTo(new Map(), before, "c1", 1);
      // githost's commit: a's state changed, b opened, a comment on a. Noted in the same call.
      noteCommitted(sql, {
        sha: "c2",
        at: 2,
        author: {
          login: "ana",
          name: "ana",
          email: "ana@githost",
          kind: "agent",
          owner: null,
        },
        branch: null,
        files: [
          {
            path: "issues/a.md",
            text: "---\nstate: done\nlabels: [ui]\n---\n# A\n",
          },
          {
            path: "issues/b.md",
            text: "---\nstate: todo\nassignees: []\n---\n# B\n",
          },
          { path: "issues/a/2026-12-13-ana.md", text: "Done.\n" },
        ],
      });
      const after: Tree = new Map([
        [
          "issues/a.md",
          { project: "", front: { state: "done", labels: ["ui"] } },
        ],
        [
          "issues/b.md",
          { project: "", front: { state: "todo", assignees: [] } },
        ],
      ]);
      expect(stored(sql), "noted: the counts of the commit's tree").toEqual(
        expected(after),
      );
      expect(
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM record_issues WHERE kind = 'comment' AND issue = 'issues/a.md'",
          )
          .one().n,
        "the comment noted on its issue",
      ).toBe(1);
      // The engine's diff of the same commit, from the index's own tip: the same counts.
      diffTo(before, after, "c2", 3);
      expect(stored(sql), "then diffed: unchanged").toEqual(expected(after));
    });
  });
});
